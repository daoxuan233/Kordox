#![forbid(unsafe_code)]

use kordox_relay::{probe, Config, MemoryBudget, Relay, Stats, SystemClock};
use std::{io, net::SocketAddr, process::ExitCode, sync::Arc};
use tokio::net::TcpListener;

const USAGE: &str =
    "Usage: kordox-relay [--listen ADDR] [--max-mailboxes N] [--max-queued-bytes N]\n\
     \x20      [--max-connections N] [--max-conns-per-ip N] [--admits-per-ip-per-min N]\n\
     \x20      [--new-mailboxes-per-ip-per-min N] [--mailboxes-per-source N] [--idle-timeout-secs N]\n\
     \x20      [--mailbox-frames-per-sec N] [--mailbox-bytes-per-sec N] [--trusted-proxy CIDR]...\n\
     \x20      [--max-conns-per-proxy N] [--stats-interval-secs N]\n\
     \x20      kordox-relay --probe ADDR";

enum Mode {
    Help,
    Probe(SocketAddr),
    Serve(SocketAddr, Config),
}

fn options() -> Result<Mode, ()> {
    let mut listen = SocketAddr::from(([127, 0, 0, 1], 8787));
    let mut config = Config::default();
    let args_os: Vec<_> = std::env::args_os().skip(1).collect();
    if args_os.iter().any(|arg| arg == "--probe")
        && args_os.first().is_none_or(|arg| arg != "--probe")
    {
        return Err(());
    }
    let mut args = args_os.into_iter().peekable();
    if args.peek().is_some_and(|flag| flag == "--probe") {
        args.next();
        let address = args.next().ok_or(())?.into_string().map_err(|_| ())?;
        return if args.next().is_none() {
            Ok(Mode::Probe(address.parse().map_err(|_| ())?))
        } else {
            Err(())
        };
    }
    while let Some(flag) = args.next() {
        if flag == "--help" || flag == "-h" {
            return Ok(Mode::Help);
        }
        let value = args.next().ok_or(())?.into_string().map_err(|_| ())?;
        match flag.to_str() {
            Some("--listen") => listen = value.parse().map_err(|_| ())?,
            Some("--max-mailboxes") => config.max_mailboxes = value.parse().map_err(|_| ())?,
            Some("--max-queued-bytes") => {
                config.max_queued_bytes = value.parse().map_err(|_| ())?
            }
            Some("--max-connections") => {
                config.max_connections = Some(value.parse().map_err(|_| ())?)
            }
            Some("--max-conns-per-ip") => {
                config.max_conns_per_ip = value.parse().map_err(|_| ())?
            }
            Some("--admits-per-ip-per-min") => {
                config.admits_per_ip_per_min = value.parse().map_err(|_| ())?
            }
            Some("--new-mailboxes-per-ip-per-min") => {
                config.new_mailboxes_per_ip_per_min = value.parse().map_err(|_| ())?
            }
            Some("--mailboxes-per-source") => {
                config.mailboxes_per_source = value.parse().map_err(|_| ())?
            }
            Some("--idle-timeout-secs") => {
                config.idle_timeout_secs = value.parse().map_err(|_| ())?
            }
            Some("--mailbox-frames-per-sec") => {
                config.mailbox_frames_per_sec = value.parse().map_err(|_| ())?
            }
            Some("--mailbox-bytes-per-sec") => {
                config.mailbox_bytes_per_sec = value.parse().map_err(|_| ())?
            }
            Some("--trusted-proxy") => config.trusted_proxies.push(value.parse().map_err(|_| ())?),
            Some("--max-conns-per-proxy") => {
                config.max_conns_per_proxy = Some(value.parse().map_err(|_| ())?)
            }
            Some("--stats-interval-secs") => {
                config.stats_interval_secs = value.parse().map_err(|_| ())?
            }
            _ => return Err(()),
        }
    }
    Ok(Mode::Serve(listen, config))
}

async fn run(listen: SocketAddr, config: Config, budget: MemoryBudget) -> io::Result<()> {
    let listener = TcpListener::bind(listen).await?;
    println!("{budget}");
    let stats = Arc::new(Stats::default());
    tokio::select! {
        result = Relay::serve_with_stats(listener, config, SystemClock::default(), stats.clone()) => result,
        result = tokio::signal::ctrl_c() => {
            tracing::info!("{}", stats.snapshot());
            result
        },
    }
}

#[tokio::main(worker_threads = 2)]
async fn main() -> ExitCode {
    let (listen, config) = match options() {
        Ok(Mode::Serve(listen, config)) => (listen, config),
        Ok(Mode::Probe(addr)) => {
            return if probe(addr).await {
                ExitCode::SUCCESS
            } else {
                ExitCode::FAILURE
            }
        }
        Ok(Mode::Help) => {
            println!("{USAGE}");
            return ExitCode::SUCCESS;
        }
        Err(()) => {
            eprintln!("{USAGE}");
            return ExitCode::from(2);
        }
    };
    let Some(budget) = config.memory_budget() else {
        eprintln!("{USAGE}");
        return ExitCode::from(2);
    };
    tracing_subscriber::fmt()
        .without_time()
        .with_target(false)
        .with_ansi(false)
        .init();
    if run(listen, config, budget).await.is_err() {
        tracing::error!(failures = 1, "relay stopped");
        return ExitCode::FAILURE;
    }
    ExitCode::SUCCESS
}
