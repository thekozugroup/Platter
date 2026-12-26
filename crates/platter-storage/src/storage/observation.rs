//! Descriptor identity and mount checks shared by read-only inspections.
use super::{CHANGED, DIRECTORY, UNSAFE, teardown};
use crate::{Error, Result};
use rustix::fs::{self, AtFlags, FileType, Stat};
use rustix::io::Errno;
use std::fs::File;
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
