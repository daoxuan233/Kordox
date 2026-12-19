use arr_drivers::runner::supervisor::ProcessSupervisor;
use arr_kernel_api::{exec::*, ErrorCode};
use arr_types::{
    execution::{EnvPlan, ProgramKind},
    types::TranscriptStream,
};
use std::{
    io::{self, Write},
    path::Path,
};

type Result<T = ()> = std::result::Result<T, Box<dyn std::error::Error>>;

fn spec() -> Result<SpawnSpec> {
    Ok(SpawnSpec::new(
        dunce::canonicalize(std::env::current_exe()?)?,
        std::env::current_dir()?,
        EnvPlan {
            inherit: true,
            remove: vec![],
            set: Default::default(),
        },
    ))
}

fn payload() -> Vec<u8> {
    let mut data = vec![0xff; 160_000];
    data[5..7].copy_from_slice(b"\r\n");
    data
}

#[test]
fn spawn_spec_default_keeps_both_sides() -> Result {
    let s = spec()?;
    assert!(!s.verify_direct && !s.raw_output && s.verifier_argv0.is_none());
    assert_eq!(s.output_chunk_bytes, MAX_OUTPUT_CHUNK_BYTES);
    match std::env::var("KORDOX_SPAWN_TEST").as_deref() {
        Ok("bytes") => io::stderr().lock().write_all(&payload())?,
        Ok("name") => io::stderr().lock().write_all(
            std::env::args_os()
                .next()
                .ok_or("argv0 missing")?
                .as_encoded_bytes(),
        )?,
        _ => (),
    }
    Ok(())
}

async fn blocks(mut s: SpawnSpec, mode: &str) -> Result<Vec<Vec<u8>>> {
    s.args = [
        "--exact",
        "spawn_spec_default_keeps_both_sides",
        "--nocapture",
    ]
    .map(Into::into)
    .into();
    s.env.set.insert("KORDOX_SPAWN_TEST".into(), mode.into());
    let mut child = ProcessSupervisor::new()?.spawn(s).await?;
    let mut pipe = child.lines().ok_or("no output pipe")?;
    let mut blocks = vec![];
    while let Some(line) = pipe.recv().await {
        let line = line?;
        if line.stream == TranscriptStream::Stderr {
            blocks.push(line.bytes);
        }
    }
    assert_eq!(child.wait().await?.code, Some(0));
    Ok(blocks)
}

#[tokio::test]
async fn raw_output_is_lossless_in_8k_blocks() -> Result {
    for ceiling in [8192, 4096] {
        let mut s = spec()?;
        s.raw_output = true;
        s.output_chunk_bytes = if ceiling == 8192 {
            MAX_OUTPUT_CHUNK_BYTES
        } else {
            ceiling
        };
        let data = blocks(s, "bytes").await?;
        assert!(data.iter().all(|block| block.len() <= ceiling));
        assert_eq!(data.concat(), payload());
    }
    Ok(())
}

#[tokio::test]
async fn line_mode_honors_chunk_backpressure() -> Result {
    for (direct, cap) in [(false, 2031), (true, VERIFY_OUTPUT_CHUNK_BYTES)] {
        let mut s = spec()?;
        s.verify_direct = direct;
        s.output_chunk_bytes = if direct { MAX_OUTPUT_CHUNK_BYTES } else { cap };
        let data = blocks(s, "bytes").await?;
        assert!(data.iter().all(|block| block.len() <= cap));
        assert!(data.iter().any(|block| block.len() == cap));
        assert_eq!(data.concat(), payload());
    }
    Ok(())
}

#[tokio::test]
async fn verifier_rejects_batch_launch() -> Result {
    let tmp = tempfile::tempdir()?;
    for (name, kind) in [
        ("verify.cmd", ProgramKind::Cmd),
        ("verify.bat", ProgramKind::Bat),
    ] {
        let path = tmp.path().join(name);
        std::fs::write(&path, b"")?;
        assert_eq!(
            validate_verifier_program(&path, kind).unwrap_err().code,
            ErrorCode::ConfigInvalid
        );
        #[cfg(windows)]
        {
            let mut s = spec()?;
            s.verify_direct = true;
            s.program = dunce::canonicalize(&path)?;
            assert_eq!(
                ProcessSupervisor::new()?.spawn(s).await.unwrap_err().code,
                ErrorCode::ConfigInvalid
            );
        }
    }
    Ok(())
}

#[tokio::test]
async fn verifier_argv0_checks_survive_merge() -> Result {
    let supervisor = ProcessSupervisor::new()?;
    for (direct, name) in [
        (false, "review"),
        (true, "dir/review"),
        (true, "dir\\review"),
        (true, "bad;name"),
    ] {
        let mut s = spec()?;
        s.verify_direct = direct;
        s.verifier_argv0 = Some(name.into());
        assert_eq!(
            supervisor.spawn(s).await.unwrap_err().code,
            ErrorCode::UnsafeArgument
        );
    }
    let mut s = spec()?;
    s.verify_direct = true;
    s.verifier_argv0 = Some("review".into());
    assert_eq!(blocks(s, "name").await?.concat(), b"review");
    let mut s = spec()?;
    s.deny_programs.push(s.program.clone());
    assert_eq!(
        supervisor.spawn(s).await.unwrap_err().code,
        ErrorCode::ExecutionModeForbidden
    );
    let mut s = spec()?;
    // Homebrew's git on macOS runners is a symlink, so pin_launch_file refuses it before verify_direct.
    s.program = Path::new(if cfg!(target_os = "macos") {
        "ls"
    } else {
        "git"
    })
    .into();
    s.verify_direct = true;
    assert_eq!(
        supervisor.spawn(s).await.unwrap_err().code,
        ErrorCode::ExecutionModeForbidden
    );
    Ok(())
}
