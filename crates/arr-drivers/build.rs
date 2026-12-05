#![deny(clippy::unwrap_used, clippy::expect_used)]
#![forbid(unsafe_code)]
fn main() {
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() != Ok("windows") {
        return;
    }
    println!("cargo:rerun-if-changed=native/job_launcher.c");
    let out = std::path::PathBuf::from(
        std::env::var_os("OUT_DIR").unwrap_or_else(|| panic!("missing OUT_DIR")),
    );
    let compiler = cc::Build::new().get_compiler();
    let mut command = compiler.to_command();
    command.current_dir(&out);
    let source = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("native/job_launcher.c");
    if compiler.is_like_msvc() {
        command
            .args(["/nologo", "/O2", "/MT", "/Fe:job-launcher.exe"])
            .arg(source);
    } else {
        command
            .args(["-O2", "-municode", "-o", "job-launcher.exe"])
            .arg(source);
    }
    let status = command
        .status()
        .unwrap_or_else(|error| panic!("could not start native compiler: {error}"));
    assert!(status.success(), "could not build the Windows job launcher");
}
