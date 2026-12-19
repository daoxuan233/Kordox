#![forbid(unsafe_code)]
#![deny(deprecated_safe_2024)]
#![deny(clippy::unwrap_used, clippy::expect_used)]

use std::process::ExitCode;

#[cfg(target_os = "linux")]
fn main() -> ExitCode {
    arr_sandbox::carrier_main()
}

#[cfg(not(target_os = "linux"))]
fn main() -> ExitCode {
    eprintln!("SANDBOX_UNAVAILABLE: no enforcement backend");
    ExitCode::from(125)
}
