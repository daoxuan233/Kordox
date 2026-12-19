use crate::{audit::Audit, scope::Scope, tools};
use serde_json::{json, Value};
use std::io::{self, BufRead, Read, Write};
use std::path::Path;
use std::time::Instant;

#[derive(Clone, Copy)]
pub struct Limits {
    response_bytes: usize,
    repo_map_tokens: usize,
}

impl Default for Limits {
    fn default() -> Self {
        Self {
            response_bytes: tools::PAGE,
            repo_map_tokens: tools::PAGE / 4,
        }
    }
}

impl Limits {
    pub fn new(bytes: Option<usize>, tokens: Option<usize>) -> io::Result<Self> {
        let max = Self::default();
        let response_bytes = bytes.unwrap_or(max.response_bytes);
        let repo_map_tokens = tokens.unwrap_or(max.repo_map_tokens);
        if !(1..=max.response_bytes).contains(&response_bytes)
            || repo_map_tokens > max.repo_map_tokens
        {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "limit outside supported range",
            ));
        }
        Ok(Self {
            response_bytes,
            repo_map_tokens,
        })
    }
}

pub struct Server {
    scope: Scope,
    audit: Audit,
    baseline: Option<String>,
    stopped: bool,
    limits: Limits,
}

fn error(id: Value, code: i64) -> Value {
    let message = match code {
        -32700 => "Parse error",
        -32600 => "Invalid Request",
        -32601 => "Method not found",
        -32602 => "Invalid params",
        -32001 => "Context unavailable",
        _ => "Internal error",
    };
    json!({"jsonrpc":"2.0","id":id,"error":{"code":code,"message":message}})
}

impl Server {
    pub fn new(scope: Scope, audit: &Path, since: Option<&str>) -> io::Result<Self> {
        Self::with_limits(scope, audit, since, Limits::default())
    }

    pub fn with_limits(
        scope: Scope,
        audit: &Path,
        since: Option<&str>,
        limits: Limits,
    ) -> io::Result<Self> {
        let audit = Audit::open(audit, &scope)?;
        let base = tools::contract_diff::baseline(&scope, since);
        let baseline = match (since, base) {
            (_, Ok(sha)) => Some(sha),
            (Some(_), Err(e)) => return Err(e),
            (None, Err(_)) => None,
        };
        Ok(Self {
            scope,
            audit,
            baseline,
            stopped: false,
            limits,
        })
    }

    fn call(&mut self, params: &Value, id: Option<&Value>) -> Result<Value, i64> {
        let started = Instant::now();
        let name = params.get("name").and_then(Value::as_str).unwrap_or("");
        let result = if params.as_object().is_some_and(|o| {
            o.keys()
                .all(|k| matches!(k.as_str(), "name" | "arguments" | "_meta"))
        }) {
            let args = params
                .get("arguments")
                .filter(|v| !v.is_null())
                .cloned()
                .unwrap_or_else(|| json!({}));
            // Reserve the exact JSON-RPC envelope, including a possibly escaped string id.
            let envelope = json!({"jsonrpc":"2.0","id":id,"result":null})
                .to_string()
                .len()
                - "null".len();
            tools::run(
                &self.scope,
                self.baseline.as_deref(),
                name,
                args,
                self.limits.response_bytes.saturating_sub(envelope),
                self.limits.repo_map_tokens,
            )
        } else {
            Err(tools::INVALID)
        };
        // Neither unvalidated client strings nor tool output belong in the audit stream.
        let label = if tools::NAMES.contains(&name) {
            name
        } else {
            "unknown"
        };
        let (path, bytes, code) = match &result {
            Ok(r) => (r.path.as_deref(), r.bytes, 0),
            Err(code) => (None, 0, *code),
        };
        self.audit
            .record(label, path, bytes, started.elapsed(), code)
            .map_err(|_| -32603i64)?;
        result.map(|r| r.result)
    }

    pub fn dispatch(&mut self, req: Value) -> Option<Value> {
        let id = req.get("id");
        if self.stopped
            || req.get("jsonrpc") != Some(&json!("2.0"))
            || !req["method"].is_string()
            || id.is_some_and(|v| !v.is_null() && !v.is_string() && !v.is_number())
        {
            return Some(error(Value::Null, -32600));
        }
        let method = req["method"].as_str()?;
        let params = req
            .get("params")
            .filter(|v| !v.is_null())
            .cloned()
            .unwrap_or_else(|| json!({}));
        let result = match method {
            "tools/call" => self.call(&params, id),
            _ if !params.is_object() => Err(tools::INVALID),
            "initialize" => {
                const VERSIONS: [&str; 4] =
                    ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
                let v = match params.get("protocolVersion") {
                    Some(Value::String(s)) if VERSIONS.contains(&s.as_str()) => Some(s.as_str()),
                    Some(Value::String(_)) | None => Some(VERSIONS[0]),
                    _ => None,
                };
                v.map(|v| json!({"protocolVersion":v,"capabilities":{"tools":{}},
                    "serverInfo":{"name":env!("CARGO_PKG_NAME"),"version":env!("CARGO_PKG_VERSION")}})).ok_or(tools::INVALID)
            }
            "initialized" | "notifications/initialized" | "ping" => Ok(json!({})),
            "tools/list" => Ok(tools::list()),
            "shutdown" => {
                self.stopped = true;
                Ok(Value::Null)
            }
            _ => Err(-32601),
        };
        id.map(|id| match result {
            Ok(result) => json!({"jsonrpc":"2.0","id":id,"result":result}),
            Err(code) => error(id.clone(), code),
        })
    }
}

const MAX_FRAME: usize = 1 << 20;
fn header(line: &[u8]) -> Option<(&str, &str)> {
    let (key, value) = std::str::from_utf8(line).ok()?.split_once(':')?;
    (!key.is_empty()
        && key
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"!#$%&'*+-.^_`|~".contains(&b))
        && value.is_ascii())
    .then_some((key, value.trim()))
}

fn line(reader: &mut impl BufRead, max: usize) -> io::Result<Vec<u8>> {
    let mut buf = Vec::new();
    reader.take(max as u64 + 1).read_until(b'\n', &mut buf)?;
    if buf.len() > max {
        return Err(io::Error::other("frame too large"));
    }
    Ok(buf)
}

pub fn serve(
    mut server: Server,
    mut reader: impl BufRead,
    mut writer: impl Write,
) -> io::Result<()> {
    while !server.stopped {
        let mut body = line(&mut reader, MAX_FRAME)?;
        if body.is_empty() {
            break;
        }
        if body.iter().all(u8::is_ascii_whitespace) {
            continue;
        }
        let framed = header(&body).is_some();
        if framed {
            let mut size = None;
            let mut remaining = 8192usize;
            loop {
                remaining = remaining
                    .checked_sub(body.len())
                    .ok_or_else(|| io::Error::other("headers too large"))?;
                if body == b"\r\n" || body == b"\n" {
                    break;
                }
                let (key, value) =
                    header(&body).ok_or_else(|| io::Error::other("invalid frame header"))?;
                if key.eq_ignore_ascii_case("Content-Length") {
                    if size.is_some() {
                        return Err(io::Error::other("duplicate frame length"));
                    }
                    size = Some(
                        value
                            .parse::<usize>()
                            .ok()
                            .filter(|n| *n <= MAX_FRAME)
                            .ok_or_else(|| io::Error::other("invalid frame length"))?,
                    );
                }
                body = line(&mut reader, remaining)?;
            }
            let size = size.ok_or_else(|| io::Error::other("missing frame length"))?;
            body.resize(size, 0);
            reader.read_exact(&mut body)?;
        }
        let response = match serde_json::from_slice(&body) {
            Ok(req) => server.dispatch(req),
            Err(_) => Some(error(Value::Null, -32700)),
        };
        if let Some(response) = response {
            let bytes = serde_json::to_vec(&response)?;
            if framed {
                write!(writer, "Content-Length: {}\r\n\r\n", bytes.len())?;
            }
            writer.write_all(&bytes)?;
            if !framed {
                writer.write_all(b"\n")?;
            }
            writer.flush()?;
        }
    }
    Ok(())
}
