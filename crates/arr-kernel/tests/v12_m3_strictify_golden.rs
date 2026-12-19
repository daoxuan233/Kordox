use std::{fs, path::Path};

use arr_kernel::orchestrator::core::schema::strictify;
use serde_json::{json, Value};

fn assert_golden(source: &str, variant: &str, omit: Option<&str>) {
    let root = Path::new(env!("CARGO_MANIFEST_DIR"));
    let raw = root.join(format!("schemas/arrangement-{source}.v1.schema.json"));
    let mut schema: Value =
        serde_json::from_slice(&fs::read(raw).expect("raw schema")).expect("JSON");
    if let Some(field) = omit {
        schema["properties"]
            .as_object_mut()
            .expect("properties")
            .remove(field)
            .expect("omitted field");
    }
    let strict = strictify(schema);
    let name = format!("arrangement-{variant}.v1.strict.schema.json");
    let fixture = root.join("tests/fixtures/v12_m3/schemas").join(&name);
    let expected = fs::read_to_string(fixture)
        .expect("golden schema")
        .replace("\r\n", "\n");
    let actual = serde_json::to_string_pretty(&strict).expect("strict JSON");
    pretty_assertions::assert_eq!(expected, format!("{actual}\n"));
    pretty_assertions::assert_eq!(
        expected,
        fs::read_to_string(root.join("schemas").join(name))
            .expect("export")
            .replace("\r\n", "\n")
    );
    assert_eq!(strictify(strict.clone()), strict);
}

#[test]
fn proposal() {
    assert_golden("plan", "plan-proposal", Some("taskCards"));
}

#[test]
fn synthesis_and_card_revision() {
    assert_golden("plan", "plan-synthesis", None);
}

#[test]
fn r1_and_r3() {
    assert_golden("review", "review-r1r3", Some("cards"));
}

#[test]
fn r2() {
    assert_golden("review", "review-r2", None);
}

#[test]
fn triage() {
    assert_golden("triage", "triage", None);
}

#[test]
fn strip_schema_keywords_not_property_names() {
    let input = json!({
        "type":"object", "allOf":[], "if":{}, "then":{}, "else":{}, "not":{},
        "dependentRequired":{}, "dependentSchemas":{}, "oneOf":[],
        "properties":{
            "title":{"type":"string","default":"unknown"},
            "if":{"type":"array","items":{"type":"string","examples":["x"]}}
        }
    });
    assert_eq!(
        strictify(input),
        json!({
            "type":"object","required":["if","title"],"additionalProperties":false,
            "properties":{
                "title":{"type":"string"},
                "if":{"type":"array","items":{"type":"string"}}
            }
        })
    );
}
