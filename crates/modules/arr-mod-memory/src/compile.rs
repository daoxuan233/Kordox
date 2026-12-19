// SPDX-License-Identifier: Apache-2.0
use arr_kernel_api::memory::{CompiledBlock, SoftRule};
use sha2::{Digest, Sha256};

const HEADER: &str = "## 仓库规则（经确认的评审批注沉淀）\n违反下列任一规则时，请在评审意见中引用其 ID（如 [R-AB12]）。\n";
const BEGIN: &str = "<!-- kordox:rules:begin v1 sha256=";
const END: &str = " -->\n";
const FOOTER: &str = "<!-- kordox:rules:end -->\n";

pub(super) fn block(rules: &[SoftRule]) -> CompiledBlock {
    let mut rows: Vec<_> = rules
        .iter()
        .map(|r| {
            let line = format!(
                "- [{}]（作用域 {}）{}\n",
                r.rule_id,
                r.scope,
                r.markdown.trim()
            );
            (r, line)
        })
        .collect();
    rows.sort_by_key(|(r, _)| (r.hit_count, r.last_hit_at, &r.scope, &r.rule_id));
    let mut bytes = BEGIN.len()
        + 64
        + END.len()
        + HEADER.len()
        + FOOTER.len()
        + rows.iter().map(|(_, line)| line.len()).sum::<usize>();
    let mut omitted_rule_ids = Vec::new();
    while rows.len() - omitted_rule_ids.len() > 40 || bytes > 8192 {
        let (r, line) = &rows[omitted_rule_ids.len()];
        bytes -= line.len();
        omitted_rule_ids.push(r.rule_id.clone());
    }
    let kept = &mut rows[omitted_rule_ids.len()..];
    kept.sort_by_key(|(r, _)| (&r.scope, &r.rule_id));
    let mut body = HEADER.to_owned();
    for (_, line) in kept {
        body.push_str(line);
    }
    let body_sha256 = hex::encode(Sha256::digest(body.as_bytes()));
    CompiledBlock {
        text: format!("{BEGIN}{body_sha256}{END}{body}{FOOTER}"),
        body_sha256,
        omitted_rule_ids,
    }
}
