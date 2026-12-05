#![deny(clippy::unwrap_used, clippy::expect_used)]
#![forbid(unsafe_code)]
fn main() {
    tauri_build::build();
}
