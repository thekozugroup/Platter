use super::{CHANGED, DIRECTORY, DUPLICATE, LIMIT, MAX_DEPTH, MAX_PATH, REGULAR, Stage, UNSAFE};
use crate::{Result, Stats};
use rustix::fs::{self, AtFlags, Dir, FileType, Mode};
use std::ffi::OsStr;
use std::fs::File;
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::MetadataExt;
use std::path::Path;

// Bounded depth-first traversal. Do not queue a path for every child in a
// large directory. Usage counts apparent regular-file bytes like the old
// local driver. Links are ignored while measuring and refused during merge.
pub fn visit(root: &File, stage: Option<&mut Stage>) -> Result<Stats> {
    let mut stats = Stats::default();
    walk(root, Path::new(""), 0, &mut stats, stage)?;
    Ok(stats)
}

fn walk(
    dir: &File,
    relative: &Path,
    depth: usize,
    stats: &mut Stats,
    mut stage: Option<&mut Stage>,
) -> Result<()> {
    let device = dir.metadata()?.dev();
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
    for entry in Dir::read_from(dir)? {
        let entry = entry?;
        let name = entry.file_name();
        if matches!(name.to_bytes(), b"." | b"..") {
            continue;
        }
        let child = relative.join(OsStr::from_bytes(name.to_bytes()));
        if depth >= MAX_DEPTH || child.as_os_str().len() > MAX_PATH {
            return Err(LIMIT);
        }
        let info = fs::statat(dir, name, AtFlags::SYMLINK_NOFOLLOW)?;
        #[cfg(target_os = "macos")]
        let (dev, mode) = (info.st_dev as u64, u32::from(info.st_mode));
        #[cfg(target_os = "linux")]
        let (dev, mode) = (info.st_dev, info.st_mode);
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
        match kind {
            FileType::Directory => {
                let subdir = File::from(fs::openat(dir, name, DIRECTORY, Mode::empty())?);
                if let Some(stage) = stage.as_deref_mut() {
                    stage.directory(&child, mode, true)?;
                }
                walk(&subdir, &child, depth + 1, stats, stage.as_deref_mut())?;
            }
            FileType::RegularFile => {
                let Some(stage) = stage.as_deref_mut() else {
                    continue;
                };
                if info.st_nlink > 1 {
                    return Err(UNSAFE);
                }
                let target = stage.path().join(&child);
                if target.try_exists()? {
                    if !target.is_file() {
                        return Err(DUPLICATE);
                    }
                    continue;
                }
                let file = File::from(fs::openat(dir, name, REGULAR, Mode::empty())?);
                let actual = file.metadata()?;
                if !actual.is_file()
                    || actual.dev() != device
                    || actual.ino() != info.st_ino
                    || actual.len() != size
                {
                    return Err(CHANGED);
                }
                stage.file(&child, size, mode, Some(actual.modified()?), file)?;
            }
            _ if stage.is_some() => return Err(UNSAFE),
            _ => {}
        }
    }
    Ok(())
}
