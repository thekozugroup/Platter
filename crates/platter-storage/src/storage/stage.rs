use super::{
    CORRUPT, DIRECTORY, DUPLICATE, LIMIT, MAX_ENTRIES, MAX_METADATA, caller_connected,
    open_absolute, open_if_present, walk,
};
use crate::{Error, Result, Stats};
use std::collections::BTreeMap;
use std::fs::{self, File, Permissions};
use std::io::{self, Read};
use std::os::unix::fs::{MetadataExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::time::SystemTime;
use tempfile::TempDir;

const PREFIX: &str = ".platter-restore-";
const RANDOM_CHARS: usize = 8;
const POLL_BYTES: u64 = 16 * 1024 * 1024;

// A killed worker can leave a partial stage, a displaced world or the
// previous JAR. Never guess which data to delete from a directory name.
pub(super) fn recovery(parent: &Path) -> Result<Stats> {
    use rustix::fs::{AtFlags, Dir, FileType, statat};
    use rustix::io::Errno;

    let mut stats = Stats::default();
    let Some(root) = open_if_present(parent, DIRECTORY)? else {
        return Ok(stats);
    };
    for (index, entry) in Dir::read_from(&root)?.enumerate() {
        if index as u64 >= MAX_ENTRIES + 2 {
            return Err(LIMIT);
        }
        let entry = entry?;
        let name = entry.file_name();
        if ![PREFIX, ".platter-write-", ".platter-jar-"]
            .iter()
            .any(|prefix| name.to_bytes().starts_with(prefix.as_bytes()))
        {
            continue;
        }
        let info = match statat(&root, name, AtFlags::SYMLINK_NOFOLLOW) {
            Err(Errno::NOENT) => continue,
            result => result?,
        };
        if FileType::from_raw_mode(info.st_mode) == FileType::Directory {
            stats.entries += 1;
        }
    }
    if stats.entries > 0 {
        stats.warning = Some(
            "Found retained .platter-restore-*, .platter-write-* or .platter-jar-* folders in the servers directory. They may contain previous worlds, mods or unfinished writes. Keep affected servers stopped. Compare the files with live data, .platter/mods.json and backups. Save a copy before manual cleanup.",
        );
    }
    Ok(stats)
}

// Account across file boundaries, so thousands of medium-sized members do
// not postpone cancellation by many gigabytes. The caller checks headers too.
pub(super) fn copy_file(
    mut source: impl Read,
    mut target: impl io::Write,
    previous_bytes: u64,
    mut size: u64,
    mut check: impl FnMut() -> Result<()>,
) -> Result<()> {
    let mut until_poll = POLL_BYTES - previous_bytes % POLL_BYTES;
    while size > 0 {
        let chunk = size.min(until_poll);
        let copied =
            io::copy(&mut source.by_ref().take(chunk), &mut target).map_err(|e| {
                match e.kind() {
                    io::ErrorKind::UnexpectedEof | io::ErrorKind::InvalidData => CORRUPT,
                    _ => Error::from(e),
                }
            })?;
        if copied != chunk {
            return Err(CORRUPT);
        }
        size -= copied;
        if copied == until_poll {
            check()?;
            until_poll = POLL_BYTES;
        }
    }
    Ok(())
}

// The walker uses openat, while staging uses absolute paths. Ensure a native
// archive can be extracted into its sibling staging directory on this host.
pub(super) fn max_relative_path(parent: &Path) -> usize {
    #[cfg(target_os = "macos")]
    const PATH_MAX: usize = 1024;
    #[cfg(target_os = "linux")]
    const PATH_MAX: usize = 4096;
    // Two separators and the terminating NUL.
    PATH_MAX.saturating_sub(parent.as_os_str().len() + PREFIX.len() + RANDOM_CHARS + 3)
}

#[derive(Default)]
struct Directory {
    // An implicit parent has no mode until an explicit directory entry arrives.
    mode: Option<u32>,
    modified: Option<SystemTime>,
}

// A private directory, never exposed to the game or the file manager. The only
// objects created here are ordinary files and directories. Never call unpack().
pub struct Stage {
    sync: super::sync::FileSync,
    temp: TempDir,
    pub stats: Stats,
    pub max_bytes: u64,
    directories: BTreeMap<PathBuf, Directory>,
    metadata: u64,
}

impl Stage {
    pub fn new(parent: &Path, max_bytes: u64) -> Result<Self> {
        let temp = tempfile::Builder::new()
            .prefix(PREFIX)
            .rand_bytes(RANDOM_CHARS)
            .permissions(Permissions::from_mode(0o700))
            .tempdir_in(parent)?;
        Ok(Self {
            sync: super::sync::FileSync::default(),
            temp,
            stats: Stats::default(),
            max_bytes,
            directories: BTreeMap::from([(PathBuf::new(), Directory::default())]),
            metadata: 64,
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

    // Count implicit parent directories too. A single tar entry can require
    // many inodes, including when its payload is zero bytes.
    fn parents(&mut self, relative: &Path) -> Result<()> {
        if self.directories.contains_key(relative) {
            return Ok(());
        }
        self.parents(relative.parent().ok_or(CORRUPT)?)?;
        self.stats.account(0, self.max_bytes)?;
        self.metadata(relative.as_os_str().len() as u64 + 64)?;
        fs::create_dir(self.path().join(relative))?;
        self.directories
            .insert(relative.to_owned(), Directory::default());
        Ok(())
    }

    pub fn directory(
        &mut self,
        relative: &Path,
        mode: u32,
        modified: Option<SystemTime>,
        merge: bool,
    ) -> Result<()> {
        self.parents(relative)?;
        let dir = self.directories.get_mut(relative).ok_or(CORRUPT)?;
        if dir.mode.is_some() {
            return if merge { Ok(()) } else { Err(DUPLICATE) };
        }
        dir.mode = Some(mode);
        dir.modified = modified;
        Ok(())
    }

    pub fn file(
        &mut self,
        relative: &Path,
        size: u64,
        mode: u32,
        modified: Option<SystemTime>,
        source: impl Read,
    ) -> Result<()> {
        let previous_bytes = self.stats.bytes;
        self.stats.account(size, self.max_bytes)?;
        self.parents(relative.parent().ok_or(CORRUPT)?)?;
        let mut target = File::create_new(self.path().join(relative))?;
        copy_file(source, &mut target, previous_bytes, size, caller_connected)?;
        if let Some(time) = modified {
            target.set_modified(time)?;
        }
        target.set_permissions(Permissions::from_mode(mode & 0o777))?;
        self.sync.submit(target)?;
        Ok(())
    }

    fn reset_modes(&self) {
        // Only trusted files and directories created by this worker
        // exist in staging. Undo restrictive modes top down, including
        // 000 directories that cannot be reopened by descriptor.
        let owner = Permissions::from_mode(0o700);
        let _ = fs::set_permissions(self.path(), owner.clone());
        for (dir, metadata) in &self.directories {
            if metadata.mode.is_some_and(|bits| bits & 0o700 != 0o700) {
                let _ = fs::set_permissions(self.path().join(dir), owner.clone());
            }
        }
    }

    // The game keeps its existing directory and settings. The corresponding
    // private staging folder must stay writable while we move out its children.
    pub(super) fn merge_folder(&mut self, relative: &Path) -> Result<()> {
        *self.directories.get_mut(relative).ok_or(CORRUPT)? = Directory::default();
        Ok(())
    }

    // Unix requires write permission on a directory when rename changes
    // its ".." entry. Only the root of a moved subtree needs this exception.
    // The caller restores the intended mode through a pinned descriptor.
    pub(super) fn mode_after_move(&mut self, relative: &Path) -> Option<u32> {
        let mode = self.directories.get_mut(relative)?.mode.as_mut()?;
        if *mode & 0o200 != 0 {
            return None;
        }
        let original = *mode & 0o777;
        *mode |= 0o700;
        Some(original)
    }

    pub(super) fn publish(
        mut self,
        install: impl FnOnce(&mut bool) -> Result<()>,
    ) -> Result<Stats> {
        self.sync.finish()?;
        let mut retain = false;
        let result = self
            .finish(0o700, &mut File::sync_all)
            .and_then(|()| install(&mut retain));
        if retain {
            // Rollback can bring live game writes back into staging. Never
            // chmod or recursively remove anything from this point onward.
            let _ = self.temp.keep();
        } else if result.is_err() {
            self.reset_modes();
        }
        result.map(|_| self.stats)
    }

    pub fn commit(
        self,
        live: Option<&File>,
        publish: impl FnOnce(&Path) -> Result<()>,
    ) -> Result<Stats> {
        self.commit_with_sync(live, publish, File::sync_all)
    }

    fn commit_with_sync(
        mut self,
        live: Option<&File>,
        publish: impl FnOnce(&Path) -> Result<()>,
        mut sync_dir: impl FnMut(&File) -> io::Result<()>,
    ) -> Result<Stats> {
        let mode = match live {
            Some(dir) => dir.metadata()?.mode(),
            // No existing game permissions to inherit. Keep this world
            // private to the panel user, regardless of the archive's mode.
            None => 0o700,
        };
        self.sync.finish()?;
        let parent = open_absolute(self.path().parent().ok_or(Error::REQUEST)?, DIRECTORY)?;
        if let Err(error) = self
            .finish(mode, &mut sync_dir)
            .and_then(|()| publish(self.path()))
        {
            self.reset_modes();
            return Err(error);
        }

        // From this point on, never report a failed restore. The game has
        // its new world, and the displaced tree may contain read-only dirs.
        let displaced = self.temp.keep();
        let Some(live) = live else {
            // A no-replace rename leaves no displaced tree to clean up.
            if sync_dir(&parent).is_err() {
                self.stats.warning = Some(
                    "Restore completed, but the server volume could not confirm the new directory was saved. Keep the server stopped. Check disk health and verify the restored files.",
                );
            }
            return Ok(self.stats);
        };
        // Never delete the previous world until the sibling exchange is durable.
        // Both names are in this one parent. An error here cannot undo the swap.
        if sync_dir(&parent).is_err() {
            self.stats.warning = Some(
                "Restore completed, but the server volume could not confirm the directory swap was saved. Keep the server stopped. Ask an administrator to check disk health and verify the restored files. The previous world was retained in a sibling .platter-restore-* directory.",
            );
            return Ok(self.stats);
        }
        if fs::remove_dir_all(&displaced).is_err()
            && (walk::visit(live, walk::Task::PrepareCleanup).is_err()
                || fs::remove_dir_all(displaced).is_err())
        {
            self.stats.warning = Some(
                "Restore completed, but the displaced server directory could not be removed. Ask an administrator to check the server volume for leftover .platter-restore-* directories.",
            );
        }
        Ok(self.stats)
    }

    fn finish(&self, mode: u32, sync_dir: &mut impl FnMut(&File) -> io::Result<()>) -> Result<()> {
        // A file sync alone cannot persist its directory entry. Reverse path
        // order visits children before parents, including implicit directories.
        // Preserve the live root mode and never trust archived owner IDs.
        for (index, (dir, metadata)) in self.directories.iter().rev().enumerate() {
            if index % 256 == 0 {
                caller_connected()?;
            }
            let handle = File::open(self.path().join(dir))?;
            if dir.as_os_str().is_empty() {
                handle.set_permissions(Permissions::from_mode(mode & 0o777))?;
            } else if let Some(bits) = metadata.mode {
                if let Some(time) = metadata.modified {
                    handle.set_modified(time)?;
                }
                handle.set_permissions(Permissions::from_mode(bits & 0o777))?;
            }
            sync_dir(&handle)?;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use rustix::fs::{CWD, RenameFlags, renameat_with};

    fn staged(parent: &Path, mode: u32) -> Stage {
        let mut stage = Stage::new(parent, 1024).unwrap_or_else(|e| panic!("{}", e.message));
        // The archive omits "world", and lists "region" after its file.
        stage
            .file(Path::new("world/region/new"), 3, 0o600, None, &b"new"[..])
            .unwrap_or_else(|e| panic!("{}", e.message));
        stage
            .directory(Path::new("world/region"), mode, None, false)
            .unwrap_or_else(|e| panic!("{}", e.message));
        stage
    }

    #[test]
    fn failed_implicit_directory_sync_aborts_before_exchange_and_removes_restricted_staging() {
        let tmp = tempfile::tempdir().unwrap();
        let live = File::open(tmp.path()).unwrap();
        let stage = staged(tmp.path(), 0);
        let staged = stage.path().to_owned();
        let child = fs::metadata(staged.join("world/region")).unwrap().ino();
        let parent = fs::metadata(staged.join("world")).unwrap().ino();
        let mut synced = Vec::new();
        let result = stage.commit_with_sync(
            Some(&live),
            |_| panic!("exchange attempted after a directory sync failure"),
            |dir| {
                let ino = dir.metadata()?.ino();
                synced.push(ino);
                if ino == parent {
                    return Err(io::Error::other("directory sync failed"));
                }
                dir.sync_all()
            },
        );
        assert!(result.is_err());
        assert_eq!(synced, [child, parent]);
        assert!(!staged.exists());
    }

    #[test]
    fn failed_parent_sync_after_exchange_warns_and_preserves_both_worlds() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("server");
        fs::create_dir(&root).unwrap();
        fs::write(root.join("old"), b"old").unwrap();
        let live = File::open(&root).unwrap();
        let stage = staged(tmp.path(), 0o700);
        let displaced = stage.path().to_owned();
        let expected = ["world/region", "world", "", ".."]
            .map(|path| fs::metadata(displaced.join(path)).unwrap().ino());
        let mut synced = Vec::new();
        let result = stage
            .commit_with_sync(
                Some(&live),
                |staged| {
                    renameat_with(CWD, staged, CWD, &root, RenameFlags::EXCHANGE)?;
                    Ok(())
                },
                |dir| {
                    let ino = dir.metadata()?.ino();
                    synced.push(ino);
                    if ino == expected[3] {
                        assert!(root.join("world/region/new").exists());
                        assert!(displaced.join("old").exists());
                        return Err(io::Error::other("parent sync failed"));
                    }
                    dir.sync_all()
                },
            )
            .unwrap_or_else(|e| panic!("{}", e.message));
        assert_eq!(synced, expected);
        assert!(
            result
                .warning
                .is_some_and(|w| w.contains("retained") && w.len() < 512)
        );
        assert_eq!(fs::read(root.join("world/region/new")).unwrap(), b"new");
        assert_eq!(fs::read(displaced.join("old")).unwrap(), b"old");
    }

    #[test]
    fn failed_parent_sync_after_a_new_install_reports_success_without_a_phantom_old_world() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("server");
        let parent = fs::metadata(tmp.path()).unwrap().ino();
        let stage = staged(tmp.path(), 0o700);
        let result = stage
            .commit_with_sync(
                None,
                |staged| {
                    renameat_with(CWD, staged, CWD, &root, RenameFlags::NOREPLACE)?;
                    Ok(())
                },
                |dir| {
                    if dir.metadata()?.ino() == parent {
                        return Err(io::Error::other("parent sync failed"));
                    }
                    dir.sync_all()
                },
            )
            .unwrap_or_else(|e| panic!("{}", e.message));
        assert!(
            result
                .warning
                .is_some_and(|s| s.contains("new directory") && !s.contains("retained"))
        );
        assert_eq!(fs::read(root.join("world/region/new")).unwrap(), b"new");
        assert_eq!(fs::read_dir(tmp.path()).unwrap().count(), 1);
    }

    #[test]
    fn cancellation_budget_spans_files_and_stops_mid_member() {
        let mut target = Vec::new();
        let result = copy_file(
            io::repeat(42),
            &mut target,
            POLL_BYTES - 4,
            POLL_BYTES * 3,
            || Err(Error::REQUEST),
        );
        assert!(result.is_err());
        assert_eq!(target, [42; 4]);
        let mut polls = 0;
        assert!(
            copy_file(io::repeat(0), io::sink(), 0, POLL_BYTES * 2 + 1, || {
                polls += 1;
                Ok(())
            })
            .is_ok()
        );
        assert_eq!(polls, 2);
        assert!(copy_file(&b"short"[..], io::sink(), 0, 6, || Ok(())).is_err());
    }
}
