//! Keep the kernel dependency graph free of optional modules. Run the real
//! composition / wire tests by exact name, rejecting a filtered-out test.
#[path = "nested_target.rs"]
mod nested_target;

pub fn check(target: &[&str], case: &str) -> Result<(), Box<dyn std::error::Error>> {
    let dir = nested_target::directory()?;
    let output = std::process::Command::new(env!("CARGO"))
        .env("CARGO_TARGET_DIR", &dir)
        .args(["test", "--locked", "--offline", "--target-dir"])
        .arg(dir)
        .args(target)
        .args([case, "--", "--exact", "--color", "never"])
        .output()?;
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(
        output.status.success()
            && stdout.contains(&format!("test {case} ... ok"))
            && stdout
                .lines()
                .any(|line| line.starts_with("test result: ok. 1 passed; 0 failed; 0 ignored")),
        "{case}: {stdout}\n{}",
        String::from_utf8_lossy(&output.stderr)
    );
    Ok(())
}
