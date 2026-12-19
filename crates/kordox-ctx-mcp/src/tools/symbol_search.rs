use super::index::Index;
use crate::scope::relative_name;
use serde_json::{json, Value};

pub(super) fn search(index: &Index, query: &str) -> Value {
    let query = query.to_lowercase();
    let mut hits = Vec::new();
    for (path, f) in index {
        for (name, line) in &f.symbols {
            let s = name.to_lowercase();
            let mut chars = s.chars();
            if query.chars().all(|q| chars.any(|c| c == q)) {
                hits.push((!s.starts_with(&query), s.len(), name, path, line));
            }
        }
    }
    hits.sort_unstable();
    json!({"symbols": hits.into_iter().take(50).map(|(_, _, name, path, line)|
        json!({"name":name, "path":relative_name(path), "line":line})).collect::<Vec<_>>()})
}
