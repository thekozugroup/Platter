//! The API's private servers directory is trusted. Game-controlled files
//! below a server root and every piece of archive metadata are untrusted.
//! Never write into the live tree, even during a non-truncating restore.
mod archive;
mod stage;
mod walk;

use crate::{Error, Request, Result, Stats};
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
    "The restore exceeds the disk allocation or the storage worker's safety limits.",
);
const CORRUPT: Error = Error::new(
    "bad_request",
    "The backup is corrupt, incomplete or not a supported tar.gz archive.",
);
const UNSAFE: Error = Error::new(
    "bad_request",
    "The backup or server directory contains an unsafe path, link or special file.",
);
const CHANGED: Error = Error::new(
    "conflict",
    "The server directory changed during the restore.",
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
    fn add(&mut self, size: u64, limit: u64) -> Result<()> {
        if self.entries == MAX_ENTRIES || size > limit - self.bytes {
            return Err(LIMIT);
        }
        self.entries += 1;
        self.bytes += size;
        Ok(())
    }
}

// Open each component independently. O_NOFOLLOW on the last path component
// alone would still allow a link anywhere in the parent chain.
fn open_absolute(path: &Path, flags: OFlags) -> Result<File> {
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
        fd = fs::openat(&fd, name, mode, Mode::empty())?;
    }
    Ok(fd.into())
}

pub fn run(request: Request) -> Result<Stats> {
    match request {
        Request::Usage { root } => walk::visit(&open_absolute(&root, DIRECTORY)?, None),
        Request::Restore {
            root,
            archive,
            checksum,
            truncate,
            max_bytes,
        } => {
            if !(1..=MAX_BYTES).contains(&max_bytes)
                || checksum.len() != 64
                || !checksum.bytes().all(|b| b.is_ascii_hexdigit())
                || archive.starts_with(&root)
            {
                return Err(Error::REQUEST);
            }
            let live = open_absolute(&root, DIRECTORY)?;
            let original = live.metadata()?;
            let parent = root.parent().ok_or(Error::REQUEST)?;
            let file = open_absolute(&archive, REGULAR)?;
            let mut stage = Stage::new(parent, max_bytes)?;
            archive::extract(file, &checksum, &mut stage)?;
            // Validate even a tree being discarded before recursive cleanup.
            walk::visit(&live, (!truncate).then_some(&mut stage))?;
            stage.finish(original.mode())?;

            // If the API died during a long restore, discard staging before
            // publishing. The caller still must wait for exit on cancellation.
            let stdout = io::stdout();
            let mut fds = [PollFd::new(&stdout, PollFlags::OUT)];
            poll(&mut fds, Some(&Timespec::default()))?;
            if fds[0]
                .revents()
                .intersects(PollFlags::ERR | PollFlags::HUP | PollFlags::NVAL)
            {
                return Err(Error::new(
                    "service_unavailable",
                    "The restore caller disconnected.",
                ));
            }

            // The only live mutation. Both paths are siblings. Failing closed on
            // unsupported filesystems avoids a crash window between two renames.
            let current = std::fs::symlink_metadata(&root)?;
            if current.ino() != original.ino() || current.dev() != original.dev() {
                return Err(CHANGED);
            }
            fs::renameat_with(fs::CWD, stage.path(), fs::CWD, &root, RenameFlags::EXCHANGE)
                .map_err(|err| match err {
                    Errno::INVAL | Errno::NOSYS | Errno::OPNOTSUPP | Errno::XDEV => {
                        Error::UNSUPPORTED
                    }
                    _ => err.into(),
                })?;
            // TempDir now points to the displaced world. Cleanup is best effort
            // after commit: a cleanup failure must not report a failed restore.
            Ok(stage.stats)
        }
    }
}
