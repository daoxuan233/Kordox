# Arrangement output schemas

由 `v12_m3_export_schemas` 生成，禁止手改。

Raw schemas describe the wire types. Strict variants target Structured Outputs:

- `plan-proposal`: Proposal, without `taskCards`.
- `plan-synthesis`: Synthesis and CardRevision, with `taskCards`.
- `review-r1r3`: R1Review and R3Review, without `cards`.
- `review-r2`: R2Review, with `cards`.
- `triage`: TriageReview.

The parser still enforces byte limits, unique keys and DAG rules. The step checks batch membership.

Regenerate: `KORDOX_REGEN_SCHEMAS=1 cargo test --locked --offline -p arr-kernel --test v12_m3_export_schemas`
