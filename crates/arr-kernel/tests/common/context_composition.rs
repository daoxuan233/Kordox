//! Exercise real optional modules in the composition root, without an L2 -> L3 dev edge.
#[path = "nested_target.rs"]
pub mod nested_target;

pub fn check(case: &str) -> Result<(), Box<dyn std::error::Error>> {
    let target = nested_target::directory()?;
    let output = std::process::Command::new(env!("CARGO"))
        .env("CARGO_TARGET_DIR", &target)
        .args(["test", "--target-dir"])
        .arg(target)
        .args([
            "--offline",
            "--locked",
            "-p",
            "arrangement-studio",
            "--test",
            "m1_context_fixture",
            case,
            "--",
            "--exact",
            "--nocapture",
        ])
        .output()?;
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(
        output.status.success() && stdout.contains("1 passed; 0 failed; 0 ignored"),
        "{stdout}\n{}",
        String::from_utf8_lossy(&output.stderr)
    );
    Ok(())
}
