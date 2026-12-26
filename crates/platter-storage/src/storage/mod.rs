//! The API's private servers directory is trusted. Game-controlled files
//! below a server root and every piece of archive metadata are untrusted.
//! Never unpack directly into the live tree.
mod archive;
mod backup;
mod browser;
pub(crate) mod edit;
pub(crate) mod factorio;
mod ignore;
mod installer;
pub(crate) mod inventory;
pub(crate) mod jar;
pub(crate) mod list;
mod observation;
pub(crate) mod packconfig;
pub(crate) mod packjars;
pub(crate) mod roster;
mod stage;
pub(crate) mod stream;
mod sync;
mod teardown;
mod verify;
mod walk;
mod zip;

use crate::{Error, Output, Request, Result, Stats};
use rustix::event::{PollFd, PollFlags, Timespec, poll};
use rustix::fs::{self, Mode, OFlags, RenameFlags};
use rustix::io::Errno;
use stage::Stage;
use std::fs::File;
use std::io;
use std::os::unix::fs::MetadataExt;
use std::path::{Component, Path};

const MAX_DEPTH: usize = 128;
const MAX_PATH: usize = 4096;
const MAX_ENTRIES: u64 = 1_000_000;
const MAX_METADATA: u64 = 128 * 1024 * 1024;
const MAX_BYTES: u64 = 10 * 1024 * 1024 * 1024 * 1024;
const DIRECTORY: OFlags = OFlags::RDONLY
    .union(OFlags::DIRECTORY)
    .union(OFlags::NOFOLLOW)
    .union(OFlags::CLOEXEC);
const REGULAR: OFlags = OFlags::RDONLY
    .union(OFlags::NONBLOCK)
    .union(OFlags::NOFOLLOW)
    .union(OFlags::CLOEXEC);

const LIMIT: Error = Error::new(
    "insufficient_resources",
    "The operation exceeds the disk allocation or the storage worker's safety limits.",
);
const CORRUPT: Error = Error::new(
    "bad_request",
    "The archive is corrupt, incomplete or in an unsupported format.",
);
const UNSAFE: Error = Error::new(
    "bad_request",
    "The archive or server directory contains an unsafe path, link or special file.",
);
const CHANGED: Error = Error::new(
    "conflict",
    "The server directory changed during the storage operation.",
);
const DUPLICATE: Error = Error::new("conflict", "Two entries conflict at the same restore path.");

impl From<io::Error> for Error {
    fn from(error: io::Error) -> Self {
        match Errno::from_io_error(&error) {
            Some(Errno::NOSPC | Errno::DQUOT) => LIMIT,
            Some(Errno::LOOP) => UNSAFE,
            Some(Errno::EXIST | Errno::NOTDIR | Errno::ISDIR) => DUPLICATE,
            _ => Self::new(
                "internal_error",
                "Could not access storage. Check free space and file permissions.",
            ),
        }
    }
}

impl From<Errno> for Error {
    fn from(error: Errno) -> Self {
        io::Error::from(error).into()
    }
}

impl Stats {
    // Keep very small allocations from admitting a million empty files.
    fn account(&mut self, size: u64, max_bytes: u64) -> Result<()> {
        if self.entries >= 4096 + max_bytes / 4096 {
            return Err(LIMIT);
        }
        self.add(size, max_bytes)
    }

    fn add(&mut self, size: u64, limit: u64) -> Result<()> {
        if self.entries == MAX_ENTRIES || size > limit - self.bytes {
            return Err(LIMIT);
        }
        self.entries += 1;
        self.bytes += size;
        Ok(())
    }
}

// Trusted directory names and archive names share the same legacy ID grammar.
fn storage_id(id: &str, prefix: &str) -> bool {
    id.len() <= 64
        && id.strip_prefix(prefix).is_some_and(|suffix| {
            !suffix.is_empty()
                && suffix
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'-'))
        })
}

// Open each component independently. O_NOFOLLOW on the last path component
// alone would still allow a link anywhere in the parent chain.
fn open_absolute(path: &Path, flags: OFlags) -> Result<File> {
    open_if_present(path, flags)?.ok_or_else(|| Errno::NOENT.into())
}

fn open_if_present(path: &Path, flags: OFlags) -> Result<Option<File>> {
    walk_absolute(path, flags, false)
}

fn private_directory(path: &Path) -> Result<File> {
    walk_absolute(path, DIRECTORY, true)?.ok_or(Error::REQUEST)
}

fn walk_absolute(path: &Path, flags: OFlags, create_dirs: bool) -> Result<Option<File>> {
    if !path.is_absolute() || path.file_name().is_none() || path.as_os_str().len() > MAX_PATH {
        return Err(Error::REQUEST);
    }
    // macOS exposes /tmp and /var as standard aliases for the private
    // hierarchy. Re-root only those names. Other symlinks remain forbidden.
    #[cfg(target_os = "macos")]
    let resolved = if path.starts_with("/tmp") || path.starts_with("/var") {
        Path::new("/private").join(path.strip_prefix("/").map_err(|_| Error::REQUEST)?)
    } else {
        path.to_owned()
    };
    #[cfg(target_os = "macos")]
    let path = resolved.as_path();

    // Reject a parent component before creating even the first directory.
    if create_dirs && path.components().any(|c| matches!(c, Component::ParentDir)) {
        return Err(Error::REQUEST);
    }
    let mut fd = fs::open("/", DIRECTORY, Mode::empty())?;
    let mut components = path.components().skip(1).peekable();
    while let Some(component) = components.next() {
        let Component::Normal(name) = component else {
            return Err(Error::REQUEST);
        };
        let mode = if components.peek().is_none() {
            flags
        } else {
            DIRECTORY
        };
        fd = match fs::openat(&fd, name, mode, Mode::empty()) {
            Err(Errno::NOENT) if create_dirs => {
                match fs::mkdirat(&fd, name, Mode::RWXU) {
                    Ok(()) => fs::fsync(&fd)?,
                    Err(Errno::EXIST) => {}
                    Err(error) => return Err(error.into()),
                }
                fs::openat(&fd, name, DIRECTORY, Mode::empty())?
            }
            Err(Errno::NOENT) => return Ok(None),
            result => result?,
        };
    }
    Ok(Some(fd.into()))
}

// Allow tar headers and DEFLATE overhead on incompressible worlds.
fn compressed_limit(max_bytes: u64) -> u64 {
    max_bytes + max_bytes / 100 + 256 * 1024 * 1024
}

fn caller_connected() -> Result<()> {
    let stdout = io::stdout();
    let mut fds = [PollFd::new(&stdout, PollFlags::OUT)];
    poll(&mut fds, Some(&Timespec::default()))?;
    if fds[0]
        .revents()
        .intersects(PollFlags::ERR | PollFlags::HUP | PollFlags::NVAL)
    {
        return Err(Error::new(
            "service_unavailable",
            "The storage caller disconnected.",
        ));
    }
    Ok(())
}

// An installed game's root must already exist. An empty directory is valid,
// including after a restore. Track only its identity, not timestamps or the
// number of entries, which can change while a running game is saving files.
fn launch_root(root: &Path, initialize: bool) -> Result<String> {
    use std::ffi::CString;
    use std::os::fd::AsFd;
    let parent = root.parent().ok_or(Error::REQUEST)?;
    let name = root
        .file_name()
        .and_then(|s| s.to_str())
        .ok_or(Error::REQUEST)?;
    if parent.file_name().is_none_or(|s| s != "servers")
        || !(storage_id(name, "srv_") || name == ".platter-mount-probe")
        || root.as_os_str() != parent.join(name).as_os_str()
    {
        return Err(Error::REQUEST);
    }
    // The data directory itself belongs to deployment. Never manufacture
    // it here if its backing filesystem has disappeared.
    let ensure = |dir: &File, name: &str| -> Result<()> {
        if initialize {
            match fs::mkdirat(dir, name, Mode::from_raw_mode(0o777)) {
                Ok(()) | Err(Errno::EXIST) => {}
                Err(err) => return Err(err.into()),
            }
        }
        Ok(())
    };
    if initialize {
        let data = browser::server(parent.parent().ok_or(Error::REQUEST)?)?;
        ensure(&data, "servers")?;
    }
    // A servers mount is supported. A separate filesystem below it is not.
    let servers = browser::server(parent)?;
    ensure(&servers, name)?;
    let child = CString::new(name).map_err(|_| Error::REQUEST)?;
    let dir = teardown::checked_open(servers.as_fd(), &child, DIRECTORY)?;
    let a = fs::fstat(servers)?;
    let b = fs::fstat(dir)?;
    if a.st_dev != b.st_dev {
        return Err(UNSAFE);
    }
    Ok(format!("{}:{}:{}", a.st_dev, a.st_ino, b.st_ino))
}

pub fn run(request: Request) -> Result<Output> {
    match request {
        Request::LaunchRoot { root, initialize } => {
            return launch_root(&root, initialize).map(|identity| Output::LaunchRoot { identity });
        }
        Request::Inventory(options) => return inventory::read(options).map(Output::Inventory),
        Request::List(options) => return list::read(options).map(Output::List),
        Request::FactorioSave(options) => return factorio::plan(options).map(Output::FactorioSave),
        Request::Roster {
            root,
            scope,
            projection,
        } => return roster::read(&root, scope, projection).map(Output::Roster),
        Request::CheckPackConfig { root, plan } => {
            return packconfig::read(&root, plan).map(Output::PackConfig);
        }
        Request::Checkpackjars {
            root,
            entries,
            version_id,
        } => {
            return packjars::read(&root, &entries, version_id.as_deref()).map(Output::PackJars);
        }
        Request::Verifyjar { root, entries } => {
            return jar::verify(&root, &entries).map(Output::Verification);
        }
        Request::Copyjar(options) => return jar::copy(options).map(Output::Copied),
        Request::Removejar {
            root,
            path,
            expected,
        } => return jar::remove(&root, &path, expected).map(Output::Removed),
        Request::Mkdir { root, path } => return edit::mkdir(&root, &path).map(Output::Edited),
        Request::Rename { root, from, to } => {
            return edit::rename(&root, &from, &to).map(Output::Edited);
        }
        Request::Copy {
            root,
            from,
            to,
            max_bytes,
        } => return edit::copy(&root, &from, &to, max_bytes).map(Output::Edited),
        Request::Delete { root, paths } => return edit::delete(&root, paths).map(Output::Deleted),
        Request::Write(_) => return Err(Error::REQUEST), // Missing frame separator.
        Request::Editor {
            root,
            path,
            max_bytes,
        } => return stream::editor(&root, &path, max_bytes).map(Output::Editor),
        Request::Read {
            root,
            path,
            max_bytes,
        } => return stream::read(&root, &path, max_bytes).map(Output::Read),
        Request::Compress {
            root,
            paths,
            destination,
            max_bytes,
        } => browser::compress(&root, paths, &destination, max_bytes),
        Request::Extract {
            root,
            archive,
            destination,
            max_bytes,
        } => browser::extract(&root, &archive, &destination, max_bytes),
        Request::Usage { root } => {
            walk::visit(&open_absolute(&root, DIRECTORY)?, walk::Task::Usage)
        }
        Request::Recovery { root } => stage::recovery(&root),
        Request::Backup {
            root,
            archive,
            ignore,
            max_bytes,
        } => backup::create(&root, &archive, ignore, max_bytes),
        Request::Finishbackup {
            root,
            id,
            receipt,
            publish,
        } => backup::finish(&root, &id, &receipt, publish),
        Request::Removeserver {
            servers_root,
            backups_root,
            server_id,
        } => teardown::remove(&servers_root, &backups_root, &server_id),
        Request::Removebackup { root, id } => backup::remove(&root, &id),
        Request::Verifybackup {
            root,
            archive,
            checksum,
            size_bytes,
            max_bytes,
        } => verify::backup(&root, &archive, &checksum, size_bytes, max_bytes),
        Request::Restore {
            root,
            archive,
            checksum,
            truncate,
            max_bytes,
        } => {
            verify::validate(&root, &archive, &checksum, max_bytes)?;
            let live = open_absolute(&root, DIRECTORY)?;
            let original = live.metadata()?;
            let parent = root.parent().ok_or(Error::REQUEST)?;
            let file = verify::open(&archive)?;
            let mut stage = Stage::new(parent, max_bytes)?;
            archive::extract(file, archive::Source::Backup(&checksum), &mut stage)?;
            // Validate even a tree being discarded before recursive cleanup.
            walk::visit(
                &live,
                if truncate {
                    walk::Task::Validate
                } else {
                    walk::Task::Merge(&mut stage)
                },
            )?;
            stage.commit(original.mode(), &live, |staged| {
                // If the API died during a long restore, discard staging before
                // publishing. The caller still must wait for exit on cancellation.
                caller_connected()?;

                // The only live mutation. Both paths are siblings. Failing closed on
                // unsupported filesystems avoids a crash window between two renames.
                let current = std::fs::symlink_metadata(&root)?;
                if current.ino() != original.ino() || current.dev() != original.dev() {
                    return Err(CHANGED);
                }
                fs::renameat_with(fs::CWD, staged, fs::CWD, &root, RenameFlags::EXCHANGE).map_err(
                    |err| match err {
                        Errno::INVAL | Errno::NOSYS | Errno::OPNOTSUPP | Errno::XDEV => {
                            Error::UNSUPPORTED
                        }
                        _ => err.into(),
                    },
                )
            })
        }
    }
    .map(Output::Stats)
}
