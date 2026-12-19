#[test]
fn rt13_verifier_is_injected_not_the_raw_kernel_launcher() {
    let setup = include_str!("../src/lib.rs");
    let runs = include_str!("../../crates/arr-kernel/src/runs/mod.rs");
    assert!(setup.contains("SandboxedLauncher::new("));
    assert!(setup.contains(".with_verifier_launcher("));
    assert!(setup.contains(".with_sandbox_provider("));
    assert!(!runs.contains("Ok(self.sandbox.exec.process()?.as_ref())"));
    assert!(include_str!("../Cargo.toml")
        .lines()
        .any(|line| line.starts_with("default =") && line.contains("\"mod-sandbox\"")));
}
#[cfg(all(windows, feature = "mod-sandbox"))]
#[test]
fn windows_never_registers_a_weak_backend() {
    use arr_sandbox::{FsStrength, NetEnforce, SandboxProvider};
    let caps = arr_sandbox::HostSandbox.caps();
    assert_eq!((caps.fs, caps.net), (FsStrength::Weak, NetEnforce::None));
    assert!(arrangement_studio::host_sandbox().is_none());
}
