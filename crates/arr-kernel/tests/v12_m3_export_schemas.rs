use std::{env, fs, path::Path};

use arr_kernel::{
    ipc::dto::{Effort, ReviewSeverity, ReviewVerdict, TriageLevel},
    orchestrator::core::schema::{strictify, PlanOutput, ReviewOutput, TriageReview},
};
use schemars::{gen::SchemaSettings, JsonSchema};
use serde_json::{json, Value};

const REGEN: &str =
    "KORDOX_REGEN_SCHEMAS=1 cargo test --locked --offline -p arr-kernel --test v12_m3_export_schemas";
const README: &str = "# Arrangement output schemas\n\n\
由 `v12_m3_export_schemas` 生成，禁止手改。\n\n\
Raw schemas describe the wire types. Strict variants target Structured Outputs:\n\n\
- `plan-proposal`: Proposal, without `taskCards`.\n\
- `plan-synthesis`: Synthesis and CardRevision, with `taskCards`.\n\
- `review-r1r3`: R1Review and R3Review, without `cards`.\n\
- `review-r2`: R2Review, with `cards`.\n\
- `triage`: TriageReview.\n\n\
The parser still enforces byte limits, unique keys and DAG rules. The step checks batch membership.\n";

fn raw<T: JsonSchema>() -> Value {
    // These contracts are acyclic. Inlining drops unused types automatically when cropping.
    let settings = SchemaSettings::draft07().with(|s| s.inline_subschemas = true);
    json!(settings.into_generator().into_root_schema_for::<T>())
}

fn variant(mut schema: Value, list: &str, include: bool) -> Value {
    let fields = schema["properties"]
        .as_object_mut()
        .expect("root properties");
    assert_eq!(fields[list]["type"], "array");
    if include {
        schema["required"]
            .as_array_mut()
            .expect("required")
            .push(json!(list));
    } else {
        fields.remove(list);
    }
    strictify(schema)
}

fn files() -> Vec<(String, String)> {
    let plan = raw::<PlanOutput>();
    let review = raw::<ReviewOutput>();
    let triage = raw::<TriageReview>();
    let mut files = vec![(
        "README.md".to_owned(),
        format!("{README}\nRegenerate: `{REGEN}`\n"),
    )];
    for (name, mut schema) in [
        (
            "plan-proposal.v1.strict",
            variant(plan.clone(), "taskCards", false),
        ),
        (
            "plan-synthesis.v1.strict",
            variant(plan.clone(), "taskCards", true),
        ),
        (
            "review-r1r3.v1.strict",
            variant(review.clone(), "cards", false),
        ),
        (
            "review-r2.v1.strict",
            variant(review.clone(), "cards", true),
        ),
        ("triage.v1.strict", strictify(triage.clone())),
        ("plan.v1", plan),
        ("review.v1", review),
        ("triage.v1", triage),
    ] {
        schema.sort_all_objects();
        let json = serde_json::to_string_pretty(&schema).expect("serialize schema");
        files.push((
            format!("arrangement-{name}.schema.json"),
            format!("{json}\n"),
        ));
    }
    files
}

#[test]
fn export_schemas() -> std::io::Result<()> {
    let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("schemas");
    let regen = env::var("KORDOX_REGEN_SCHEMAS").as_deref() == Ok("1");
    if regen {
        fs::create_dir_all(&dir)?;
    }
    let mut drift = Vec::new();
    for (name, expected) in files() {
        let path = dir.join(&name);
        if regen {
            fs::write(path, expected)?;
        } else if fs::read_to_string(path)
            .ok()
            .map(|text| text.replace("\r\n", "\n"))
            .as_deref()
            != Some(expected.as_str())
        {
            drift.push(name);
        }
    }
    assert!(drift.is_empty(), "Schema drift: {drift:?}. Run: {REGEN}");
    Ok(())
}

// The reverse match is intentionally exhaustive: adding a DTO variant must break this guard.
macro_rules! check_enum {
    ($field:expr, $ty:ident { $($variant:ident),+ } $(except $excluded:ident)?) => {{
        let values = $field["enum"].as_array().expect("enum values");
        let variants = [$($ty::$variant),+];
        for variant in variants {
            assert!(values.contains(&json!(variant)), "missing {variant:?}");
        }
        $(assert!(!values.contains(&json!($ty::$excluded)));)?
        for wire in values {
            let decoded = serde_json::from_value::<$ty>(wire.clone()).expect("known wire value");
            match decoded {
                $($ty::$variant)|+ => assert_eq!(json!(decoded), *wire),
                $($ty::$excluded => panic!("excluded {decoded:?}"),)?
            }
        }
        assert_eq!(values.len(), variants.len());
    }};
}

#[test]
fn external_enums_match_serde_in_both_directions() {
    let mut plan = raw::<PlanOutput>();
    let effort = &mut plan["properties"]["taskCards"]["items"]["properties"]["effortHint"];
    // Null encodes Option::None, not a variant of Effort.
    let values = effort["enum"].as_array_mut().expect("nullable effort");
    assert!(values.contains(&Value::Null));
    values.retain(|v| !v.is_null());
    check_enum!(
        effort,
        Effort {
            Low,
            Medium,
            High,
            Xhigh,
            Max
        }
    );

    let review = raw::<ReviewOutput>();
    check_enum!(review["properties"]["verdict"], ReviewVerdict { Pass, ChangesRequested, Blocking } except Unparsed);
    check_enum!(
        review["properties"]["points"]["items"]["properties"]["severity"],
        ReviewSeverity {
            Blocking,
            Major,
            Minor
        }
    );
    let triage = raw::<TriageReview>();
    check_enum!(triage["properties"]["level"], TriageLevel { L1, L2, L3 });
}
