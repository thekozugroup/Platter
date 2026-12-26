//! Publish a verified snapshot in one rename. Never create a placeholder
//! world. The next launch must still see a missing game if recovery fails.
use super::{
    CHANGED, DIRECTORY, Stage, UNSAFE, archive, caller_connected, open_absolute, open_if_present,
    verify, walk,
};
use crate::{Error, Result, Stats};
use rustix::fs::{self, AtFlags, RenameFlags};
use rustix::io::Errno;
use std::fs::File;
use std::os::unix::fs::MetadataExt;
use std::path::Path;

pub(super) fn restore(
    root: &Path,
    archive: &Path,
    checksum: &str,
    truncate: bool,
    max_bytes: u64,
) -> Result<Stats> {
    verify::validate(root, archive, checksum, max_bytes)?;
    let parent = root.parent().ok_or(Error::REQUEST)?;
    let name = root.file_name().ok_or(Error::REQUEST)?;
    if root.as_os_str() != parent.join(name).as_os_str() {
        return Err(Error::REQUEST);
    }
    // The servers parent is deployment-owned. Do not recreate a missing mount.
    let servers = open_if_present(parent, DIRECTORY)?.ok_or_else(|| {
        Error::new(
            "conflict",
            "The servers directory is missing. Check the data mount before restoring.",
        )
    })?;
    let live = open_if_present(root, DIRECTORY)?;
    if let Some(dir) = &live
        && (dir.metadata()?.dev() != servers.metadata()?.dev() || super::browser::mount_root(dir)?)
    {
        return Err(UNSAFE);
    }

    let file = verify::open(archive)?;
    let mut stage = Stage::new(parent, max_bytes)?;
    archive::extract(file, archive::Source::Backup(checksum), &mut stage)?;
    if let Some(dir) = &live {
        // Validate even a tree being discarded before recursive cleanup.
        walk::visit(
            dir,
            if truncate {
                walk::Task::Validate
            } else {
                walk::Task::Merge(&mut stage)
            },
        )?;
    }
    stage.commit(live.as_ref(), |staged| {
        publish(&servers, live.as_ref(), root, staged)
    })
}

fn publish(servers: &File, live: Option<&File>, root: &Path, staged: &Path) -> Result<()> {
    // Disconnects before publication leave either the previous world or no world.
    caller_connected()?;
    let parent = root.parent().ok_or(Error::REQUEST)?;
    let current = open_absolute(parent, DIRECTORY).map_err(|_| CHANGED)?;
    let before = servers.metadata()?;
    let after = current.metadata()?;
    if before.dev() != after.dev() || before.ino() != after.ino() || staged.parent() != Some(parent)
    {
        return Err(CHANGED);
    }

    let name = root.file_name().ok_or(Error::REQUEST)?;
    let flags = match live {
        Some(dir) => {
            let original = fs::fstat(dir)?;
            let current =
                fs::statat(servers, name, AtFlags::SYMLINK_NOFOLLOW).map_err(|_| CHANGED)?;
            if original.st_dev != current.st_dev || original.st_ino != current.st_ino {
                return Err(CHANGED);
            }
            RenameFlags::EXCHANGE
        }
        None => RenameFlags::NOREPLACE,
    };

    let from = staged.file_name().ok_or(Error::REQUEST)?;
    fs::renameat_with(servers, from, servers, name, flags).map_err(|err| match err {
        Errno::EXIST | Errno::NOTEMPTY | Errno::NOENT => CHANGED,
        Errno::INVAL | Errno::NOSYS | Errno::OPNOTSUPP | Errno::XDEV => Error::UNSUPPORTED,
        _ => err.into(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs as disk;

    #[test]
    fn a_world_that_appears_during_recovery_is_preserved_even_if_empty() {
        let parent = tempfile::tempdir().unwrap();
        let servers = File::open(parent.path()).unwrap();
        let root = parent.path().join("server");
        let staged = parent.path().join("staged");
        disk::create_dir(&staged).unwrap();
        disk::write(staged.join("save"), b"recovered").unwrap();
        disk::create_dir(&root).unwrap();
        assert_eq!(
            publish(&servers, None, &root, &staged).unwrap_err().code,
            "conflict"
        );
        assert!(disk::read_dir(&root).unwrap().next().is_none());
        assert_eq!(disk::read(staged.join("save")).unwrap(), b"recovered");
    }

    #[test]
    fn a_replaced_parent_cannot_receive_a_recovered_world() {
        let tmp = tempfile::tempdir().unwrap();
        let parent = tmp.path().join("servers");
        disk::create_dir(&parent).unwrap();
        let servers = File::open(&parent).unwrap();
        let root = parent.join("game");
        let staged = parent.join("staged");
        disk::create_dir(&staged).unwrap();
        let saved = tmp.path().join("saved");
        disk::rename(&parent, &saved).unwrap();
        disk::create_dir(&parent).unwrap();
        disk::create_dir(&staged).unwrap();
        assert_eq!(
            publish(&servers, None, &root, &staged).unwrap_err().code,
            "conflict"
        );
        assert!(saved.join("staged").is_dir() && staged.is_dir());
        assert!(!root.exists() && !saved.join("game").exists());
    }
}
