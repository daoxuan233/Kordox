use super::{
    filter::{self, Sockets},
    namespace::BRIDGE,
};
use crate::proxy::ConnectProxy;
use rustix::process::{getppid, set_parent_process_death_signal, Pid, Signal};
use std::{
    io::{self, Read, Write},
    net::{Ipv4Addr, TcpListener},
    path::Path,
    process::{Child, Command, Stdio},
    sync::Arc,
};
use tokio::{
    net::{UnixListener, UnixStream},
    runtime::{Builder, Handle},
    task::{JoinHandle, JoinSet},
};

const LIMIT: usize = 64;

pub(super) fn listen(path: &Path, proxy: ConnectProxy) -> io::Result<JoinHandle<()>> {
    let runtime = Handle::try_current().map_err(io::Error::other)?;
    let listener = UnixListener::bind(path)?;
    let proxy = Arc::new(proxy);
    Ok(runtime.spawn(async move {
        let mut tunnels = JoinSet::new();
        loop {
            tokio::select! {
                _ = tunnels.join_next(), if !tunnels.is_empty() => {}
                connection = listener.accept(), if tunnels.len() < LIMIT => {
                    let Ok((stream, _)) = connection else { break };
                    let proxy = proxy.clone();
                    tunnels.spawn(async move {
                        let _ = proxy.serve_stream(stream).await;
                    });
                }
            }
        }
    }))
}

pub(super) fn start(port: u16) -> io::Result<Child> {
    // /proc/self/exe still names this exact image if /tmp was overmounted.
    let mut child = Command::new("/proc/self/exe")
        .arg("--forwarder")
        .env_clear()
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()?;
    let ack = (|| -> io::Result<()> {
        let mut config = child.stdin.take().ok_or(io::ErrorKind::BrokenPipe)?;
        config.write_all(&std::process::id().to_be_bytes())?;
        config.write_all(&port.to_be_bytes())?;
        let mut ready = [0; 2];
        child
            .stdout
            .take()
            .ok_or(io::ErrorKind::BrokenPipe)?
            .read_exact(&mut ready)?;
        if ready != port.to_be_bytes() {
            return Err(io::ErrorKind::InvalidData.into());
        }
        Ok(())
    })();
    if let Err(error) = ack {
        let _ = child.kill();
        let _ = child.wait();
        return Err(error);
    }
    Ok(child)
}

pub(super) fn forward() -> io::Result<()> {
    let mut parent = [0; 4];
    let mut port = [0; 2];
    io::stdin().read_exact(&mut parent)?;
    io::stdin().read_exact(&mut port)?;
    set_parent_process_death_signal(Some(Signal::KILL))?;
    if Pid::as_raw(getppid()) != i32::from_be_bytes(parent) {
        return Err(io::ErrorKind::BrokenPipe.into());
    }
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, u16::from_be_bytes(port)))?;
    listener.set_nonblocking(true)?;
    filter::landlock(&[], &[], None)?;
    filter::seccomp(Sockets::Bridge)?;
    let runtime = Builder::new_current_thread().enable_io().build()?;
    runtime.block_on(async move {
        let listener = tokio::net::TcpListener::from_std(listener)?;
        let mut tunnels = JoinSet::new();
        io::stdout().write_all(&port)?;
        io::stdout().flush()?;
        loop {
            tokio::select! {
                _ = tunnels.join_next(), if !tunnels.is_empty() => {}
                accepted = listener.accept(), if tunnels.len() < LIMIT => {
                    let (mut client, _) = accepted?;
                    tunnels.spawn(async move {
                        if let Ok(mut proxy) = UnixStream::connect(BRIDGE).await {
                            let _ = tokio::io::copy_bidirectional(&mut client, &mut proxy).await;
                        }
                    });
                }
            }
        }
    })
}
