//! Descriptor identity and mount checks shared by read-only inspections.
use super::{CHANGED, DIRECTORY, REGULAR, UNSAFE, browser, caller_connected, teardown};
use crate::{Error, Result};
use rustix::fs::{self, AtFlags, FileType, OFlags, Stat};
use rustix::io::Errno;
use sha2::Digest;
use std::fs::File;
use std::io::Read;
use std::path::Path;
use std::time::Instant;
use std::{ffi::CString, os::fd::AsFd};

// A directory descriptor pins its device and identity. Keep its verified
// opening stamp rather than looking up the parent again for every child.
pub(super) struct Directory {
    pub(super) file: File,
    pub(super) stamp: Stat,
}

pub(super) fn folder(parent: &File, name: &str) -> Result<Option<Directory>> {
    if matches!(name, "" | "." | "..") || name.contains(['/', '\0']) {
        return Err(Error::REQUEST);
    }
    let info = match fs::statat(parent, name, AtFlags::SYMLINK_NOFOLLOW) {
        Err(Errno::NOENT) => return Ok(None),
        other => other?,
    };
    if FileType::from_raw_mode(info.st_mode) != FileType::Directory
        || info.st_dev != fs::fstat(parent)?.st_dev
    {
        return Err(UNSAFE);
    }
    let id = CString::new(name).map_err(|_| Error::REQUEST)?;
    let fd = teardown::checked_open(parent.as_fd(), &id, DIRECTORY).map_err(|_| UNSAFE)?;
    if !same(&info, &fs::fstat(&fd)?) {
        return Err(CHANGED);
    }
    Ok(Some(Directory {
        file: fd.into(),
        stamp: info,
    }))
}

pub(super) fn same(a: &Stat, b: &Stat) -> bool {
    a.st_dev == b.st_dev
        && a.st_ino == b.st_ino
        && a.st_size == b.st_size
        && a.st_mode == b.st_mode
        && a.st_nlink == b.st_nlink
        && a.st_ctime == b.st_ctime
        && a.st_ctime_nsec == b.st_ctime_nsec
        && a.st_mtime == b.st_mtime
        && a.st_mtime_nsec == b.st_mtime_nsec
}

impl Directory {
    pub(super) fn stat(&self, name: &str) -> Result<Option<Stat>> {
        match fs::statat(&self.file, name, AtFlags::SYMLINK_NOFOLLOW) {
            Err(Errno::NOENT) => Ok(None),
            Err(error) => Err(error.into()),
            Ok(info) => Ok(Some(info)),
        }
    }

    pub(super) fn regular(&self, name: &str, stat: &Stat) -> Result<bool> {
        if FileType::from_raw_mode(stat.st_mode) != FileType::RegularFile
            || stat.st_nlink != 1
            || stat.st_dev != self.stamp.st_dev
        {
            return Ok(false);
        }
        // statat alone cannot distinguish a bind mount of a file on the same
        // device. O_PATH never opens its contents, even if the type changes.
        #[cfg(target_os = "linux")]
        {
            use fs::OFlags;
            let name = CString::new(name).map_err(|_| Error::REQUEST)?;
            let flags = OFlags::PATH | OFlags::NOFOLLOW | OFlags::CLOEXEC;
            let Ok(fd) = teardown::checked_open(self.file.as_fd(), &name, flags) else {
                return Ok(false);
            };
            if !same(stat, &fs::fstat(&fd)?) {
                return Err(CHANGED);
            }
        }
        #[cfg(target_os = "macos")]
        let _ = name;
        Ok(true)
    }
}

// Only the configured servers directory may be a mount. Open its direct
// child and its contents with the same no-crossing guard as backup inventory.
pub(super) fn server_dir(root: &Path) -> Result<Directory> {
    let (parent, name) = root
        .to_str()
        .and_then(|s| s.rsplit_once('/'))
        .ok_or(Error::REQUEST)?;
    let parent = browser::server(Path::new(parent))?;
    folder(&parent, name)?.ok_or(Error::new(
        "not_found",
        "The server's files are unavailable.",
    ))
}

pub(super) enum Hash {
    Unsafe,
    Unchecked,
    Ready(String),
}

// Called only after a regular single-link file has matched a requested size.
// Never grant a hash to an unverified, changed or partially read file.
pub(super) fn hash<H: Digest>(
    dir: &File,
    name: &str,
    before: &Stat,
    size: u64,
    until: Instant,
    bytes: &mut u64,
    buf: &mut [u8; 64 * 1024],
) -> Result<Hash>
where
    sha2::digest::Output<H>: std::fmt::LowerHex,
{
    let name = CString::new(name).map_err(|_| Error::REQUEST)?;
    let Ok(fd) = teardown::checked_open(dir.as_fd(), &name, REGULAR | OFlags::NOCTTY) else {
        // Never call a blocked read a checksum mismatch. A replacement is
        // distinguished by the mandatory final metadata pass.
        return Ok(Hash::Unsafe);
    };
    if !same(before, &fs::fstat(&fd)?) {
        return Err(CHANGED);
    }
    let mut file = File::from(fd);
    let mut hasher = H::new();
    let mut remaining = size;
    while remaining > 0 {
        if (size - remaining).is_multiple_of(256 * 1024) {
            caller_connected()?;
            if Instant::now() >= until {
                return Ok(Hash::Unchecked);
            }
        }
        let len = buf.len().min(remaining as usize);
        file.read_exact(&mut buf[..len]).map_err(|_| CHANGED)?;
        hasher.update(&buf[..len]);
        remaining -= len as u64;
        *bytes += len as u64;
    }
    if !same(before, &fs::fstat(file)?) {
        return Err(CHANGED);
    }
    Ok(Hash::Ready(format!("{:x}", hasher.finalize())))
}
