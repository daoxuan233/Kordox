#![forbid(unsafe_code)]
#![deny(deprecated_safe_2024)]
#![deny(clippy::unwrap_used, clippy::expect_used)]

use std::process::ExitCode;

#[cfg(target_os = "macos")]
fn main() -> ExitCode {
    arr_sandbox::carrier_main()
}

#[cfg(not(target_os = "macos"))]
fn main() -> ExitCode {
    ExitCode::from(125)
}
