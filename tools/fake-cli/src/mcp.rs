use std::{
    collections::BTreeMap,
    env,
    ffi::OsString,
    fs,
    io::{self, BufRead, BufReader, Read, Write},
    path::Path,
    process::{Command, Stdio},
    thread,
    time::Duration,
};

use super::{invalid, parse};

const TOOLS: [&str; 5] = [
    "repo_map",
    "symbol_search",
    "read_range",
    "callers_callees",
    "contract_diff",
];

pub(super) fn run(mut args: impl Iterator<Item = OsString>) -> io::Result<i32> {
    let path = args.next().ok_or_else(|| invalid("Missing MCP config"))?;
    if args.next().is_some() {
        return Err(invalid("Expected only --mcp-config <path>"));
    }
    let config = Json::parse(&fs::read_to_string(path)?)?;
    let server = config
        .get("mcpServers")
        .and_then(|servers| servers.get("kordox"))
        .ok_or_else(|| invalid("Missing kordox MCP server config"))?;
    let command = server
        .string("command")
        .filter(|command| Path::new(command).is_absolute())
        .ok_or_else(|| invalid("Expected the controller's absolute MCP command"))?;
    let args = server
        .get("args")
        .and_then(Json::array)
        .and_then(|args| args.iter().map(Json::text).collect::<Option<Vec<_>>>())
        .ok_or_else(|| invalid("Expected MCP args to be an array of strings"))?;
    let hold_ms = env::var_os("FAKE_CLI_HOLD_MS")
        .map(|value| parse::<u64>(&value))
        .transpose()?
        .unwrap_or_default();
    if hold_ms > 30_000 {
        return Err(invalid("MCP observation window exceeds 30 seconds"));
    }

    let mut child = Command::new(command);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        child.creation_flags(CREATE_NO_WINDOW);
    }
    let mut child = child
        .args(args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()?;
    let answer = match (child.stdin.take(), child.stdout.take()) {
        (Some(input), Some(output)) => exchange(
            input,
            BufReader::new(output),
            Duration::from_millis(hold_ms),
        ),
        _ => Err(invalid("Missing MCP pipes")),
    };
    let answer = match answer {
        Ok(answer) => answer,
        Err(error) => {
            let _ = child.kill();
            let _ = child.wait();
            return Err(error);
        }
    };
    if !child.wait()?.success() {
        return Err(io::Error::other("Context MCP server exited unsuccessfully"));
    }
    let mut stdout = io::stdout().lock();
    stdout.write_all(answer.as_bytes())?;
    stdout.flush()?;
    Ok(0)
}

fn exchange(mut input: impl Write, mut output: impl BufRead, hold: Duration) -> io::Result<String> {
    let hello = request(
        &mut input,
        &mut output,
        1,
        "initialize",
        r#"{"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"fake-cli","version":"1.2.3"}}"#,
    )?;
    if hello.string("protocolVersion") != Some("2025-11-25")
        || hello.get("serverInfo").and_then(|info| info.string("name")) != Some("kordox-ctx-mcp")
    {
        return Err(invalid("Unexpected context MCP server identity or version"));
    }
    send(
        &mut input,
        r#"{"jsonrpc":"2.0","method":"notifications/initialized"}"#,
    )?;
    let list = request(&mut input, &mut output, 2, "tools/list", "{}")?;
    if !list
        .get("tools")
        .and_then(Json::array)
        .is_some_and(|tools| {
            tools.len() == TOOLS.len()
                && TOOLS
                    .iter()
                    .all(|&name| tools.iter().any(|tool| tool.string("name") == Some(name)))
        })
    {
        return Err(invalid("Unexpected context MCP tool list"));
    }
    let call = request(
        &mut input,
        &mut output,
        3,
        "tools/call",
        r#"{"name":"read_range","arguments":{"path":"probe-fixture.txt","start":0}}"#,
    )?;
    if !matches!(call.get("isError"), None | Some(Json::Bool(false))) {
        return Err(invalid("MCP read_range failed"));
    }
    // The visible text block contains a second JSON document, not the token itself.
    let text = call
        .get("content")
        .and_then(Json::array)
        .and_then(|blocks| blocks.first())
        .filter(|block| block.string("type") == Some("text"))
        .and_then(|block| block.string("text"))
        .ok_or_else(|| invalid("Missing read_range text block"))?;
    let range = Json::parse(text)?;
    if range.string("encoding") != Some("utf-8")
        || !matches!(range.get("nextOffset"), Some(Json::Null))
    {
        return Err(invalid("Expected a complete UTF-8 read_range result"));
    }
    let answer = range
        .string("content")
        .filter(|answer| !answer.is_empty())
        .ok_or_else(|| invalid("Missing read_range content"))?;

    // Leave stdin open after the audited call so the host can sample the live tree.
    thread::sleep(hold);
    Ok(answer.to_owned())
}

fn send(writer: &mut impl Write, frame: &str) -> io::Result<()> {
    writer.write_all(frame.as_bytes())?;
    writer.write_all(b"\n")?;
    writer.flush()
}

fn request(
    writer: &mut impl Write,
    reader: &mut impl BufRead,
    id: u32,
    method: &str,
    params: &str,
) -> io::Result<Json> {
    // Methods and params are JSON literals supplied by this fixture, not user input.
    send(
        writer,
        &format!(r#"{{"jsonrpc":"2.0","id":{id},"method":"{method}","params":{params}}}"#),
    )?;
    const MAX_REPLY: usize = 1 << 20;
    let mut line = Vec::new();
    reader
        .take(MAX_REPLY as u64 + 1)
        .read_until(b'\n', &mut line)?;
    if line.is_empty() || line.len() > MAX_REPLY {
        return Err(invalid("Missing or oversized MCP response"));
    }
    let mut reply = Json::parse(std::str::from_utf8(&line).map_err(io::Error::other)?)?;
    if let Json::Object(fields) = &mut reply {
        if matches!(fields.get("id"), Some(Json::Number(n)) if n.parse::<u32>() == Ok(id))
            && matches!(fields.get("jsonrpc"), Some(Json::String(v)) if v == "2.0")
            && !fields.contains_key("error")
        {
            if let Some(result) = fields.remove("result") {
                return Ok(result);
            }
        }
    }
    Err(io::Error::other(format!(
        "Invalid MCP response to {method}"
    )))
}

enum Json {
    Null,
    Bool(bool),
    Number(String),
    String(String),
    Array(Vec<Self>),
    Object(BTreeMap<String, Self>),
}

impl Json {
    fn parse(text: &str) -> io::Result<Self> {
        let mut reader = JsonReader(text);
        let value = reader.value(0);
        reader.space();
        value
            .filter(|_| reader.0.is_empty())
            .ok_or_else(|| invalid("Invalid MCP JSON"))
    }

    fn get(&self, key: &str) -> Option<&Self> {
        match self {
            Self::Object(fields) => fields.get(key),
            _ => None,
        }
    }

    fn array(&self) -> Option<&[Self]> {
        match self {
            Self::Array(items) => Some(items),
            _ => None,
        }
    }

    fn string(&self, key: &str) -> Option<&str> {
        self.get(key).and_then(Self::text)
    }

    fn text(&self) -> Option<&str> {
        match self {
            Self::String(text) => Some(text),
            _ => None,
        }
    }
}

struct JsonReader<'a>(&'a str);

impl JsonReader<'_> {
    fn value(&mut self, depth: usize) -> Option<Json> {
        if depth == 64 {
            return None;
        }
        self.space();
        Some(match self.0.chars().next()? {
            '{' => {
                self.take("{")?;
                let fields = self.entries("}", |reader| {
                    let key = reader.string()?;
                    reader.space();
                    reader.take(":")?;
                    Some((key, reader.value(depth + 1)?))
                })?;
                Json::Object(fields.into_iter().collect())
            }
            '[' => {
                self.take("[")?;
                Json::Array(self.entries("]", |reader| reader.value(depth + 1))?)
            }
            '"' => Json::String(self.string()?),
            't' => {
                self.take("true")?;
                Json::Bool(true)
            }
            'f' => {
                self.take("false")?;
                Json::Bool(false)
            }
            'n' => {
                self.take("null")?;
                Json::Null
            }
            '-' | '0'..='9' => Json::Number(self.number()?),
            _ => return None,
        })
    }

    fn entries<T>(
        &mut self,
        end: &str,
        mut entry: impl FnMut(&mut Self) -> Option<T>,
    ) -> Option<Vec<T>> {
        let mut entries = Vec::new();
        self.space();
        if self.take(end).is_none() {
            loop {
                entries.push(entry(self)?);
                self.space();
                if self.take(end).is_some() {
                    break;
                }
                self.take(",")?;
                self.space();
            }
        }
        Some(entries)
    }

    fn string(&mut self) -> Option<String> {
        self.take("\"")?;
        let mut text = String::new();
        loop {
            text.push(match self.next()? {
                '"' => return Some(text),
                '\\' => match self.next()? {
                    c @ ('"' | '\\' | '/') => c,
                    'b' => '\x08',
                    'f' => '\x0c',
                    'n' => '\n',
                    'r' => '\r',
                    't' => '\t',
                    'u' => self.unicode_escape()?,
                    _ => return None,
                },
                '\0'..='\x1f' => return None,
                c => c,
            });
        }
    }

    fn unicode_escape(&mut self) -> Option<char> {
        let high = self.hex_quad()?;
        let code = if (0xd800..=0xdbff).contains(&high) {
            self.take("\\u")?;
            let low = self.hex_quad()?;
            if !(0xdc00..=0xdfff).contains(&low) {
                return None;
            }
            0x10000 + ((high - 0xd800) << 10) + (low - 0xdc00)
        } else {
            high
        };
        char::from_u32(code)
    }

    fn hex_quad(&mut self) -> Option<u32> {
        let mut code = 0;
        for _ in 0..4 {
            code = code * 16 + self.next()?.to_digit(16)?;
        }
        Some(code)
    }

    fn number(&mut self) -> Option<String> {
        let start = self.0;
        let _ = self.take("-");
        if self.take("0").is_none() {
            self.digits()?;
        }
        if self.take(".").is_some() {
            self.digits()?;
        }
        if self.take("e").or_else(|| self.take("E")).is_some() {
            let _ = self.take("+").or_else(|| self.take("-"));
            self.digits()?;
        }
        Some(start[..start.len() - self.0.len()].to_owned())
    }

    fn digits(&mut self) -> Option<()> {
        let rest = self.0.trim_start_matches(|c: char| c.is_ascii_digit());
        let consumed = self.0.len() != rest.len();
        self.0 = rest;
        consumed.then_some(())
    }

    fn space(&mut self) {
        self.0 = self.0.trim_start_matches([' ', '\t', '\r', '\n']);
    }

    fn take(&mut self, prefix: &str) -> Option<()> {
        self.0 = self.0.strip_prefix(prefix)?;
        Some(())
    }

    fn next(&mut self) -> Option<char> {
        let c = self.0.chars().next()?;
        self.0 = &self.0[c.len_utf8()..];
        Some(c)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn config_decodes_windows_paths_and_string_args() -> io::Result<()> {
        let config = Json::parse(
            r#"{"mcpServers":{"kordox":{"command":"C:\\Program Files\\kordox-ctx-mcp.exe",
                "args":["--worktree","C:\\caf\u00e9\\checkout"],"type":"stdio"}}}"#,
        )?;
        let server = config
            .get("mcpServers")
            .and_then(|servers| servers.get("kordox"))
            .ok_or_else(|| invalid("Missing test server config"))?;
        assert_eq!(
            server.string("command"),
            Some(r"C:\Program Files\kordox-ctx-mcp.exe")
        );
        let args = server
            .get("args")
            .and_then(Json::array)
            .and_then(|args| args.iter().map(Json::text).collect::<Option<Vec<_>>>());
        assert_eq!(args, Some(vec!["--worktree", "C:\\caf\u{e9}\\checkout"]));
        Ok(())
    }

    #[test]
    fn exchange_decodes_the_nested_text_block() -> io::Result<()> {
        let replies = [
            r#"{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"2025-11-25","serverInfo":{"name":"kordox-ctx-mcp"}}}"#,
            r#"{"jsonrpc":"2.0","id":2,"result":{"tools":[{"name":"read_range"},{"name":"repo_map"},{"name":"contract_diff"},{"name":"symbol_search"},{"name":"callers_callees"}]}}"#,
            r#"{"jsonrpc":"2.0","id":3,"result":{"content":[{"type":"text","text":"{\"content\":\"token\\\"\\\\\\n\\ud83d\\ude00\",\"encoding\":\"utf-8\",\"nextOffset\":null}"}]}}"#,
        ]
        .join("\r\n");
        let mut requests = Vec::new();
        let answer = exchange(&mut requests, replies.as_bytes(), Duration::ZERO)?;
        assert_eq!(answer, "token\"\\\n\u{1f600}");

        let requests = std::str::from_utf8(&requests)
            .map_err(io::Error::other)?
            .lines()
            .map(Json::parse)
            .collect::<io::Result<Vec<_>>>()?;
        let methods: Vec<_> = requests
            .iter()
            .map(|frame| frame.string("method"))
            .collect();
        assert_eq!(
            methods,
            [
                Some("initialize"),
                Some("notifications/initialized"),
                Some("tools/list"),
                Some("tools/call")
            ]
        );
        let params = requests[3]
            .get("params")
            .ok_or_else(|| invalid("Missing test call params"))?;
        assert_eq!(params.string("name"), Some("read_range"));
        assert_eq!(
            params.get("arguments").and_then(|args| args.string("path")),
            Some("probe-fixture.txt")
        );
        Ok(())
    }

    #[test]
    fn rejects_malformed_json_and_invalid_reply_envelopes() {
        for input in [
            r#""\uD800""#,
            r#""\uDC00""#,
            r#"["x",]"#,
            "01",
            "1e+",
            "{} null",
        ] {
            assert!(Json::parse(input).is_err(), "{input}");
        }
        for reply in [
            r#"{"jsonrpc":"2.0","id":2,"result":{}}"#,
            r#"{"jsonrpc":"2.0","id":1,"error":{},"result":{}}"#,
            r#"{"jsonrpc":"2.0","id":1}"#,
        ] {
            assert!(request(
                &mut io::sink(),
                &mut reply.as_bytes(),
                1,
                "tools/list",
                "{}"
            )
            .is_err());
        }
    }
}
