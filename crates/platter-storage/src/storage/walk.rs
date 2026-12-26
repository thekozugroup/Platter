use super::{
    CHANGED, DIRECTORY, DUPLICATE, LIMIT, MAX_DEPTH, MAX_PATH, REGULAR, Stage, UNSAFE, backup,
    caller_connected,
};
use crate::{Result, Stats};
use rustix::fs::{self, AtFlags, Dir, FileType, Mode};
use std::ffi::OsStr;
use std::fs::{File, Metadata};
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::MetadataExt;
use std::path::Path;

pub enum Task<'a> {
    Usage,
    // Require a stable view for the pre-exchange validation pass.
    Validate,
    // Used only after exchange, on the discarded tree.
    PrepareCleanup,
    Merge(&'a mut Stage),
    Copy(&'a mut Stage),
    Delete { apply: bool },
    Backup(&'a mut backup::Writer),
}

// Sample the *same* open descriptor after a bounded read. Length alone
// cannot detect a game rewriting a region in place. Ignore atime, which
// the read itself can advance. No guarantee across different files.
pub(super) fn unchanged(file: &File, before: &Metadata) -> Result<bool> {
    let after = file.metadata()?;
    Ok(after.nlink() == 1
        && before.len() == after.len()
        && before.mtime() == after.mtime()
        && before.mtime_nsec() == after.mtime_nsec()
        && before.ctime() == after.ctime()
        && before.ctime_nsec() == after.ctime_nsec())
}

// Bounded depth-first traversal. Do not queue a path for every child in a
// large directory. Usage counts apparent regular-file bytes like the old
// local driver. Never follow links, including links to other directories.
pub fn visit(root: &File, task: Task<'_>) -> Result<Stats> {
    visit_from(root, Path::new(""), task)
}

pub(super) fn visit_from(root: &File, base: &Path, mut task: Task<'_>) -> Result<Stats> {
    let mut stats = Stats::default();
    scan(root, base, &mut stats, &mut task)?;
    Ok(stats)
}

pub(super) fn scan(root: &File, base: &Path, stats: &mut Stats, task: &mut Task<'_>) -> Result<()> {
    walk(
        Dir::read_from(root)?,
        base,
        base.components().count(),
        stats,
        task,
    )
}

pub(super) fn writable(dir: impl std::os::fd::AsFd) -> Result<()> {
    fs::accessat(
        dir,
        ".",
        fs::Access::WRITE_OK | fs::Access::EXEC_OK,
        AtFlags::empty(),
    )?;
    Ok(())
}

fn walk(
    mut entries: Dir,
    relative: &Path,
    depth: usize,
    stats: &mut Stats,
    task: &mut Task<'_>,
) -> Result<()> {
    // Consume each child descriptor in Dir instead of duplicating it. This
    // keeps a 128-level walk below the usual macOS 256-descriptor soft limit.
    let dir = entries.fd()?;
    let directory = fs::fstat(dir)?;
    #[cfg(target_os = "macos")]
    let device = directory.st_dev as u64;
    #[cfg(target_os = "linux")]
    let device = directory.st_dev;
    // A bind mount can share the parent device. Never recurse into such a
    // tree when copying or deleting the displaced world after exchange.
    #[cfg(target_os = "linux")]
    if depth > 0
        && fs::statx(dir, "", AtFlags::EMPTY_PATH, fs::StatxFlags::MNT_ID)?
            .stx_attributes
            .contains(fs::StatxAttributes::MOUNT_ROOT)
    {
        return Err(UNSAFE);
    }
    if matches!(task, Task::PrepareCleanup) && directory.st_mode & 0o700 != 0o700 {
        // Only modify verified directory descriptors. A displaced tree can
        // still contain symlinks and hard links to objects outside the world.
        fs::fchmod(dir, Mode::RWXU)?;
    }
    if matches!(task, Task::Delete { apply: false }) {
        writable(dir)?;
    }
    while let Some(entry) = entries.read() {
        let dir = entries.fd()?;
        let entry = entry?;
        let name = entry.file_name();
        if matches!(name.to_bytes(), b"." | b"..") {
            continue;
        }
        let child = relative.join(OsStr::from_bytes(name.to_bytes()));
        if !matches!(task, Task::PrepareCleanup) && stats.entries.is_multiple_of(4096) {
            caller_connected()?;
        }
        if let Task::Backup(writer) = task
            && writer.ignore.matches(&child)
        {
            // Excluded paths still count against the scan budget. Never
            // stat or open them, even when the excluded entry is a link.
            stats.add(0, u64::MAX)?;
            continue;
        }
        if depth >= MAX_DEPTH || child.as_os_str().len() > MAX_PATH {
            return Err(LIMIT);
        }
        let Some(info) = task.observed(fs::statat(dir, name, AtFlags::SYMLINK_NOFOLLOW))? else {
            // A rotated log may disappear between readdir and stat. Count
            // the scanned name against the work limit, with no file bytes.
            stats.add(0, u64::MAX)?;
            continue;
        };
        #[cfg(target_os = "macos")]
        let dev = info.st_dev as u64;
        #[cfg(target_os = "linux")]
        let dev = info.st_dev;
        if dev != device {
            return Err(UNSAFE);
        }
        let kind = FileType::from_raw_mode(info.st_mode);
        let size = if kind == FileType::RegularFile {
            info.st_size as u64
        } else {
            0
        };
        stats.add(size, (1 << 53) - 1)?;
        if let Task::Delete { apply } = task
            && kind != FileType::Directory
        {
            if *apply {
                fs::unlinkat(dir, name, AtFlags::empty())?;
            }
            continue;
        }
        match kind {
            FileType::Directory => {
                let Some(fd) = task.observed(fs::openat(dir, name, DIRECTORY, Mode::empty()))?
                else {
                    continue;
                };
                let subdir = File::from(fd);
                let actual = subdir.metadata()?;
                if actual.dev() != device || actual.ino() != info.st_ino {
                    return Err(task.changed());
                }
                match task {
                    Task::Merge(stage) => {
                        stage.directory(&child, actual.mode(), Some(actual.modified()?), true)?
                    }
                    Task::Copy(stage) => {
                        stage.directory(&child, actual.mode(), Some(actual.modified()?), false)?
                    }
                    Task::Backup(writer) => writer.directory(&child, &actual)?,
                    Task::Usage | Task::Validate | Task::PrepareCleanup | Task::Delete { .. } => {}
                }
                walk(Dir::new(subdir)?, &child, depth + 1, stats, task)?;
                if matches!(task, Task::Delete { apply: true }) {
                    let current = fs::statat(dir, name, AtFlags::SYMLINK_NOFOLLOW)?;
                    if current.st_ino != info.st_ino || current.st_dev != info.st_dev {
                        return Err(CHANGED);
                    }
                    fs::unlinkat(dir, name, AtFlags::REMOVEDIR)?;
                }
            }
            FileType::RegularFile => {
                if matches!(task, Task::Usage | Task::Validate | Task::PrepareCleanup) {
                    continue;
                }
                if info.st_nlink != 1 {
                    return Err(task.link_error());
                }
                if let Task::Merge(stage) = task {
                    let target = stage.path().join(&child);
                    if target.try_exists()? {
                        if !target.is_file() {
                            return Err(DUPLICATE);
                        }
                        continue;
                    }
                }
                let Some(fd) = task.observed(fs::openat(
                    dir,
                    name,
                    REGULAR | rustix::fs::OFlags::NOCTTY,
                    Mode::empty(),
                ))?
                else {
                    continue;
                };
                let file = File::from(fd);
                let actual = file.metadata()?;
                if !actual.is_file()
                    || actual.dev() != device
                    || actual.nlink() != 1
                    || super::browser::mount_root(&file)?
                {
                    return Err(CHANGED);
                }
                if actual.ino() != info.st_ino || actual.len() != size {
                    return Err(task.changed());
                }
                match task {
                    Task::Copy(stage) | Task::Merge(stage) => {
                        super::edit::copy_file(stage, &child, &file, &actual)?
                    }
                    Task::Backup(writer) => writer.file(&child, &actual, file)?,
                    Task::Usage | Task::Validate | Task::PrepareCleanup | Task::Delete { .. } => {}
                }
            }
            _ if !matches!(task, Task::Usage | Task::Validate | Task::PrepareCleanup) => {
                return Err(task.link_error());
            }
            _ => {}
        }
    }
    // A rename can swap a child or an entire subtree while its old
    // descriptor remains readable. Check each parent as its walk ends.
    if matches!(task, Task::Copy(_) | Task::Merge(_) | Task::Backup(_))
        && !super::observation::same(&directory, &fs::fstat(entries.fd()?)?)
    {
        return Err(task.changed());
    }
    Ok(())
}

impl Task<'_> {
    fn changed(&self) -> crate::Error {
        if matches!(self, Self::Backup(_)) {
            backup::SAVE_CHANGED
        } else {
            CHANGED
        }
    }

    fn observed<T>(&self, result: rustix::io::Result<T>) -> Result<Option<T>> {
        match result {
            Err(rustix::io::Errno::NOENT) if matches!(self, Self::Usage) => Ok(None),
            Err(rustix::io::Errno::NOENT) if matches!(self, Self::Backup(_)) => {
                Err(backup::SAVE_CHANGED)
            }
            other => Ok(Some(other?)),
        }
    }

    fn link_error(&self) -> crate::Error {
        if matches!(self, Self::Backup(_)) {
            backup::LINK
        } else {
            UNSAFE
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use rustix::io::Errno;

    #[test]
    fn missing_backup_source_is_a_conflict_but_access_errors_are_not() {
        let root = tempfile::tempdir().unwrap();
        let mut writer = backup::Writer::new(
            tempfile::tempfile().unwrap(),
            super::super::ignore::Ignore::new(vec![]).ok().unwrap(),
            32,
            root.path(),
            false,
        );
        let task = Task::Backup(&mut writer);
        let changed = task.observed::<()>(Err(Errno::NOENT)).err().unwrap();
        assert_eq!(changed.code, "conflict");
        assert_eq!(changed.message, backup::SAVE_CHANGED.message);
        assert_eq!(task.changed().message, changed.message);
        for error in [Errno::ACCESS, Errno::LOOP, Errno::NOTDIR] {
            let blocked = task.observed::<()>(Err(error)).err().unwrap();
            assert_ne!(blocked.message, changed.message);
        }
    }

    #[test]
    fn only_usage_skips_a_disappearing_child_and_only_for_not_found() {
        let missing = || fs::statat(fs::CWD, "", AtFlags::SYMLINK_NOFOLLOW);
        assert!(matches!(Task::Usage.observed(missing()), Ok(None)));
        assert!(Task::Validate.observed(missing()).is_err());
        assert!(Task::PrepareCleanup.observed(missing()).is_err());
        for error in [Errno::ACCESS, Errno::LOOP, Errno::NOTDIR] {
            assert!(Task::Usage.observed::<()>(Err(error)).is_err());
        }
    }
}
