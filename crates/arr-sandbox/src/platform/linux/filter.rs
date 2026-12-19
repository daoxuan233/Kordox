use super::paths;
use landlock::{
    Access, AccessFs, AccessNet, CompatLevel, Compatible, LandlockStatus, NetPort, PathBeneath,
    Ruleset, RulesetAttr, RulesetCreatedAttr, RulesetStatus, ABI,
};
use rustix::fs::{fstat, open, FileType, Mode, OFlags};
use seccompiler::{
    apply_filter, BpfProgram, SeccompAction, SeccompCmpArgLen, SeccompCmpOp, SeccompCondition,
    SeccompFilter, SeccompRule, TargetArch,
};
use std::{
    collections::BTreeMap,
    io,
    os::fd::{AsRawFd, OwnedFd},
    path::{Path, PathBuf},
};

fn grant_fd(path: &Path) -> io::Result<(OwnedFd, FileType)> {
    let fd = open(
        path,
        OFlags::PATH | OFlags::NOFOLLOW | OFlags::CLOEXEC,
        Mode::empty(),
    )?;
    // O_PATH | O_NOFOLLOW can return the symlink itself. Also reject a
    // redirect in a parent component, in the final (possibly private) view.
    let kind = FileType::from_raw_mode(fstat(&fd)?.st_mode);
    let pinned = std::fs::read_link(format!("/proc/self/fd/{}", fd.as_raw_fd()))?;
    if kind == FileType::Symlink || pinned != path {
        return Err(io::ErrorKind::PermissionDenied.into());
    }
    Ok((fd, kind))
}

pub(super) fn landlock(
    read: &[PathBuf],
    write: &[PathBuf],
    proxy_port: Option<u16>,
) -> io::Result<u8> {
    let all = AccessFs::from_all(ABI::V3);
    let ro = AccessFs::from_read(ABI::V3);
    let mut rules = Ruleset::default()
        .set_compatibility(CompatLevel::HardRequirement)
        .handle_access(all)
        .map_err(io::Error::other)?;
    if proxy_port.is_some() {
        rules = rules
            .handle_access(AccessNet::ConnectTcp)
            .map_err(io::Error::other)?;
    }
    let mut rules = rules.create().map_err(io::Error::other)?;
    for (roots, writable) in [(read, false), (write, true)] {
        for path in roots {
            let (fd, kind) = grant_fd(path)?;
            let allowed = match (writable, kind) {
                (true, FileType::Directory) => {
                    paths::scan_grant(&fd)?;
                    all
                }
                (false, FileType::Directory) => ro,
                (false, FileType::RegularFile) => ro & (AccessFs::ReadFile | AccessFs::Execute),
                (false, FileType::CharacterDevice)
                    if path == Path::new("/dev/urandom") || path == Path::new("/dev/zero") =>
                {
                    AccessFs::ReadFile.into()
                }
                _ => return Err(io::ErrorKind::PermissionDenied.into()),
            };
            rules = rules
                .add_rule(PathBeneath::new(fd, allowed))
                .map_err(io::Error::other)?;
        }
    }
    let (null, kind) = grant_fd(Path::new("/dev/null"))?;
    if kind != FileType::CharacterDevice {
        return Err(io::ErrorKind::PermissionDenied.into());
    }
    rules = rules
        .add_rule(PathBeneath::new(
            null,
            AccessFs::ReadFile | AccessFs::WriteFile,
        ))
        .map_err(io::Error::other)?;
    if let Some(port) = proxy_port {
        rules = rules
            .add_rule(NetPort::new(port, AccessNet::ConnectTcp))
            .map_err(io::Error::other)?;
    }
    let status = rules.restrict_self().map_err(io::Error::other)?;
    if status.ruleset != RulesetStatus::FullyEnforced || !status.no_new_privs {
        return Err(io::ErrorKind::PermissionDenied.into());
    }
    match status.landlock {
        LandlockStatus::Available {
            kernel_abi,
            effective_abi,
            ..
        } => u8::try_from(kernel_abi.unwrap_or(effective_abi as i32))
            .map_err(|_| io::ErrorKind::InvalidData.into()),
        _ => Err(io::ErrorKind::Unsupported.into()),
    }
}

// Linux UAPI syscall tables. No native socketcall on these 64-bit ABIs.
// ptrace, mount, umount2, pivot_root, chroot, add_key, request_key, keyctl,
// unshare, setns, perf_event_open, open_by_handle_at, process_vm_readv,
// process_vm_writev, kcmp, bpf, userfaultfd.
const X86: &[i64] = &[
    101, 165, 166, 155, 161, 248, 249, 250, 272, 308, 298, 304, 310, 311, 312, 321, 323,
];
const GENERIC: &[i64] = &[
    117, 40, 39, 41, 51, 217, 218, 219, 97, 268, 241, 265, 270, 271, 272, 280, 282,
];
// io_uring_setup/enter/register, open_tree, move_mount, fsopen/fsconfig/
// fsmount/fspick, pidfd_getfd and mount_setattr.
const COMMON: &[i64] = &[425, 426, 427, 428, 429, 430, 431, 432, 433, 438, 442];

#[cfg(target_arch = "x86_64")]
fn x32_class_kill_prefix() -> [seccompiler::sock_filter; 6] {
    const AUDIT_ARCH_X86_64: u32 = 0xc000_003e;
    const KILL_PROCESS: u32 = 0x8000_0000;
    let ins = |code, jt, jf, k| seccompiler::sock_filter { code, jt, jf, k };
    [
        ins(0x20, 0, 0, 4), // seccomp_data.arch
        ins(0x15, 1, 0, AUDIT_ARCH_X86_64),
        ins(0x06, 0, 0, KILL_PROCESS),
        ins(0x20, 0, 0, 0), // seccomp_data.nr: x32 has its own syscall table
        ins(0x35, 0, 1, 0x4000_0000),
        ins(0x06, 0, 0, KILL_PROCESS),
    ]
}

type Rules = BTreeMap<i64, Vec<SeccompRule>>;

fn install(rules: Rules, errno: u32) -> io::Result<()> {
    let arch = TargetArch::try_from(std::env::consts::ARCH).map_err(io::Error::other)?;
    let filter = SeccompFilter::new(
        rules,
        SeccompAction::Allow,
        SeccompAction::Errno(errno),
        arch,
    )
    .map_err(io::Error::other)?;
    let generated: BpfProgram = filter.try_into().map_err(io::Error::other)?;
    #[cfg(target_arch = "x86_64")]
    let generated: BpfProgram = x32_class_kill_prefix()
        .into_iter()
        .chain(generated)
        .collect();
    apply_filter(&generated).map_err(io::Error::other)
}

pub(super) enum Sockets {
    None,
    Loopback,
    Bridge,
}

pub(super) fn seccomp(sockets: Sockets) -> io::Result<()> {
    let (baseline, socket, socketpair, clone) = match std::env::consts::ARCH {
        "x86_64" => (X86, 41, 53, 56),
        "aarch64" | "riscv64" => (GENERIC, 198, 199, 220),
        _ => return Err(io::ErrorKind::Unsupported.into()),
    };
    let mut rules: Rules = baseline
        .iter()
        .chain(COMMON)
        .map(|&nr| (nr, vec![]))
        .collect();
    let arg = |index, op, value| {
        SeccompCondition::new(index, SeccompCmpArgLen::Dword, op, value).map_err(io::Error::other)
    };
    // Do not expose host pathname sockets (including those outside /run)
    // or other host transports to the target.
    let families: &[u64] = match sockets {
        Sockets::None => &[],
        Sockets::Loopback => &[2, 10], // AF_INET, AF_INET6 inside private netns
        Sockets::Bridge => &[1],       // AF_UNIX, after binding the TCP listener
    };
    let mut socket_rules = Vec::new();
    if !families.is_empty() {
        let conditions = families
            .iter()
            .map(|&family| arg(0, SeccompCmpOp::Ne, family))
            .collect::<io::Result<_>>()?;
        socket_rules.push(SeccompRule::new(conditions).map_err(io::Error::other)?);
    }
    rules.insert(socket, socket_rules);

    // All three modes need only connected AF_UNIX streams, never addressable
    // datagrams. Each rule is a separate reason to return EPERM.
    let mut pair_rules = Vec::new();
    let mut reject = |index, op, value| -> io::Result<()> {
        let condition = arg(index, op, value)?;
        pair_rules.push(SeccompRule::new(vec![condition]).map_err(io::Error::other)?);
        Ok(())
    };
    reject(0, SeccompCmpOp::Ne, 1)?; // AF_UNIX
    reject(2, SeccompCmpOp::Ne, 0)?; // protocol
    for kind in 0..=15 {
        if kind != 1 {
            reject(1, SeccompCmpOp::MaskedEq(0xf), kind)?;
        }
    }
    // No MaskedNe: test each reserved bit of the kernel's int type argument.
    const FLAGS: u64 = 0x80000 | 0x800; // SOCK_CLOEXEC | SOCK_NONBLOCK
    for bit in 4..32 {
        let mask = 1u64 << bit;
        if mask & FLAGS == 0 {
            reject(1, SeccompCmpOp::MaskedEq(mask), mask)?;
        }
    }
    rules.insert(socketpair, pair_rules);

    // Keep ordinary fork/thread creation. clone3 hides flags behind a pointer;
    // ENOSYS allows libc to fall back to the inspectable clone syscall.
    install(BTreeMap::from([(435, vec![])]), 38)?;
    let mut clone_rules = Vec::new();
    for mask in [0x0002_0000, 0x1000_0000, 0x4000_0000] {
        let condition = arg(0, SeccompCmpOp::MaskedEq(mask), mask)?;
        clone_rules.push(SeccompRule::new(vec![condition]).map_err(io::Error::other)?);
    }
    rules.insert(clone, clone_rules);
    install(rules, 1)
}
