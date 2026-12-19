use std::{fs, path::Path};

#[test]
fn driver_sources_have_no_host_dependencies() {
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("src/orchestrator");
    for file in ["mod.rs", "graph.rs", "standard.rs"] {
        let body = fs::read_to_string(root.join("plan_driver").join(file)).unwrap();
        for token in [
            "Storage",
            "Services",
            "RunService",
            "rusqlite",
            "tokio",
            "async",
            ".await",
            "SystemTime",
            "Instant",
            "now_utc_ms",
            "rand",
            "std::fs",
            "std::env",
            "crate::runner",
            "crate::storage",
            "crate::runs",
        ] {
            assert!(!body.contains(token), "{file}: {token}");
        }
    }
    fn scan(root: &Path, path: &Path) {
        for item in fs::read_dir(path).unwrap() {
            let path = item.unwrap().path();
            if path.is_dir() {
                scan(root, &path);
            } else if path.extension().is_some_and(|ext| ext == "rs") {
                let relative = path.strip_prefix(root).unwrap();
                let body = fs::read_to_string(&path).unwrap();
                if !["workflow.rs", "plan_driver/host.rs"]
                    .iter()
                    .any(|allowed| relative == Path::new(allowed))
                {
                    assert!(!body.contains("\"kordox-standard\""), "{}", path.display());
                    assert!(
                        !body.contains("\"builtin-layout-design\""),
                        "{}",
                        path.display()
                    );
                }
            }
        }
    }
    scan(&root, &root);
}
