mod callers_callees;
pub(crate) mod contract_diff;
mod index;
mod read_range;
mod repo_map;
mod symbol_search;

use crate::scope::Scope;
use serde::{de::DeserializeOwned, Deserialize};
use serde_json::{json, Value};
use std::path::Path;

pub(crate) const PAGE: usize = 65536;
pub(crate) const INVALID: i64 = -32602;
const UNAVAILABLE: i64 = -32001;
pub(crate) const NAMES: [&str; 5] = [
    "repo_map",
    "symbol_search",
    "read_range",
    "callers_callees",
    "contract_diff",
];

pub(crate) fn list() -> Value {
    let int = json!({"type":"integer","minimum":0});
    let string = json!({"type":"string","minLength":1});
    let specs = [
        (
            "Map files and symbols by reference rank",
            json!({"token_budget":int}),
            vec!["token_budget"],
        ),
        (
            "Search symbol names by prefix or subsequence",
            json!({"q":string}),
            vec!["q"],
        ),
        (
            "Read bytes [start,end); resume at structuredContent.nextOffset",
            json!({"path":string,"start":int,"end":int}),
            vec!["path", "start"],
        ),
        (
            "Find approximate name-level call relationships",
            json!({"symbol":string}),
            vec!["symbol"],
        ),
        (
            "Compare public signatures to a local commit (default: startup baseline)",
            json!({"since":string}),
            vec![],
        ),
    ];
    json!({"tools":NAMES.into_iter().zip(specs).map(|(name,(description,properties,required))|
        json!({"name":name,"description":description,"inputSchema":{"type":"object","properties":properties,
        "required":required,"additionalProperties":false},"annotations":{"readOnlyHint":true,"openWorldHint":false}})).collect::<Vec<_>>()})
}

pub(crate) struct Reply {
    pub result: Value,
    pub bytes: usize,
    pub path: Option<String>,
}

impl Reply {
    fn text(s: String) -> Self {
        Self {
            bytes: s.len(),
            result: json!({"content":[{"type":"text","text":s}]}),
            path: None,
        }
    }

    fn object(v: Value) -> Self {
        let mut r = Self::text(v.to_string());
        r.result["structuredContent"] = v;
        r
    }

    fn fits(&self, limit: usize) -> bool {
        self.result.to_string().len() <= limit
    }

    fn bounded_text(text: String, limit: usize) -> Result<Self, i64> {
        fit_prefix(text.len(), limit, |n| {
            Self::text(text[..text.floor_char_boundary(n)].to_owned())
        })
        .ok_or(UNAVAILABLE)
    }
}

// Measure the serialized result: a structured reply duplicates its payload in
// visible JSON text, and escaping can expand both copies by different amounts.
fn fit_prefix(max: usize, limit: usize, render: impl Fn(usize) -> Reply) -> Option<Reply> {
    let full = render(max);
    if full.fits(limit) {
        return Some(full);
    }
    let (mut low, mut high) = (0, max);
    while low < high {
        let mid = low + (high - low).div_ceil(2);
        if render(mid).fits(limit) {
            low = mid;
        } else {
            high = mid - 1;
        }
    }
    let reply = render(low);
    reply.fits(limit).then_some(reply)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Map {
    token_budget: usize,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Search {
    q: String,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Range {
    path: String,
    start: u64,
    end: Option<u64>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Calls {
    symbol: String,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Diff {
    since: Option<String>,
}

fn params<T: DeserializeOwned>(v: Value) -> Result<T, i64> {
    if !v.is_object() {
        return Err(INVALID);
    }
    serde_json::from_value(v).map_err(|_| INVALID)
}

pub(crate) fn run(
    scope: &Scope,
    baseline: Option<&str>,
    name: &str,
    args: Value,
    limit: usize,
    max_tokens: usize,
) -> Result<Reply, i64> {
    let index = || index::build(scope).map_err(|_| UNAVAILABLE);
    let reply = match name {
        "repo_map" => {
            let Map { token_budget } = params(args)?;
            return Reply::bounded_text(
                repo_map::render(&index()?, token_budget.min(max_tokens)),
                limit,
            );
        }
        "symbol_search" => {
            let Search { q } = params(args)?;
            if q.is_empty() {
                return Err(INVALID);
            }
            Reply::object(symbol_search::search(&index()?, &q))
        }
        "read_range" => {
            let Range { path, start, end } = params(args)?;
            if path.is_empty() || end.is_some_and(|n| n < start) {
                return Err(INVALID);
            }
            return read_range::read(scope, Path::new(&path), start, end, limit)
                .map_err(|_| UNAVAILABLE);
        }
        "callers_callees" => {
            let Calls { symbol } = params(args)?;
            if symbol.is_empty() {
                return Err(INVALID);
            }
            Reply::object(callers_callees::find(&index()?, &symbol))
        }
        "contract_diff" => {
            let Diff { since } = params(args)?;
            if since.as_deref().is_some_and(|s| !contract_diff::sha(s)) {
                return Err(INVALID);
            }
            let commit = if let Some(rev) = since {
                contract_diff::baseline(scope, Some(&rev)).map_err(|_| UNAVAILABLE)?
            } else {
                baseline.ok_or(UNAVAILABLE)?.to_owned()
            };
            return Reply::bounded_text(
                contract_diff::diff(scope, &commit).map_err(|_| UNAVAILABLE)?,
                limit,
            );
        }
        _ => return Err(INVALID),
    };
    reply.fits(limit).then_some(reply).ok_or(UNAVAILABLE)
}
