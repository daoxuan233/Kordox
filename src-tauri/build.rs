#![deny(clippy::unwrap_used, clippy::expect_used)]
#![forbid(unsafe_code)]

const TARGETS: [&str; 3] = [
    "x86_64-pc-windows-msvc",
    "aarch64-apple-darwin",
    "x86_64-unknown-linux-gnu",
];

fn digest(value: &serde_json::Value) -> Option<&str> {
    value.as_str().filter(|v| {
        v.len() == 64
            && v.bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    })
}

pub fn binary_pin(lock: &serde_json::Value, target: &str) -> Option<String> {
    let assets = lock["assets"].as_object()?;
    if lock["version"] != "0.51.4" || lock["license"] != "MIT" || assets.len() != TARGETS.len() {
        return None;
    }
    for triple in TARGETS {
        let asset = assets.get(triple)?;
        let url = format!(
            "https://github.com/ast-grep/ast-grep/releases/download/0.51.4/app-{triple}.zip"
        );
        if asset["url"] != url || asset["archiveBytes"].as_u64()? == 0 {
            return None;
        }
        digest(&asset["archiveSha256"])?;
        digest(&asset["binarySha256"])?;
    }
    digest(&assets.get(target)?["binarySha256"]).map(str::to_owned)
}

#[cfg(not(test))]
fn main() {
    const LOCK: &str = "sidecars/ast-grep.lock.json";
    println!("cargo:rerun-if-changed={LOCK}");
    let target = std::env::var("TARGET").unwrap_or_default();
    let pin = std::fs::read(LOCK)
        .ok()
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        .and_then(|lock| binary_pin(&lock, &target))
        .unwrap_or_else(|| {
            println!(
                "cargo:warning=ast-grep disabled: missing or invalid sidecar lock for {target}"
            );
            String::new()
        });
    println!("cargo:rustc-env=KORDOX_AST_GREP_BINARY_SHA256={pin}");
    tauri_build::build();
}
