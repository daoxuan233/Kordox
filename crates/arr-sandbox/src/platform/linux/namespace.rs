use rustix::{
    fs::{open, Mode, OFlags},
    mount::{mount, mount_bind, mount_change, MountFlags, MountPropagationFlags},
    net::{recv, send, socket_with, AddressFamily, RecvFlags, SendFlags, SocketFlags, SocketType},
    process::{getgid, getuid},
    thread::UnshareFlags,
};
use std::{
    fs, io,
    os::fd::AsRawFd,
    path::{Path, PathBuf},
};

pub(super) const BRIDGE: &str = "/run/kordox-proxy.sock";

fn enter() -> io::Result<()> {
    let (uid, gid) = (getuid().as_raw(), getgid().as_raw());
    if uid == 0 || gid == 0 {
        return Err(io::ErrorKind::PermissionDenied.into());
    }
    // S-02: single-threaded carrier, namespace flags only. In particular
    // this does not detach the thread's descriptor table.
    #[allow(deprecated)]
    let result =
        rustix::thread::unshare(UnshareFlags::NEWUSER | UnshareFlags::NEWNS | UnshareFlags::NEWNET);
    result?;
    fs::write("/proc/self/setgroups", "deny")?;
    for (path, id) in [("/proc/self/uid_map", uid), ("/proc/self/gid_map", gid)] {
        fs::write(path, format!("{id} {id} 1\n"))?;
        let map = fs::read_to_string(path)?;
        let id = id.to_string();
        if map.split_whitespace().ne([id.as_str(), id.as_str(), "1"]) {
            return Err(io::ErrorKind::PermissionDenied.into());
        }
    }
    if fs::read_to_string("/proc/self/setgroups")?.trim() != "deny"
        || getuid().as_raw() != uid
        || getgid().as_raw() != gid
    {
        return Err(io::ErrorKind::PermissionDenied.into());
    }
    mount_change(
        "/",
        MountPropagationFlags::PRIVATE | MountPropagationFlags::REC,
    )?;
    Ok(())
}

pub(super) fn isolate<'a>(
    roots: impl Iterator<Item = &'a PathBuf>,
    proxy: Option<&Path>,
) -> io::Result<()> {
    enter()?;
    let mut private = vec!["/tmp", "/run", "/dev/shm"];
    if Path::new("/var/run").canonicalize()? != Path::new("/run") {
        private.push("/var/run");
    }

    // Pin before hiding the old view. A destination may be created only in
    // fresh tmpfs, never beneath a previously rebound host directory.
    let mut paths = roots
        .filter(|p| private.iter().any(|base| p.starts_with(base)))
        .collect::<Vec<_>>();
    paths.sort_unstable();
    let mut mounts = Vec::<(PathBuf, _, bool)>::new();
    for path in paths {
        if private.iter().any(|base| path == Path::new(base))
            || path.starts_with(BRIDGE)
            || Path::new(BRIDGE).starts_with(path)
        {
            return Err(io::ErrorKind::PermissionDenied.into());
        }
        if mounts.iter().any(|(parent, _, _)| path.starts_with(parent)) {
            continue;
        }
        let fd = open(
            path,
            OFlags::PATH | OFlags::NOFOLLOW | OFlags::CLOEXEC,
            Mode::empty(),
        )?;
        let source = PathBuf::from(format!("/proc/self/fd/{}", fd.as_raw_fd()));
        if source.read_link()? != *path || path.symlink_metadata()?.is_symlink() {
            return Err(io::ErrorKind::PermissionDenied.into());
        }
        mounts.push((path.clone(), fd, source.metadata()?.is_dir()));
    }
    if let Some(socket) = proxy {
        let fd = open(
            socket,
            OFlags::PATH | OFlags::NOFOLLOW | OFlags::CLOEXEC,
            Mode::empty(),
        )?;
        mounts.push((BRIDGE.into(), fd, false));
    }
    std::env::set_current_dir("/")?;
    for target in private {
        mount(
            "tmpfs",
            target,
            "tmpfs",
            MountFlags::NOSUID | MountFlags::NODEV,
            None,
        )?;
    }
    for (dest, fd, directory) in mounts {
        if directory {
            fs::create_dir_all(&dest)?;
        } else {
            fs::create_dir_all(dest.parent().ok_or(io::ErrorKind::InvalidInput)?)?;
            fs::File::create_new(&dest)?;
        }
        let source = format!("/proc/self/fd/{}", fd.as_raw_fd());
        mount_bind(source.as_str(), &dest)?;
    }
    loopback_up()
}

fn loopback_up() -> io::Result<()> {
    // NETLINK_ROUTE = protocol 0. In a fresh network namespace lo is index 1.
    let fd = socket_with(
        AddressFamily::NETLINK,
        SocketType::RAW,
        SocketFlags::CLOEXEC,
        None,
    )?;
    let mut msg = [0u8; 32];
    msg[..4].copy_from_slice(&32u32.to_ne_bytes());
    msg[4..6].copy_from_slice(&16u16.to_ne_bytes()); // RTM_NEWLINK
    msg[6..8].copy_from_slice(&5u16.to_ne_bytes()); // REQUEST | ACK
    msg[8..12].copy_from_slice(&1u32.to_ne_bytes());
    msg[20..24].copy_from_slice(&1i32.to_ne_bytes());
    msg[24..28].copy_from_slice(&1u32.to_ne_bytes()); // IFF_UP
    msg[28..32].copy_from_slice(&1u32.to_ne_bytes()); // change mask
    if send(&fd, &msg, SendFlags::empty())? != msg.len() {
        return Err(io::ErrorKind::WriteZero.into());
    }
    let mut reply = [0u8; 256];
    let n = recv(&fd, &mut reply[..], RecvFlags::empty())?.0;
    validate_ack(&reply[..n])
}

fn validate_ack(reply: &[u8]) -> io::Result<()> {
    // NLMSG_ERROR: nlmsghdr (16), error (4), original request header (16).
    if reply.len() < 36 {
        return Err(io::Error::other("Truncated loopback ACK"));
    }
    let nlmsg_len = u32::from_ne_bytes([reply[0], reply[1], reply[2], reply[3]]) as usize;
    if !(36..=reply.len()).contains(&nlmsg_len)
        || reply[4..6] != 2u16.to_ne_bytes() // NLMSG_ERROR with zero error = ACK
        || reply[8..12] != 1u32.to_ne_bytes()
        || reply[16..20] != [0; 4]
    {
        return Err(io::Error::other("Invalid loopback ACK"));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ack_requires_complete_request_header_inside_frame() {
        let mut reply = [0; 36];
        reply[..4].copy_from_slice(&36u32.to_ne_bytes());
        reply[4..6].copy_from_slice(&2u16.to_ne_bytes());
        reply[8..12].copy_from_slice(&1u32.to_ne_bytes());
        assert!(validate_ack(&reply).is_ok());
        for n in 0..36 {
            assert!(validate_ack(&reply[..n]).is_err());
        }
        for len in [20u32, 35, 37] {
            reply[..4].copy_from_slice(&len.to_ne_bytes());
            assert!(validate_ack(&reply).is_err());
        }
    }
}
