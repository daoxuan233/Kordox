use arr_types::jcs::canonical_json;
use serde_json::Value;

#[test]
fn ccp_canonical_vectors() -> Result<(), Box<dyn std::error::Error>> {
    let vectors: Vec<Value> = serde_json::from_str(include_str!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../arr-ccp/vectors/jcs.json"
    )))?;
    let mut golden = false;
    for case in vectors {
        let input = match case["input_text"].as_str() {
            Some(raw) => serde_json::from_str(raw)?,
            None => case.get("input").ok_or("missing input")?.clone(),
        };
        let canonical = canonical_json(&input)?;
        assert_eq!(case["canonical"], canonical, "{}", case["name"]);
        if case["name"] == "confirm-gate-golden" {
            // Pin both sides of the SHA-256 vector. The hash is recomputed in arr-kernel.
            assert_eq!(
                case["encoded"],
                format!("kordox.confirm_gate.v1\x1f{canonical}")
            );
            assert_eq!(
                case["sha256_hex"],
                "0a842b88ed011a7a50f7a34db5c4a259632145b901fba6ebf7cedc8b15e143d0"
            );
            golden = true;
        }
    }
    assert!(golden);
    Ok(())
}
