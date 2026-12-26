//! File manager mutations. All live names are single components relative to
//! already verified directories. Only the worker can see private copy staging.
use super::{
    CHANGED, MAX_BYTES, Stage, browser, caller_connected,
    list::{self, Edited},
    stream::EXISTS,
    walk,
};
use crate::{Error, Result, Stats};
use rustix::fs::{self, AtFlags, FileType, Mode, RenameFlags, Stat};
use rustix::io::Errno;
use serde::Serialize;
use std::ffi::OsStr;
use std::fs::File;
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};

const DURABILITY: &str =
    "Change applied, but the volume could not confirm it was durable. Check disk health.";

fn parent<'a>(live: &File, path: &'a Path) -> Result<(File, &'a OsStr)> {
    browser::validate(path)?;
    let (relative, name) = browser::split(path)?;
    Ok((browser::folder(live, relative)?, name))
}

fn stat(dir: &File, name: &OsStr) -> Result<Stat> {
    fs::statat(dir, name, AtFlags::SYMLINK_NOFOLLOW).map_err(browser::file_error)
}

fn destination<'a>(live: &File, path: &'a Path) -> Result<(File, &'a OsStr)> {
    let (dir, name) = parent(live, path)?;
    match stat(&dir, name) {
        Ok(_) => Err(EXISTS),
        Err(e) if e.code == "not_found" => Ok((dir, name)),
        Err(e) => Err(e),
    }
}

pub(super) fn mkdir(root: &Path, path: &Path) -> Result<Edited> {
    let live = browser::server(root)?;
    if path.as_os_str().is_empty() {
        return Err(EXISTS);
    }
    let (dir, name) = parent(&live, path)?;
    caller_connected()?;
    fs::mkdirat(&dir, name, Mode::from_raw_mode(0o755)).map_err(|err| match err {
        Errno::EXIST => EXISTS,
        other => browser::file_error(other),
    })?;
    let info = stat(&dir, name)?;
    if FileType::from_raw_mode(info.st_mode) != FileType::Directory {
        return Err(CHANGED);
    }
    let mut entry = list::describe(&dir, name, info)?;
    if dir.sync_all().is_err() {
        entry.warning = Some(DURABILITY);
    }
    Ok(entry)
}

pub(super) fn rename(root: &Path, from: &Path, to: &Path) -> Result<Edited> {
    let live = browser::server(root)?;
    let (src, name) = parent(&live, from)?;
    let info = stat(&src, name)?;
    let (dst, new) = destination(&live, to)?;
    if to.starts_with(from) {
        return Err(Error::REQUEST);
    }
    let mut entry = list::describe(&src, name, info)?;
    caller_connected()?;
    fs::renameat_with(&src, name, &dst, new, RenameFlags::NOREPLACE).map_err(|err| match err {
        Errno::EXIST | Errno::NOTEMPTY => EXISTS,
        Errno::INVAL | Errno::NOSYS | Errno::OPNOTSUPP | Errno::XDEV => Error::UNSUPPORTED,
        other => browser::file_error(other),
    })?;
    let moved = stat(&dst, new)?;
    if (moved.st_dev, moved.st_ino) != (info.st_dev, info.st_ino) {
        return Err(CHANGED);
    }
    let same_parent = from.parent() == to.parent();
    let synced = dst.sync_all();
    if (!same_parent && src.sync_all().is_err()) || synced.is_err() {
        entry.warning = Some(DURABILITY);
    }
    Ok(entry)
}

pub(super) fn copy(root: &Path, from: &Path, to: &Path, max_bytes: u64) -> Result<Edited> {
    if !(1..=MAX_BYTES).contains(&max_bytes) {
        return Err(Error::REQUEST);
    }
    let live = browser::server(root)?;
    let (source, info) = browser::source(&live, from)?;
    let (dir, name) = destination(&live, to)?;
    if to.starts_with(from) {
        return Err(Error::REQUEST);
    }
    let mut stage = Stage::new(root.parent().ok_or(Error::REQUEST)?, max_bytes)?;
    let staged = stage.path().join(to);
    let mode = info.mode() & 0o777;
    let modified = Some(info.modified()?);
    if info.is_dir() {
        stage.directory(to, mode, modified, false)?;
        walk::visit_from(&source, to, walk::Task::Copy(&mut stage))?;
    } else {
        copy_file(&mut stage, to, &source, &info)?;
    }
    let restore_mode = stage.mode_after_move(to);
    let mut published = None;
    stage.publish(|_| {
        // The game may have replaced the target parent while we copied.
        let (current, _) = parent(&live, to)?;
        if current.metadata()?.ino() != dir.metadata()?.ino() {
            return Err(CHANGED);
        }
        published = Some(install_copy(&staged, &dir, name, restore_mode)?);
        Ok(())
    })?;
    published.ok_or(CHANGED)
}

// Check the same descriptor after the bounded copy. A growing log would
// otherwise leave an unnoticed prefix at the new destination.
pub(super) fn copy_file(
    stage: &mut Stage,
    path: &Path,
    file: &File,
    before: &std::fs::Metadata,
) -> Result<()> {
    let result = stage.file(
        path,
        before.len(),
        before.mode(),
        Some(before.modified()?),
        file,
    );
    let after = file.metadata()?;
    if before.len() != after.len()
        || before.modified()? != after.modified()?
        || before.ctime() != after.ctime()
        || before.ctime_nsec() != after.ctime_nsec()
        || after.nlink() != 1
    {
        return Err(CHANGED);
    }
    result
}

fn install_copy(
    staged: &Path,
    dir: &File,
    name: &OsStr,
    restore_mode: Option<u32>,
) -> Result<Edited> {
    let copy_parent = File::open(staged.parent().ok_or(Error::REQUEST)?)?;
    let mut entry = list::describe(&copy_parent, name, stat(&copy_parent, name)?)?;
    let pin = restore_mode.map(|_| File::open(staged)).transpose()?;
    caller_connected()?;
    browser::publish(staged, dir, name, EXISTS)?;
    if let (Some(pin), Some(bits)) = (pin, restore_mode) {
        if fs::fchmod(&pin, Mode::from_raw_mode(bits as _)).is_err() {
            entry.warning = Some(
                "Copied the folder, but could not restore its permissions. Check its permissions.",
            );
        } else {
            entry.mode = format!("{bits:04o}");
            if pin.sync_all().is_err() {
                entry.warning = Some(DURABILITY);
            }
        }
    }
    if dir.sync_all().is_err() {
        entry.warning = entry.warning.or(Some(DURABILITY));
    }
    Ok(entry)
}

#[derive(Serialize, Default)]
pub(crate) struct Deleted {
    deleted: Vec<PathBuf>,
    #[serde(skip_serializing_if = "Option::is_none")]
    warning: Option<&'static str>,
}

// Consecutive siblings share one directory sync. Keep just one pinned
// parent and flush it on errors as well as before reporting success.
#[derive(Default)]
struct DeletePass {
    stats: Stats,
    dirty: Option<(u64, File)>,
}

impl DeletePass {
    fn flush(&mut self) {
        if let Some((_, dir)) = self.dirty.take()
            && dir.sync_all().is_err()
        {
            self.stats.warning = Some(DURABILITY);
        }
    }
}

impl Drop for DeletePass {
    fn drop(&mut self) {
        self.flush();
    }
}

// Set an aggregate work budget across the batch, including all roots.
// The first pass validates every path before the first unlink. Hold only
// identities between passes, never a descriptor for every requested path.
fn remove(
    live: &File,
    path: &Path,
    expected: Option<&Stat>,
    pass: &mut DeletePass,
) -> Result<Option<Stat>> {
    let lookup = || -> Result<_> {
        let (dir, name) = parent(live, path)?;
        let info = stat(&dir, name)?;
        Ok((dir, name, info))
    };
    let (dir, name, info) = match lookup() {
        Err(e) if e.code == "not_found" => return Ok(None),
        result => result?,
    };
    let parent = fs::fstat(&dir)?;
    if info.st_dev != parent.st_dev
        || expected.is_some_and(|old| old.st_ino != info.st_ino || old.st_dev != info.st_dev)
    {
        return Err(CHANGED);
    }
    pass.stats.add(0, u64::MAX)?;
    let apply = expected.is_some();
    if !apply {
        walk::writable(&dir)?;
    }
    let directory = FileType::from_raw_mode(info.st_mode) == FileType::Directory;
    if directory {
        let handle = browser::folder(live, path)?;
        if handle.metadata()?.ino() != info.st_ino {
            return Err(CHANGED);
        }
        walk::scan(
            &handle,
            path,
            &mut pass.stats,
            &mut walk::Task::Delete { apply },
        )?;
    }
    if apply {
        if stat(&dir, name)?.st_ino != info.st_ino {
            return Err(CHANGED);
        }
        fs::unlinkat(
            &dir,
            name,
            if directory {
                AtFlags::REMOVEDIR
            } else {
                AtFlags::empty()
            },
        )?;
        if pass
            .dirty
            .as_ref()
            .is_some_and(|(inode, _)| *inode != parent.st_ino)
        {
            pass.flush();
        }
        pass.dirty = Some((parent.st_ino, dir));
    }
    Ok(Some(info))
}

pub(super) fn delete(root: &Path, paths: Vec<PathBuf>) -> Result<Deleted> {
    if !(1..=500).contains(&paths.len()) {
        return Err(Error::REQUEST);
    }
    let live = browser::server(root)?;
    let mut planned = Vec::new();
    let mut budget = DeletePass::default();
    for path in paths {
        caller_connected()?;
        if let Some(info) = remove(&live, &path, None, &mut budget)? {
            planned.push((path, info));
        }
    }
    let mut deleted = Vec::new();
    let mut committed = DeletePass::default();
    for (path, info) in planned {
        caller_connected()?;
        if remove(&live, &path, Some(&info), &mut committed)?.is_some() {
            deleted.push(path);
        }
    }
    committed.flush();
    Ok(Deleted {
        deleted,
        warning: committed.stats.warning,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn changing_a_source_size_cannot_silently_publish_a_prefix() {
        let root = tempfile::tempdir().unwrap();
        let original = root.path().join("live");
        fs::write(&original, "old").unwrap();
        let file = File::open(&original).unwrap();
        let before = file.metadata().unwrap();
        for text in ["longer", ""] {
            fs::write(&original, text).unwrap();
            let mut stage = Stage::new(root.path(), 32).ok().unwrap();
            let error = copy_file(&mut stage, Path::new("copy"), &file, &before)
                .err()
                .unwrap();
            assert_eq!(error.code, "conflict");
        }
    }

    #[test]
    fn a_late_collision_cannot_replace_an_existing_file_or_folder() {
        let stage = tempfile::tempdir().unwrap();
        let root = tempfile::tempdir().unwrap();
        let dir = File::open(root.path()).unwrap();
        for folder in [false, true] {
            let name = OsStr::new(if folder { "folder" } else { "file" });
            let source = stage.path().join(name);
            let live = root.path().join(name);
            let (incoming, winner) = if folder {
                fs::create_dir(&source).unwrap();
                fs::create_dir(&live).unwrap();
                (source.join("child"), live.join("child"))
            } else {
                (source.clone(), live)
            };
            fs::write(&incoming, "incoming").unwrap();
            fs::write(&winner, "winner").unwrap();
            let error = install_copy(&source, &dir, name, None).err().unwrap();
            assert_eq!(error.code, "already_exists");
            assert_eq!(fs::read(incoming).unwrap(), b"incoming");
            assert_eq!(fs::read(winner).unwrap(), b"winner");
        }
    }

    #[test]
    fn a_changed_selection_after_preflight_is_not_deleted() {
        let root = tempfile::tempdir().unwrap();
        let dir = File::open(root.path()).unwrap();
        let path = Path::new("file");
        let live = root.path().join(path);
        fs::write(&live, "selected").unwrap();
        let mut budget = DeletePass::default();
        let old = remove(&dir, path, None, &mut budget).ok().unwrap().unwrap();
        fs::rename(&live, root.path().join("moved")).unwrap();
        fs::write(&live, "replacement").unwrap();
        let error = remove(&dir, path, Some(&old), &mut budget).err().unwrap();
        assert_eq!(error.code, "conflict");
        assert_eq!(fs::read(live).unwrap(), b"replacement");
    }
}
