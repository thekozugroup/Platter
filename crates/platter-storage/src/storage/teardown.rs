//! Teardown is independent of archive entry and byte quotas. A full disk,
//! non-UTF-8 filename or ordinary link must not make a server impossible to
//! delete. The API holds both the lifecycle lock and the file edit guard.
use super::{CHANGED, DIRECTORY, MAX_DEPTH, caller_connected, open_if_present, walk};
use crate::{Error, Result, Stats};
use rustix::fs::{self, AtFlags, Dir, FileType, Mode, OFlags, Stat};
use rustix::io::Errno;
use std::ffi::{CStr, CString};
use std::fs::File;
use std::os::fd::{AsFd, BorrowedFd, OwnedFd};
use std::path::{Component, Path};

const BOUNDARY: Error = Error::new(
    "conflict",
    "Check for linked storage roots or nested mounts. Remove the link or unmount the nested volume, then retry server deletion.",
);
const INCOMPLETE: Error = Error::new(
    "conflict",
    "Could not finish removing server files. Check storage permissions and any remaining files before retrying deletion.",
);

#[cfg(target_os = "linux")]
fn mount_id(fd: BorrowedFd<'_>) -> Result<u64> {
    use fs::StatxFlags;
    let unavailable = || {
        Error::new(
            "service_unavailable",
            "Cannot verify mount boundaries. Allow openat2 or statx mount IDs to delete a server safely.",
        )
    };
    let info =
        fs::statx(fd, "", AtFlags::EMPTY_PATH, StatxFlags::MNT_ID).map_err(|_| unavailable())?;
    if info.stx_mask & StatxFlags::MNT_ID.bits() == 0 {
        return Err(unavailable());
    }
    Ok(info.stx_mnt_id)
}

// A Linux bind mount can have exactly the parent's device number.
// Prefer an atomic no-crossing open. Some container profiles only allow
// statx, in which case compare the opened descriptors before using them.
fn checked_open(parent: BorrowedFd<'_>, name: &CStr, flags: OFlags) -> Result<OwnedFd> {
    #[cfg(target_os = "linux")]
    match fs::openat2(
        parent,
        name,
        flags,
        Mode::empty(),
        fs::ResolveFlags::NO_XDEV,
    ) {
        Ok(fd) => return Ok(fd),
        Err(Errno::XDEV) => return Err(BOUNDARY),
        Err(Errno::NOSYS | Errno::PERM | Errno::INVAL | Errno::OPNOTSUPP) => {}
        Err(_) => return Err(INCOMPLETE),
    }
    let fd = fs::openat(parent, name, flags, Mode::empty()).map_err(|_| INCOMPLETE)?;
    #[cfg(target_os = "linux")]
    if mount_id(parent)? != mount_id(fd.as_fd())? {
        return Err(BOUNDARY);
    }
    Ok(fd)
}

fn same(expected: &Stat, now: &Stat) -> Result<()> {
    if now.st_dev != expected.st_dev || now.st_ino != expected.st_ino {
        return Err(CHANGED);
    }
    Ok(())
}

fn directory(parent: BorrowedFd<'_>, name: &CStr, expected: &Stat) -> Result<OwnedFd> {
    if FileType::from_raw_mode(expected.st_mode) != FileType::Directory
        || expected.st_dev != fs::fstat(parent)?.st_dev
    {
        return Err(BOUNDARY);
    }
    let fd = checked_open(parent, name, DIRECTORY)?;
    same(expected, &fs::fstat(&fd)?)?;
    Ok(fd)
}

fn remove_dir(parent: BorrowedFd<'_>, name: &CStr, expected: &Stat) -> Result<()> {
    same(
        expected,
        &fs::statat(parent, name, AtFlags::SYMLINK_NOFOLLOW)?,
    )?;
    fs::unlinkat(parent, name, AtFlags::REMOVEDIR).map_err(|_| INCOMPLETE)
}

fn scan(mut dir: Dir, depth: usize, apply: bool, count: &mut u64) -> Result<()> {
    if depth > MAX_DEPTH {
        return Err(Error::new(
            "conflict",
            "Server folders are too deeply nested. Shorten the directory tree and retry deletion.",
        ));
    }
    let device = fs::fstat(dir.fd()?)?.st_dev;
    if !apply {
        walk::writable(dir.fd()?).map_err(|_| INCOMPLETE)?;
    }
    while let Some(entry) = dir.read() {
        let parent = dir.fd()?;
        let entry = entry?;
        let name = entry.file_name();
        if matches!(name.to_bytes(), b"." | b"..") {
            continue;
        }
        if (*count).is_multiple_of(4096) {
            caller_connected()?;
        }
        *count += 1;
        let info = fs::statat(parent, name, AtFlags::SYMLINK_NOFOLLOW).map_err(|_| CHANGED)?;
        if info.st_dev != device {
            return Err(BOUNDARY);
        }
        if FileType::from_raw_mode(info.st_mode) == FileType::Directory {
            let child = directory(parent, name, &info)?;
            scan(Dir::new(child)?, depth + 1, apply, count)?;
            if apply {
                remove_dir(parent, name, &info)?;
            }
        } else if apply {
            // Never open the target of a link, FIFO or device. unlinkat
            // cannot follow links or remove a mounted file.
            fs::unlinkat(parent, name, AtFlags::empty()).map_err(|_| INCOMPLETE)?;
        } else {
            // Detect even a single bind-mounted file before either tree is
            // mutated. O_PATH | O_NOFOLLOW refers to the link itself.
            #[cfg(target_os = "linux")]
            drop(checked_open(
                parent,
                name,
                OFlags::PATH | OFlags::NOFOLLOW | OFlags::CLOEXEC,
            )?);
        }
    }
    Ok(())
}

struct Tree {
    parent: File,
    child: File,
    info: Stat,
}

fn inspect(root: &Path, id: &CStr) -> Result<Option<Tree>> {
    let Some(parent) = open_if_present(root, DIRECTORY).map_err(|_| BOUNDARY)? else {
        return Ok(None);
    };
    let info = match fs::statat(&parent, id, AtFlags::SYMLINK_NOFOLLOW) {
        Err(Errno::NOENT) => return Ok(None),
        other => other?,
    };
    walk::writable(&parent).map_err(|_| INCOMPLETE)?;
    let child = directory(parent.as_fd(), id, &info)?.into();
    Ok(Some(Tree {
        parent,
        child,
        info,
    }))
}

pub(super) fn remove(servers: &Path, backups: &Path, id: &str) -> Result<Stats> {
    let suffix = id.strip_prefix("srv_").ok_or(Error::REQUEST)?;
    if suffix.is_empty()
        || id.len() > 64
        || !suffix
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'-'))
        || [servers, backups].iter().any(|p| {
            !p.is_absolute()
                || p.file_name().is_none()
                || p.components().any(|part| part == Component::ParentDir)
        })
        || servers == backups
        || servers.starts_with(backups.join(id))
        || backups.starts_with(servers.join(id))
    {
        return Err(Error::REQUEST);
    }
    let id = CString::new(id).map_err(|_| Error::REQUEST)?;
    let roots = [servers, backups];
    let trees = [inspect(servers, &id)?, inspect(backups, &id)?];
    if let [Some(a), Some(b)] = &trees
        && a.info.st_dev == b.info.st_dev
        && a.info.st_ino == b.info.st_ino
    {
        return Err(BOUNDARY);
    }
    let mut stats = Stats::default();
    for tree in trees.iter().flatten() {
        scan(Dir::read_from(&tree.child)?, 0, false, &mut stats.entries)?;
    }
    for (root, tree) in roots.into_iter().zip(trees) {
        let Some(tree) = tree else {
            continue;
        };
        caller_connected()?;
        let current = inspect(root, &id)?.ok_or(CHANGED)?;
        same(&tree.info, &current.info)?;
        same(&fs::fstat(&tree.parent)?, &fs::fstat(&current.parent)?)?;
        scan(Dir::read_from(&tree.child)?, 0, true, &mut 0)?;
        remove_dir(tree.parent.as_fd(), &id, &tree.info)?;
    }
    // An earlier attempt may have removed a tree but failed to flush
    // its parent. Sync even when the server directory was already gone.
    for root in roots {
        if let Some(parent) = open_if_present(root, DIRECTORY).map_err(|_| BOUNDARY)? {
            match fs::statat(&parent, &id, AtFlags::SYMLINK_NOFOLLOW) {
                Err(Errno::NOENT) => parent.sync_all().map_err(|_| INCOMPLETE)?,
                _ => return Err(CHANGED),
            }
        }
    }
    Ok(stats)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn server_removal_is_not_a_quota_limited_archive_walk() {
        let temp = tempfile::tempdir().unwrap();
        std::fs::write(temp.path().join("empty"), []).unwrap();
        let dir = File::open(temp.path()).unwrap();
        let mut count = super::super::MAX_ENTRIES;
        assert!(scan(Dir::read_from(&dir).unwrap(), 0, false, &mut count).is_ok());
        assert_eq!(count, super::super::MAX_ENTRIES + 1);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn checked_open_refuses_the_proc_mount_without_entering_it() {
        // Read-only boundary check. Never run teardown outside a fixture.
        let root = File::open("/").unwrap();
        let mounted = File::open("/proc").unwrap();
        if fs::fstat(&root).unwrap().st_dev != fs::fstat(&mounted).unwrap().st_dev {
            assert!(checked_open(root.as_fd(), c"proc", DIRECTORY).is_err());
            if let (Ok(a), Ok(b)) = (mount_id(root.as_fd()), mount_id(mounted.as_fd())) {
                assert_ne!(a, b);
            }
        }
    }
}
