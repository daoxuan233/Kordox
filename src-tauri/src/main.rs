#![deny(clippy::unwrap_used, clippy::expect_used)]
#![forbid(unsafe_code)]
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    if let Err(error) = arrangement_studio::run(std::time::Instant::now()) {
        eprintln!("Kordox startup failed: {error}");
        std::process::exit(1);
    }
}
