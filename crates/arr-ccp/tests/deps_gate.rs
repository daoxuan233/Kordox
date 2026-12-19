use std::{collections::BTreeSet, error::Error, path::Path, process::Command};

use serde_json::Value;

// Keep in step with the frozen set in scripts/deps-direction.mjs.
const L0_CCP_EXTERNAL: &[&str] = &[
    "base64",
    "hex",
    "ring",
    "serde",
    "serde_json",
    "snow",
    "ts-rs",
    "zeroize",
];
const SNOW_REQUIRED: [&str; 6] = [
    "default-resolver",
    "use-curve25519",
    "use-chacha20poly1305",
    "use-sha2",
    "use-getrandom",
    "std",
];
const SNOW_OPTIONAL: [&str; 4] = ["curve25519-dalek", "chacha20poly1305", "sha2", "getrandom"];

#[test]
fn ccp_dependency_gate() -> Result<(), Box<dyn Error>> {
    let manifest = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../Cargo.toml");
    let output = Command::new(std::env::var("CARGO")?)
        .args([
            "metadata",
            "--locked",
            "--format-version",
            "1",
            "--manifest-path",
        ])
        .arg(manifest)
        .output()?;
    assert!(
        output.status.success(),
        "Locked workspace metadata failed ({})",
        output.status
    );

    let metadata: Value = serde_json::from_slice(&output.stdout)?;
    let packages = metadata["packages"].as_array().ok_or("Missing packages")?;
    let nodes = metadata["resolve"]["nodes"]
        .as_array()
        .ok_or("Missing resolved nodes")?;
    let ccp = package(packages, "arr-ccp")?;
    let ccp_node = node(nodes, ccp)?;
    for dep in ccp["dependencies"]
        .as_array()
        .ok_or("Missing arr-ccp direct dependencies")?
    {
        let name = dep["name"].as_str().ok_or("Missing dependency name")?;
        assert!(
            L0_CCP_EXTERNAL.contains(&name),
            "Unexpected arr-ccp dependency: {name}"
        );
    }

    let resolved = ccp_node["deps"]
        .as_array()
        .ok_or("Missing arr-ccp resolved dependencies")?;
    let snow = package(packages, "snow")?;
    let serde_json = package(packages, "serde_json")?;
    for dependency in [snow, serde_json] {
        let id = dependency["id"].as_str().ok_or("Missing package ID")?;
        assert!(
            resolved.iter().any(|edge| edge["pkg"].as_str() == Some(id)),
            "Required dependency is not resolved for arr-ccp"
        );
    }
    assert_eq!(snow["version"].as_str(), Some("0.10.3"));
    let snow_features = features(node(nodes, snow)?)?;
    let required = BTreeSet::from(SNOW_REQUIRED);
    let allowed = BTreeSet::from_iter(SNOW_REQUIRED.into_iter().chain(SNOW_OPTIONAL));
    assert!(
        required.is_subset(&snow_features),
        "Missing required snow features"
    );
    assert!(
        snow_features.is_subset(&allowed),
        "Unexpected snow features"
    );
    assert!(features(node(nodes, serde_json)?)?.contains("float_roundtrip"));
    Ok(())
}

fn package<'a>(packages: &'a [Value], name: &str) -> Result<&'a Value, Box<dyn Error>> {
    let mut matching = packages
        .iter()
        .filter(|pkg| pkg["name"].as_str() == Some(name));
    let package = matching
        .next()
        .ok_or_else(|| format!("Missing package: {name}"))?;
    assert!(matching.next().is_none(), "Multiple packages named {name}");
    Ok(package)
}

fn node<'a>(nodes: &'a [Value], package: &Value) -> Result<&'a Value, Box<dyn Error>> {
    let id = package["id"].as_str().ok_or("Missing package ID")?;
    nodes
        .iter()
        .find(|node| node["id"].as_str() == Some(id))
        .ok_or_else(|| "Missing resolved package node".into())
}

fn features(node: &Value) -> Result<BTreeSet<&str>, Box<dyn Error>> {
    node["features"]
        .as_array()
        .ok_or("Missing resolved features")?
        .iter()
        .map(|feature| {
            feature
                .as_str()
                .ok_or_else(|| "Malformed resolved feature".into())
        })
        .collect()
}
