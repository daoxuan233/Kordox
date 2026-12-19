use std::{fs, path::Path};

use arr_kernel::orchestrator::core::schema::{
    parse_plan, parse_review, parse_triage_review, PlanKind, MAX_BLOCK_BYTES, PLAN_INFO,
    REVIEW_INFO,
};
use serde_json::{json, Value};

fn validator(name: &str) -> jsonschema::Validator {
    let path = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("schemas")
        .join(format!("arrangement-{name}.schema.json"));
    let bytes = fs::read(&path).unwrap_or_else(|e| panic!("{}: {e}", path.display()));
    let schema = serde_json::from_slice(&bytes).expect("schema JSON");
    jsonschema::validator_for(&schema).expect("valid schema")
}

fn fence(info: &str, body: &str) -> String {
    format!("```{info}\r\n{body}\r\n```")
}

fn proposal() -> Value {
    json!({"summary":"plan","approach":[],"risks":[],"openQuestions":[]})
}

fn synthesis() -> Value {
    let mut plan = proposal();
    plan["taskCards"] = json!([{
        "key":"TC-01","title":"edit","goal":"ship","writeScope":["src/one.rs"],
        "acceptance":["green"],"dependsOn":[],"effortHint":null
    }]);
    plan
}

fn review() -> Value {
    json!({
        "verdict":"changes_requested","revisedPosition":null,
        "points":[{"severity":"major","text":"fix","ref":null}]
    })
}

fn batch() -> Value {
    let mut review = review();
    review["cards"] = json!([{"key":"TC-01","verdict":"returned","note":"fix"}]);
    review
}

// Each row checks both transports and the raw/strict intersection, not just schema validity.
fn check_plan(value: &Value, raw: bool, proposal: bool, synthesis: bool) {
    let body = value.to_string();
    let with_cards = value.get("taskCards").is_some();
    for (name, expected) in [
        ("plan.v1", raw),
        ("plan-proposal.v1.strict", proposal),
        ("plan-synthesis.v1.strict", synthesis),
    ] {
        assert_eq!(validator(name).is_valid(value), expected, "{name}: {body}");
    }
    for (kind, strict) in [
        (PlanKind::Proposal, proposal),
        (PlanKind::Synthesis, synthesis),
        (PlanKind::CardRevision, synthesis),
    ] {
        let bare = parse_plan(&body, kind);
        let fenced = parse_plan(&fence(PLAN_INFO, &body), kind);
        let expected = raw && (kind == PlanKind::Proposal || with_cards);
        assert_eq!(bare.is_ok(), expected, "{kind:?}: {body}");
        assert_eq!(fenced.is_ok(), expected, "{kind:?}: {body}");
        assert!(!strict || bare.is_ok(), "{kind:?} rejected strict output");
        assert_eq!(bare.ok(), fenced.ok());
    }
}

fn check_review(value: &Value, raw: bool, r1r3: bool, r2: bool) {
    let body = value.to_string();
    for (name, expected) in [
        ("review.v1", raw),
        ("review-r1r3.v1.strict", r1r3),
        ("review-r2.v1.strict", r2),
    ] {
        assert_eq!(validator(name).is_valid(value), expected, "{name}: {body}");
    }
    let bare = parse_review(&body);
    let fenced = parse_review(&fence(REVIEW_INFO, &body));
    assert_eq!(bare.is_ok(), raw, "bare: {body}");
    assert_eq!(fenced.is_ok(), raw, "fenced: {body}");
    // R2's additional presence check belongs to state::parse_output, not parse_review.
    if r2 {
        assert!(bare.as_ref().is_ok_and(|v| v.cards.is_some()));
    }
    if r1r3 {
        assert!(bare.as_ref().is_ok_and(|v| v.cards.is_none()));
    }
    assert_eq!(bare.ok(), fenced.ok());
}

#[test]
fn plan_contracts_distinguish_absent_null_empty_and_filled_lists() {
    check_plan(&proposal(), true, true, false);
    check_plan(&synthesis(), true, false, true);
    let mut plan = proposal();
    for invalid in [Value::Null, json!({}), json!([null])] {
        plan["taskCards"] = invalid;
        check_plan(&plan, false, false, false);
    }
    plan["taskCards"] = json!([]);
    check_plan(&plan, true, false, true);
    let mut plan = synthesis();
    plan["taskCards"][0]["effortHint"] = json!("xhigh");
    check_plan(&plan, true, false, true);
    plan["taskCards"][0]["effortHint"] = json!("unknown");
    check_plan(&plan, false, false, false);
    plan["taskCards"][0]
        .as_object_mut()
        .expect("card")
        .remove("effortHint");
    check_plan(&plan, true, false, false);
}

#[test]
fn plan_contracts_reject_wrong_fields_and_enforce_bounds() {
    let mut extra = proposal();
    extra["extra"] = json!(true);
    check_plan(&extra, true, false, false);
    let mut extra = synthesis();
    extra["taskCards"][0]["extra"] = json!(true);
    check_plan(&extra, true, false, false);

    for (pointer, invalid) in [
        ("/summary", json!("字".repeat(601))),
        ("/openQuestions", Value::Null),
        ("/taskCards/0/key", json!("TC-1")),
        ("/taskCards/0/dependsOn", json!(["TC-xx"])),
        ("/taskCards/0/writeScope", json!(["../escape"])),
        ("/taskCards/0/writeScope", json!(["/absolute"])),
        ("/taskCards/0/writeScope", json!(["C:path"])),
        ("/taskCards/0/writeScope", json!(["dir\\path"])),
        ("/taskCards/0/writeScope", json!(["dir\npath"])),
        ("/taskCards/0/writeScope", json!([""])),
        ("/taskCards/0/writeScope", json!(vec!["a"; 21])),
        (
            "/taskCards",
            json!(vec![synthesis()["taskCards"][0].clone(); 7]),
        ),
    ] {
        let mut plan = synthesis();
        *plan.pointer_mut(pointer).expect("plan field") = invalid;
        check_plan(&plan, false, false, false);
    }
    let mut plan = synthesis();
    plan["summary"] = json!("字".repeat(600));
    plan["taskCards"][0]["writeScope"] = json!([".", ".gitignore", "./src/a.rs", "dir/文件"]);
    check_plan(&plan, true, false, true);
}

#[test]
fn review_contracts_distinguish_absent_null_empty_and_filled_lists() {
    check_review(&review(), true, true, false);
    check_review(&batch(), true, false, true);
    let mut value = review();
    for invalid in [Value::Null, json!({}), json!([null])] {
        value["cards"] = invalid;
        check_review(&value, false, false, false);
    }
    value["cards"] = json!([]);
    check_review(&value, true, false, true);
    value["revisedPosition"] = json!("updated");
    value["points"][0]["ref"] = json!("TC-01");
    check_review(&value, true, false, true);

    for mut value in [batch(), review()] {
        value
            .as_object_mut()
            .expect("review")
            .remove("revisedPosition");
        check_review(&value, true, false, false);
        value["revisedPosition"] = Value::Null;
        value["points"][0]
            .as_object_mut()
            .expect("point")
            .remove("ref");
        check_review(&value, true, false, false);
    }
}

#[test]
fn review_contracts_reject_unparsed_bad_enums_and_extra_fields() {
    for mut value in [review(), batch()] {
        value["verdict"] = json!("unparsed");
        check_review(&value, false, false, false);
        value["verdict"] = json!("pass");
        value["points"][0]["severity"] = json!("warning");
        check_review(&value, false, false, false);
        value["points"][0]["severity"] = json!("blocking");
        value["points"][0]["extra"] = json!(true);
        check_review(&value, true, false, false);
    }
    let mut review = batch();
    review["cards"][0]["verdict"] = json!("blocking");
    check_review(&review, false, false, false);
    review["cards"][0]["verdict"] = json!("pass");
    review["cards"][0]["extra"] = json!(1);
    check_review(&review, true, false, false);
    review["cards"] = json!(vec![batch()["cards"][0].clone(); 7]);
    check_review(&review, false, false, false);
}

#[test]
fn triage_is_bare_only_and_strict_closes_the_object() {
    let raw = validator("triage.v1");
    let strict = validator("triage.v1.strict");
    for (value, accepted, closed) in [
        (json!({"level":"L1","reason":"small"}), true, true),
        (json!({"level":"L3","reason":"big","extra":1}), true, false),
        (json!({"level":"l2","reason":"wrong case"}), false, false),
        (json!({"level":"L2","reason":null}), false, false),
        (json!({"level":"L2"}), false, false),
    ] {
        let body = value.to_string();
        assert_eq!(raw.is_valid(&value), accepted, "{body}");
        assert_eq!(strict.is_valid(&value), closed, "{body}");
        assert_eq!(parse_triage_review(&body).is_ok(), accepted, "{body}");
        assert!(parse_triage_review(&fence("json", &body)).is_err());
    }
}

#[test]
fn only_whole_bare_json_or_last_exact_fence_is_accepted() {
    for (info, value) in [(PLAN_INFO, proposal()), (REVIEW_INFO, review())] {
        let parse = |text: &str| match info {
            PLAN_INFO => parse_plan(text, PlanKind::Proposal).map(|_| ()),
            _ => parse_review(text).map(|_| ()),
        };
        let body = value.to_string();
        let block = fence(info, &body);
        let invalid = fence(info, "not JSON");
        assert!(parse(&format!(" \t\r\n{body}\n ")).is_ok());
        assert!(parse(&format!("{invalid}\n{block}\nprose")).is_ok());
        for bad in [
            format!("text {body}"),
            format!("{body}\n{body}"),
            format!("{body}\n{invalid}"),
            format!("{block}\n{invalid}\n{body}"),
            format!("{block}\n```{info}\n{body}"),
        ] {
            assert!(parse(&bad).is_err(), "{bad}");
        }
        for noise in [
            fence("json", &body),
            format!("   ~~~\n{body}\n~~~"),
            format!("{body}\n```"),
        ] {
            let err = parse(&noise).expect_err("fence must take priority");
            assert!(err.message.contains("Missing"), "{noise}: {}", err.message);
        }
    }
    let mut value = proposal();
    value["summary"] = json!("inline ``` or ~~~ is not a fence");
    assert!(parse_plan(&value.to_string(), PlanKind::Proposal).is_ok());
}

#[test]
fn bare_and_fenced_json_share_the_byte_limit() {
    for (info, mut value, field) in [
        (PLAN_INFO, proposal(), "approach"),
        (REVIEW_INFO, review(), "revisedPosition"),
    ] {
        let accepts = |body: &str| match info {
            PLAN_INFO => parse_plan(body, PlanKind::Proposal).is_ok(),
            _ => parse_review(body).is_ok(),
        };
        value[field] = if info == PLAN_INFO {
            json!([""])
        } else {
            json!("")
        };
        let length = MAX_BLOCK_BYTES - value.to_string().len();
        for extra in [0, 1] {
            let fill = format!("字{}", "a".repeat(length - "字".len() + extra));
            value[field] = if info == PLAN_INFO {
                json!([fill])
            } else {
                json!(fill)
            };
            let body = value.to_string();
            assert_eq!(body.len(), MAX_BLOCK_BYTES + extra);
            assert_eq!(accepts(&body), extra == 0);
            assert_eq!(accepts(&fence(info, &body)), extra == 0);
        }
    }
}

#[test]
fn graph_and_batch_invariants_still_belong_to_the_parser() {
    let mut value = synthesis();
    value["taskCards"][0]["dependsOn"] = json!(["TC-02"]);
    let body = value.to_string();
    assert!(parse_plan(&body, PlanKind::CardRevision).is_ok());
    assert!(parse_plan(&body, PlanKind::Synthesis).is_err());
    value["taskCards"][0]["dependsOn"] = json!(["TC-01"]);
    let body = value.to_string();
    for text in [body.clone(), fence(PLAN_INFO, &body)] {
        assert!(parse_plan(&text, PlanKind::CardRevision).is_err());
        assert!(parse_plan(&text, PlanKind::Synthesis).is_err());
    }
    let mut review = batch();
    review["cards"] = json!(vec![review["cards"][0].clone(); 2]);
    let body = review.to_string();
    assert!(parse_review(&body).is_err());
    assert!(parse_review(&fence(REVIEW_INFO, &body)).is_err());
}
