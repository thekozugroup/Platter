//! File manager archives. The trusted private servers parent holds staging,
//! outside the game's bind. Existing directories never move or change mode.
//! Each publication moves one complete, previously absent subtree. Existing
//! folders may need several moves. There is no atomic multi-rename on Unix.
use super::{
    CHANGED, DIRECTORY, MAX_BYTES, MAX_DEPTH, REGULAR, Stage, UNSAFE, archive, backup,
    caller_connected, ignore::Ignore, open_if_present, walk,
};
use crate::{Error, Result, Stats};
use rustix::fs::{self, AtFlags, FileType, Mode, OFlags, RenameFlags};
use rustix::io::Errno;
use std::ffi::OsStr;
use std::fs::{File, Metadata};
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};

const EXISTS: Error = Error::new(
    "conflict",
    "A file already exists. Choose an empty folder for extraction.",
);
const ARCHIVE_EXISTS: Error = Error::new("conflict", "Choose a new filename for the archive.");
const MISSING: Error = Error::new("not_found", "That file or folder could not be found.");
const INVALID: Error = Error::new("bad_request", "That path is not a safe server folder.");
const RETAINED: Error = Error::new(
    "conflict",
    "Extraction was interrupted. Some entries may have moved. Ask an administrator to compare the destination with the retained .platter-restore-* folder before retrying.",
);

pub(super) fn validate(relative: &Path) -> Result<()> {
    let text = relative.to_str().ok_or(UNSAFE)?;
    if text.encode_utf16().count() > 1024
        || text.contains(['\\', '\0'])
        || text.split('/').count() > MAX_DEPTH
        || (!text.is_empty() && text.split('/').any(|s| matches!(s, "" | "." | "..")))
    {
        return Err(Error::REQUEST);
    }
    Ok(())
}

pub(super) fn server(root: &Path) -> Result<File> {
    let absolute = root
        .to_str()
        .and_then(|s| s.strip_prefix('/'))
        .ok_or(Error::REQUEST)?;
    if absolute.contains('\0') || absolute.split('/').any(|s| matches!(s, "" | "." | "..")) {
        return Err(Error::REQUEST);
    }
    open_if_present(root, DIRECTORY)
        .map_err(|err| match err.code {
            "bad_request" | "conflict" => INVALID,
            _ => err,
        })?
        .ok_or(MISSING)
}

pub(super) fn file_error(error: Errno) -> Error {
    match error {
        Errno::NOENT => MISSING,
        Errno::NOTDIR | Errno::LOOP | Errno::NAMETOOLONG => INVALID,
        other => other.into(),
    }
}

pub(super) fn mount_root(_file: &File) -> Result<bool> {
    #[cfg(target_os = "linux")]
    return Ok(
        fs::statx(_file, "", AtFlags::EMPTY_PATH, fs::StatxFlags::MNT_ID)?
            .stx_attributes
            .contains(fs::StatxAttributes::MOUNT_ROOT),
    );
    #[cfg(target_os = "macos")]
    Ok(false)
}

pub(super) fn folder(root: &File, path: &Path) -> Result<File> {
    open_folder(root, path, false)
}

pub(super) fn open_folder(root: &File, path: &Path, create: bool) -> Result<File> {
    validate(path)?;
    let device = root.metadata()?.dev();
    let mut current = root.try_clone()?;
    for part in path {
        let open = || fs::openat(&current, part, DIRECTORY, Mode::empty());
        current = match open() {
            Err(Errno::NOENT) if create => {
                match fs::mkdirat(
                    &current,
                    part,
                    Mode::RWXU | Mode::RGRP | Mode::XGRP | Mode::ROTH | Mode::XOTH,
                ) {
                    Ok(()) => current.sync_all()?,
                    Err(Errno::EXIST) => {}
                    Err(err) => return Err(err.into()),
                }
                open()
            }
            result => result,
        }
        .map_err(file_error)?
        .into();
        if current.metadata()?.dev() != device || mount_root(&current)? {
            return Err(INVALID);
        }
    }
    Ok(current)
}

pub(super) fn split(path: &Path) -> Result<(&Path, &OsStr)> {
    Ok((
        path.parent().ok_or(Error::REQUEST)?,
        path.file_name().ok_or(Error::REQUEST)?,
    ))
}

// Inspect before opening so special files and links cannot be used as sources.
// Check again against the open descriptor in case the game replaced the path.
pub(super) fn source(root: &File, path: &Path) -> Result<(File, Metadata)> {
    validate(path)?;
    let (parent, name) = split(path)?;
    let dir = folder(root, parent)?;
    let info = fs::statat(&dir, name, AtFlags::SYMLINK_NOFOLLOW).map_err(file_error)?;
    let flags = match FileType::from_raw_mode(info.st_mode) {
        FileType::Directory => DIRECTORY,
        FileType::RegularFile if info.st_nlink == 1 => REGULAR | OFlags::NOCTTY,
        _ => return Err(UNSAFE),
    };
    let file = File::from(fs::openat(&dir, name, flags, Mode::empty()).map_err(file_error)?);
    let actual = file.metadata()?;
    if info.st_dev != fs::fstat(&dir)?.st_dev
        || actual.dev() != dir.metadata()?.dev()
        || actual.ino() != info.st_ino
        || mount_root(&file)?
        || if flags == DIRECTORY {
            !actual.is_dir()
        } else {
            !actual.is_file() || actual.nlink() != 1
        }
    {
        return Err(CHANGED);
    }
    Ok((file, actual))
}

pub(super) fn publish(path: &Path, dir: &File, name: &OsStr, exists: Error) -> Result<()> {
    fs::renameat_with(fs::CWD, path, dir, name, RenameFlags::NOREPLACE).map_err(|err| match err {
        Errno::EXIST | Errno::NOTEMPTY => exists,
        Errno::INVAL | Errno::NOSYS | Errno::OPNOTSUPP | Errno::XDEV => Error::UNSUPPORTED,
        other => other.into(),
    })
}

pub(super) fn compress(
    root: &Path,
    mut paths: Vec<PathBuf>,
    destination: &Path,
    max_bytes: u64,
) -> Result<Stats> {
    if !(1..=500).contains(&paths.len()) || !(1..=MAX_BYTES).contains(&max_bytes) {
        return Err(Error::REQUEST);
    }
    validate(destination)?;
    for path in &paths {
        validate(path)?;
    }
    paths.sort();
    if paths.windows(2).any(|pair| pair[1].starts_with(&pair[0])) {
        return Err(Error::new(
            "bad_request",
            "Select each file or folder only once, without overlapping folders.",
        ));
    }
    let live = server(root)?;
    let (parent, name) = split(destination)?;
    let target = folder(&live, parent)?;
    match fs::statat(&target, name, AtFlags::SYMLINK_NOFOLLOW) {
        Ok(_) => return Err(ARCHIVE_EXISTS),
        Err(Errno::NOENT) => {}
        Err(err) => return Err(err.into()),
    }
    // The output may be inside a selected folder. Keep it entirely outside
    // the input tree until the final no-replace rename.
    let outside = root.parent().ok_or(Error::REQUEST)?;
    let (file, temp) = backup::Temporary::create(outside, target.try_clone()?)?;
    let mut writer = backup::Writer::new(file, Ignore::new(vec![])?, max_bytes, outside, true);
    for path in paths {
        caller_connected()?;
        let (file, info) = if path.as_os_str().is_empty() {
            (live.try_clone()?, live.metadata()?)
        } else {
            source(&live, &path)?
        };
        if info.is_dir() {
            let header = if path.as_os_str().is_empty() {
                Path::new(".")
            } else {
                &path
            };
            writer.directory(header, &info)?;
            walk::visit_from(&file, &path, walk::Task::Backup(&mut writer))?;
        } else {
            writer.file(&path, &info, file)?;
        }
    }
    let (file, mut stats) = writer.finish()?;
    if folder(&live, parent)?.metadata()?.ino() != target.metadata()?.ino() {
        return Err(CHANGED);
    }
    match temp {
        #[cfg(target_os = "linux")]
        backup::Temporary::Anonymous(_) => temp.publish(file, destination)?,
        // The named fallback is outside the game tree. Publish relative to the
        // pinned target directory, never by following its absolute pathname.
        backup::Temporary::Named(temp) => {
            file.sync_all()?;
            caller_connected()?;
            publish(&temp, &target, name, ARCHIVE_EXISTS)?;
        }
    }
    if target.sync_all().is_err() {
        stats.warning = Some(
            "Archive created, but the volume could not confirm the directory change was saved. Check disk health.",
        );
    }
    Ok(stats)
}

struct Move {
    from: PathBuf,
    to: PathBuf,
    inode: u64,
    parent_inode: u64,
    mode_after_move: Option<u32>,
}

impl Move {
    fn parent<'a>(&'a self, root: &File) -> Result<(File, &'a OsStr)> {
        let (parent, name) = split(&self.to)?;
        let dir = folder(root, parent)?;
        if dir.metadata()?.ino() != self.parent_inode {
            return Err(CHANGED);
        }
        Ok((dir, name))
    }

    fn undo(&self, root: &File) -> Result<()> {
        let (dir, name) = self.parent(root)?;
        let actual = fs::statat(&dir, name, AtFlags::SYMLINK_NOFOLLOW)?;
        if actual.st_ino != self.inode || actual.st_dev != fs::fstat(&dir)?.st_dev {
            return Err(CHANGED);
        }
        fs::renameat_with(&dir, name, fs::CWD, &self.from, RenameFlags::NOREPLACE)?;
        dir.sync_all()?;
        Ok(())
    }
}

// Plan only the highest missing entries. Never scan, copy or change existing
// unrelated files. Shared directories remain in place, including the root.
fn plan(root: &File, destination: &Path, stage: &mut Stage) -> Result<Vec<Move>> {
    if !destination.as_os_str().is_empty() {
        let (parent, name) = split(destination)?;
        let dir = folder(root, parent)?;
        match fs::statat(&dir, name, AtFlags::SYMLINK_NOFOLLOW) {
            Err(Errno::NOENT) => {
                return Ok(vec![Move {
                    from: stage.path().to_owned(),
                    to: destination.to_owned(),
                    inode: stage.path().metadata()?.ino(),
                    parent_inode: dir.metadata()?.ino(),
                    mode_after_move: None,
                }]);
            }
            Ok(stat) if FileType::from_raw_mode(stat.st_mode) == FileType::Directory => {}
            Ok(_) => return Err(EXISTS),
            Err(err) => return Err(err.into()),
        }
    }

    let mut moves = Vec::new();
    let mut pending = vec![PathBuf::new()];
    while let Some(relative) = pending.pop() {
        caller_connected()?;
        let target = if relative.as_os_str().is_empty() {
            destination.to_owned()
        } else {
            destination.join(&relative)
        };
        let dir = folder(root, &target)?;
        let parent_inode = dir.metadata()?.ino();
        stage.merge_folder(&relative)?;
        for (index, item) in std::fs::read_dir(stage.path().join(&relative))?.enumerate() {
            if index % 4096 == 0 {
                caller_connected()?;
            }
            let item = item?;
            let name = item.file_name();
            match fs::statat(&dir, &name, AtFlags::SYMLINK_NOFOLLOW) {
                Err(Errno::NOENT) => {
                    let from = item.path();
                    let to = target.join(&name);
                    stage.metadata(
                        (size_of::<Move>() + from.as_os_str().len() + to.as_os_str().len()) as u64,
                    )?;
                    moves.push(Move {
                        from,
                        to,
                        inode: item.metadata()?.ino(),
                        parent_inode,
                        mode_after_move: stage.mode_after_move(&relative.join(&name)),
                    });
                }
                Ok(stat)
                    if FileType::from_raw_mode(stat.st_mode) == FileType::Directory
                        && item.file_type()?.is_dir() =>
                {
                    pending.push(relative.join(name))
                }
                Ok(_) => return Err(EXISTS),
                Err(err) => return Err(err.into()),
            }
        }
    }
    Ok(moves)
}

fn apply(root: &File, moves: &[Move], retain: &mut bool) -> Result<()> {
    let mut applied = 0;
    let result = (|| {
        for group in moves.chunk_by(|a, b| a.parent_inode == b.parent_inode) {
            // Siblings share a verified parent descriptor and a single fsync.
            let (dir, _) = group[0].parent(root)?;
            for item in group {
                if applied % 256 == 0 {
                    caller_connected()?;
                }
                let pinned = item
                    .mode_after_move
                    .map(|mode| File::open(&item.from).map(|handle| (handle, mode)))
                    .transpose()?;
                publish(&item.from, &dir, split(&item.to)?.1, EXISTS)?;
                applied += 1;
                if let Some((handle, mode)) = pinned {
                    fs::fchmod(&handle, Mode::from_raw_mode(mode as _))?;
                    handle.sync_all()?;
                }
            }
            dir.sync_all()?;
        }
        Ok(())
    })();
    if result.is_err() && applied > 0 {
        // Never delete a published subtree. It may already contain new game
        // writes. Move back only matching inodes and retain the entire stage.
        *retain = true;
        for item in moves[..applied].iter().rev() {
            let _ = item.undo(root);
        }
        return Err(RETAINED);
    }
    result
}

pub(super) fn extract(
    root: &Path,
    archive: &Path,
    destination: &Path,
    max_bytes: u64,
) -> Result<Stats> {
    if !(1..=MAX_BYTES).contains(&max_bytes) {
        return Err(Error::REQUEST);
    }
    validate(destination)?;
    let live = server(root)?;
    let (file, info) = source(&live, archive)?;
    if !info.is_file() {
        return Err(Error::REQUEST);
    }
    let before = fs::fstat(&file)?;
    let mut stage = Stage::new(root.parent().ok_or(Error::REQUEST)?, max_bytes)?;
    // Bedrock exports are ZIP archives. Use the same bounded, staged
    // extraction as .zip. Never recursively unpack or activate add-ons.
    if archive.extension().is_some_and(|ext| {
        ["zip", "mcworld", "mcpack", "mcaddon", "mctemplate"]
            .into_iter()
            .any(|format| ext.eq_ignore_ascii_case(format))
    }) {
        super::zip::extract(file.try_clone()?, destination, &mut stage)?;
    } else {
        archive::extract(
            file.try_clone()?,
            archive::Source::Browser(destination),
            &mut stage,
        )?;
    }
    let moves = plan(&live, destination, &mut stage)?;
    stage.publish(|retain| {
        // Hold the original inode open through staging. Refuse both in-place
        // edits and a different file appearing under the same name.
        let (current, _) = source(&live, archive).map_err(|_| CHANGED)?;
        if !super::stream::unchanged(&before, &fs::fstat(&current)?) {
            return Err(CHANGED);
        }
        apply(&live, &moves, retain)
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn late_competing_file_preserves_both_the_winner_and_the_rolled_back_stage() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("server");
        fs::create_dir(&root).unwrap();
        let live = server(&root).ok().unwrap();
        let mut stage = Stage::new(tmp.path(), 256).ok().unwrap();
        let path = stage.path().to_owned();
        for name in ["a", "b"] {
            stage
                .file(Path::new(name), 1, 0o600, None, &b"x"[..])
                .ok()
                .unwrap();
        }
        let moves = plan(&live, Path::new(""), &mut stage).ok().unwrap();
        fs::write(root.join(&moves[1].to), "winner").unwrap();
        let error = stage
            .publish(|retain| apply(&live, &moves, retain))
            .err()
            .unwrap();
        assert_eq!(error.message, RETAINED.message);
        assert!(path.exists());
        assert!(!root.join(&moves[0].to).exists());
        assert_eq!(fs::read(root.join(&moves[1].to)).unwrap(), b"winner");
        for name in ["a", "b"] {
            assert_eq!(fs::read(path.join(name)).unwrap(), b"x");
        }
    }
}
