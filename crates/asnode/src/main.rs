#![deny(clippy::unwrap_used, clippy::expect_used)]
#![forbid(unsafe_code)]

use arr_cnp::{
    crypto::valid_pair_code,
    error::{AppError, ErrorCode},
};
use arr_node_wire::io_error;
use asnode::{Node, NodeOptions};
use std::{env, io::Write, net::SocketAddr, path::PathBuf};

enum Mode {
    Stdio,
    Listen(SocketAddr),
}

struct Options {
    mode: Mode,
    node: NodeOptions,
}

const USAGE: &str = "Usage: asnode --stdio [--work-root <dir>] | --listen <ip:port> [--pair-code <6digits>] [--work-root <dir>]";

fn usage() -> AppError {
    AppError::new(ErrorCode::InvalidArgument, USAGE)
}

fn options() -> Result<Options, AppError> {
    let mut mode = None;
    let mut root = None;
    let mut code = None;
    let mut args = env::args_os().skip(1);
    while let Some(arg) = args.next() {
        match arg.to_str() {
            Some("--stdio") if mode.is_none() => mode = Some(Mode::Stdio),
            Some("--listen") if mode.is_none() => {
                let address = args
                    .next()
                    .and_then(|arg| arg.to_str().and_then(|text| text.parse().ok()))
                    .ok_or_else(usage)?;
                mode = Some(Mode::Listen(address));
            }
            Some("--pair-code") if code.is_none() => {
                code = Some(
                    args.next()
                        .and_then(|arg| arg.into_string().ok())
                        .filter(|value| valid_pair_code(value))
                        .ok_or_else(usage)?,
                );
            }
            Some("--work-root") if root.is_none() => {
                root = Some(PathBuf::from(args.next().ok_or_else(usage)?))
            }
            _ => return Err(usage()),
        }
    }
    let mode = mode.ok_or_else(usage)?;
    if matches!(mode, Mode::Stdio) && code.is_some() {
        return Err(usage());
    }
    let work_root = root
        .or_else(|| env::var_os("ASNODE_WORK_ROOT").map(PathBuf::from))
        .or_else(|| {
            env::var_os(if cfg!(windows) {
                "LOCALAPPDATA"
            } else {
                "HOME"
            })
            .map(|home| PathBuf::from(home).join(".asnode"))
        })
        .ok_or_else(usage)?;
    let display_name = env::var(if cfg!(windows) {
        "COMPUTERNAME"
    } else {
        "HOSTNAME"
    })
    .ok()
    .filter(|name| !name.trim().is_empty())
    .unwrap_or_else(|| "asnode".into());
    Ok(Options {
        mode,
        node: NodeOptions {
            work_root,
            display_name,
            pair_code: code,
        },
    })
}

fn main() -> std::process::ExitCode {
    let first = env::args_os().nth(1);
    #[cfg(target_os = "linux")]
    if matches!(
        first.as_deref().and_then(std::ffi::OsStr::to_str),
        Some("--probe-standard" | "--probe-strong" | "--forwarder" | "--launch")
    ) {
        return arr_sandbox::carrier_main();
    }
    #[cfg(target_os = "macos")]
    if matches!(
        first.as_deref().and_then(std::ffi::OsStr::to_str),
        Some("--self-check" | "--enter" | "--launch")
    ) {
        return arr_sandbox::carrier_main();
    }
    if first.as_deref() == Some(std::ffi::OsStr::new("--help")) {
        println!("{USAGE}");
        return std::process::ExitCode::SUCCESS;
    }
    if first.as_deref() == Some(std::ffi::OsStr::new("--version")) {
        println!("asnode {}", env!("CARGO_PKG_VERSION"));
        return std::process::ExitCode::SUCCESS;
    }
    let result = options().and_then(|options| {
        let runtime =
            tokio::runtime::Runtime::new().map_err(io_error("Could not start node runtime"))?;
        let result = runtime.block_on(run(options));
        // Tokio stdin may be waiting on a blocking OS read at Ctrl-C.
        runtime.shutdown_background();
        result
    });
    match result {
        Ok(()) => std::process::ExitCode::SUCCESS,
        Err(error) => {
            let _ = writeln!(std::io::stderr().lock(), "asnode: {error}");
            std::process::ExitCode::FAILURE
        }
    }
}

async fn run(options: Options) -> Result<(), AppError> {
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    let host = env::current_exe()
        .ok()
        .map(|path| std::sync::Arc::new(arr_sandbox::HostSandbox::new(path)) as _);
    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    let host = None;
    let node = Node::with_sandbox_provider(options.node, host)?;
    match options.mode {
        Mode::Stdio => {
            let (stop, token) = tokio::sync::watch::channel(false);
            let signal = tokio::spawn(async move {
                shutdown().await;
                stop.send_replace(true);
            });
            let result = asnode::serve_stdio(node, token).await;
            signal.abort();
            result
        }
        Mode::Listen(address) => {
            let listener = node.listen(address).await?;
            println!("CNP_LISTEN {} {}", listener.address, node.info().device_id);
            shutdown().await;
            listener.stop().await
        }
    }
}

async fn shutdown() {
    #[cfg(unix)]
    if let Ok(mut terminate) =
        tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
    {
        tokio::select! {
            _ = tokio::signal::ctrl_c() => (),
            _ = terminate.recv() => (),
        }
        return;
    }
    let _ = tokio::signal::ctrl_c().await;
}
