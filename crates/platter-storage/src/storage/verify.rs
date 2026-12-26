//! A dry run of the backup reader. No access to the live server tree is
//! needed. In particular, never create a staging directory to test a backup.
use super::{
    DIRECTORY, DUPLICATE, LIMIT, MAX_BYTES, MAX_METADATA, MAX_PATH, UNSAFE, archive, browser,
    caller_connected, open_if_present, stage, stream,
};
use crate::{Error, Result, Stats};
use rustix::fs::fstat;
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::fs::File;
use std::io::{self, Read};
use std::os::unix::ffi::OsStrExt;
use std::path::{Component, Path};
use std::time::SystemTime;

const CHANGED: Error = Error::new(
    "conflict",
    "The backup archive changed. Verify it again before restoring.",
);
const MISSING: Error = Error::new("not_found", "That backup archive is missing.");

pub(super) fn valid_checksum(checksum: &str) -> bool {
    checksum.len() == 64 && checksum.bytes().all(|b| b.is_ascii_hexdigit())
}

pub(super) const SIZE_MISMATCH: Error = Error::new(
    "conflict",
    "That backup archive does not match its recorded size.",
);

pub(super) fn validate(root: &Path, archive: &Path, checksum: &str, max_bytes: u64) -> Result<()> {
    if !(1..=MAX_BYTES).contains(&max_bytes)
        || !valid_checksum(checksum)
        || archive.starts_with(root)
        || !root.is_absolute()
        || root.file_name().is_none()
        || root.as_os_str().len() > MAX_PATH
        || root.as_os_str().as_bytes().contains(&0)
        || root.components().any(|part| part == Component::ParentDir)
    {
        return Err(Error::REQUEST);
    }
    Ok(())
}

// Both verification and restore use the same descriptor-relative open.
// Check the leaf type before opening it, then check the resulting inode.
pub(super) fn open(archive: &Path) -> Result<File> {
    let (parent, name) = browser::split(archive)?;
    let directory = open_if_present(parent, DIRECTORY)
        .map_err(|error| {
            if error.code == "conflict" {
                UNSAFE
            } else {
                error
            }
        })?
        .ok_or(MISSING)?;
    let (file, info) = browser::source(&directory, Path::new(name))?;
    if !info.is_file() {
        return Err(UNSAFE);
    }
    Ok(file)
}

pub(super) fn backup(
    root: &Path,
    archive: &Path,
    checksum: &str,
    size_bytes: Option<u64>,
    max_bytes: u64,
) -> Result<Stats> {
    validate(root, archive, checksum, max_bytes)?;
    caller_connected()?;
    let file = open(archive)?;
    let before = fstat(&file)?;
    if size_bytes.is_some_and(|n| u64::try_from(before.st_size) != Ok(n)) {
        return Err(SIZE_MISMATCH);
    }
    let mut check = Check {
        paths: BTreeMap::new(),
        stats: Stats::default(),
        metadata: 64,
        max_path: stage::max_relative_path(root.parent().ok_or(Error::REQUEST)?),
        max_bytes,
    };
    let result = archive::extract(file, archive::Source::Backup(checksum), &mut check);
    caller_connected()?;
    let current = open(archive).map_err(|_| CHANGED)?;
    if !stream::unchanged(&before, &fstat(&current)?) {
        return Err(CHANGED);
    }
    result?;
    Ok(check.stats)
}

enum Kind {
    Parent,
    Directory,
    File,
}

struct Check {
    // Up to a million paths can repeat long parent prefixes. Retain fixed
    // fingerprints of the normalized raw paths instead of the names themselves.
    paths: BTreeMap<[u8; 32], Kind>,
    stats: Stats,
    metadata: u64,
    max_path: usize,
    max_bytes: u64,
}

impl Check {
    fn add(&mut self, path: &Path, kind: Kind, bytes: u64) -> Result<()> {
        let raw = path.as_os_str().as_bytes();
        if raw.len() > self.max_path {
            return Err(LIMIT);
        }
        let key: [u8; 32] = Sha256::digest(raw).into();
        if let Some(previous) = self.paths.get_mut(&key) {
            // An implicit parent may later get an explicit directory record.
            return match (&*previous, kind) {
                (Kind::Parent, Kind::Directory) => {
                    *previous = Kind::Directory;
                    Ok(())
                }
                (Kind::Parent | Kind::Directory, Kind::Parent) => Ok(()),
                _ => Err(DUPLICATE),
            };
        }
        if let Some(parent) = path.parent() {
            self.add(parent, Kind::Parent, 0)?;
            self.stats.account(bytes, self.max_bytes)?;
            if !matches!(kind, Kind::File) {
                self.account_metadata(raw.len() as u64 + 64)?;
            }
        }
        self.paths.insert(key, kind);
        Ok(())
    }

    fn account_metadata(&mut self, size: u64) -> Result<()> {
        if size > MAX_METADATA - self.metadata {
            return Err(LIMIT);
        }
        self.metadata += size;
        Ok(())
    }
}

impl archive::Target for Check {
    fn max_bytes(&self) -> u64 {
        self.max_bytes
    }

    fn metadata(&mut self, size: u64) -> Result<()> {
        self.account_metadata(size)
    }

    fn directory(&mut self, path: &Path, _: u32, _: Option<SystemTime>) -> Result<()> {
        self.add(path, Kind::Directory, 0)
    }

    fn file(
        &mut self,
        path: &Path,
        size: u64,
        _: u32,
        _: Option<SystemTime>,
        data: &mut dyn Read,
    ) -> Result<()> {
        let previous = self.stats.bytes;
        self.add(path, Kind::File, size)?;
        stage::copy_file(data, io::sink(), previous, size, caller_connected)
    }
}
