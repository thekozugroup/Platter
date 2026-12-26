use super::{CORRUPT, DUPLICATE, LIMIT, MAX_METADATA};
use crate::{Error, Result, Stats};
use std::collections::BTreeMap;
use std::fs::{self, File, Permissions};
use std::io::{self, Read};
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::time::SystemTime;
use tempfile::TempDir;

// A private directory, never exposed to the game or the file manager. The only
// objects created here are ordinary files and directories. Never call unpack().
pub struct Stage {
    temp: TempDir,
    pub stats: Stats,
    pub max_bytes: u64,
    directory_modes: BTreeMap<PathBuf, u32>,
    metadata: u64,
}

impl Stage {
    pub fn new(parent: &Path, max_bytes: u64) -> Result<Self> {
        let temp = tempfile::Builder::new()
            .prefix(".platter-restore-")
            .permissions(Permissions::from_mode(0o700))
            .tempdir_in(parent)?;
        Ok(Self {
            temp,
            stats: Stats::default(),
            max_bytes,
            directory_modes: BTreeMap::new(),
            metadata: 0,
        })
    }

    pub fn path(&self) -> &Path {
        self.temp.path()
    }

    pub fn metadata(&mut self, bytes: u64) -> Result<()> {
        if bytes > MAX_METADATA - self.metadata {
            return Err(LIMIT);
        }
        self.metadata += bytes;
        Ok(())
    }

    fn account(&mut self, bytes: u64) -> Result<()> {
        // Keep very small quotas from admitting a million empty files.
        if self.stats.entries >= 4096 + self.max_bytes / 4096 {
            return Err(LIMIT);
        }
        self.stats.add(bytes, self.max_bytes)
    }

    // Count implicit parent directories too. A single tar entry can require
    // many inodes, including when its payload is zero bytes.
    fn parents(&mut self, relative: &Path) -> Result<()> {
        if relative.as_os_str().is_empty() {
            return Ok(());
        }
        let path = self.path().join(relative);
        if path.try_exists()? {
            return if path.is_dir() {
                Ok(())
            } else {
                Err(DUPLICATE)
            };
        }
        self.parents(relative.parent().ok_or(CORRUPT)?)?;
        self.account(0)?;
        fs::create_dir(path)?;
        Ok(())
    }

    pub fn directory(&mut self, relative: &Path, mode: u32, merge: bool) -> Result<()> {
        self.parents(relative)?;
        if self.directory_modes.contains_key(relative) {
            return if merge { Ok(()) } else { Err(DUPLICATE) };
        }
        self.metadata(relative.as_os_str().len() as u64 + 64)?;
        self.directory_modes.insert(relative.to_owned(), mode);
        Ok(())
    }

    pub fn file(
        &mut self,
        relative: &Path,
        size: u64,
        mode: u32,
        modified: Option<SystemTime>,
        mut source: impl Read,
    ) -> Result<()> {
        self.account(size)?;
        self.parents(relative.parent().ok_or(CORRUPT)?)?;
        let mut target = File::create_new(self.path().join(relative))?;
        // The archive reader and the live-file reader are each capped at size.
        // Short reads must never publish a partially written world.
        let copied =
            io::copy(&mut source.by_ref().take(size), &mut target).map_err(|e| match e.kind() {
                io::ErrorKind::UnexpectedEof | io::ErrorKind::InvalidData => CORRUPT,
                _ => Error::from(e),
            })?;
        if copied != size {
            return Err(CORRUPT);
        }
        if let Some(time) = modified {
            target.set_modified(time)?;
        }
        target.set_permissions(Permissions::from_mode(mode & 0o777))?;
        target.sync_all()?;
        Ok(())
    }

    pub fn finish(&self, mode: u32) -> Result<()> {
        // Set modes after children are written, deepest directories first.
        // Preserve the live root mode and never trust archived owner IDs.
        for (dir, mode) in self.directory_modes.iter().rev() {
            if !dir.as_os_str().is_empty() {
                fs::set_permissions(self.path().join(dir), Permissions::from_mode(mode & 0o777))?;
            }
        }
        let root = File::open(self.path())?;
        root.set_permissions(Permissions::from_mode(mode & 0o777))?;
        root.sync_all()?;
        Ok(())
    }
}
