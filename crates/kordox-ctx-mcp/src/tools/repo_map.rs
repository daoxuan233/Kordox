use super::index::Index;
use crate::scope::relative_name;
use std::collections::{BTreeMap, BTreeSet};
use std::fmt::Write;

pub(super) fn render(index: &Index, budget: usize) -> String {
    let files: Vec<_> = index.iter().collect();
    let n = files.len();
    if n == 0 || budget == 0 {
        return String::new();
    }
    let mut owners: BTreeMap<&str, Vec<usize>> = BTreeMap::new();
    for (i, (_, file)) in files.iter().enumerate() {
        for (name, _) in &file.symbols {
            owners.entry(name).or_default().push(i);
        }
    }
    let edges: Vec<BTreeSet<usize>> = files
        .iter()
        .enumerate()
        .map(|(i, (_, f))| {
            f.refs
                .iter()
                .filter_map(|name| owners.get(name.as_str()))
                .flatten()
                .copied()
                .filter(|&j| j != i)
                .collect()
        })
        .collect();
    let mut rank = vec![1.0 / n as f64; n];
    for _ in 0..24 {
        let dangling: f64 = edges
            .iter()
            .zip(&rank)
            .filter(|(e, _)| e.is_empty())
            .map(|(_, r)| r)
            .sum();
        let mut next = vec![(0.15 + 0.85 * dangling) / n as f64; n];
        for (e, r) in edges.iter().zip(rank) {
            for &j in e {
                next[j] += 0.85 * r / e.len() as f64;
            }
        }
        rank = next;
    }
    let mut order: Vec<_> = (0..n).collect();
    order.sort_by(|&a, &b| rank[b].total_cmp(&rank[a]).then_with(|| a.cmp(&b)));
    let limit = budget.saturating_mul(4);
    let mut out = String::new();
    for i in order {
        let (path, f) = files[i];
        let _ = write!(out, "{}:", relative_name(path));
        for (name, _) in &f.symbols {
            if out.len() >= limit {
                break;
            }
            let _ = write!(out, " {name}");
        }
        out.push('\n');
        if out.len() >= limit {
            out.truncate(out.floor_char_boundary(limit));
            break;
        }
    }
    out
}
