use super::index::Index;
use serde_json::{json, Value};
use std::collections::BTreeSet;

pub(super) fn find(index: &Index, symbol: &str) -> Value {
    let mut callers = BTreeSet::new();
    let mut callees = BTreeSet::new();
    for (from, to) in index.values().flat_map(|f| &f.calls) {
        if from == symbol {
            callees.insert(to);
        }
        if to == symbol {
            callers.insert(from);
        }
    }
    json!({"approximate":true, "callers":callers, "callees":callees})
}
