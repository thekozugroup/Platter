//! Stream open file descriptors into a single tar.gz. The archive directory
//! belongs to the API. The worker never constructs a source path for tar to
//! reopen, and doesn't expose the destination until gzip and fsync succeed.
use super::ignore::Ignore;
use super::{
    CHANGED, DIRECTORY, LIMIT, MAX_BYTES, MAX_ENTRIES, MAX_METADATA, MAX_PATH, archive,
    caller_connected, compressed_limit, open_absolute, walk,
};
use crate::{Error, Result, Stats};
use flate2::Compression;
use flate2::write::GzEncoder;
use rustix::fs::{AtFlags, FileType, RenameFlags, Stat, fstat, renameat_with, statat, unlinkat};
use rustix::io::Errno;
use sha2::{Digest, Sha256};
use std::borrow::Cow;
use std::fs::{self, File, Metadata, Permissions};
use std::io::{self, BufWriter, Read, Write};
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::{MetadataExt, PermissionsExt};
use std::path::Path;
use std::time::UNIX_EPOCH;
use tar::{Builder, EntryType, Header};

pub const LINK: Error = Error::new(
    "bad_request",
    "The server contains a link or special file. Exclude that path before trying again.",
);
pub(super) const SAVE_CHANGED: Error = Error::new(
    "conflict",
    "Server files changed while archiving. Stop the game and retry the archive.",
);
const EXISTS: Error = Error::new("conflict", "The destination backup already exists.");

// On Linux, use an anonymous inode where supported. Even SIGKILL during a
// large backup leaves no partial data behind. Other filesystems use a
// private random file that is automatically removed on ordinary errors.
pub(super) enum Temporary {
    #[cfg(target_os = "linux")]
    Anonymous(File),
    Named(tempfile::TempPath),
}

impl Temporary {
    pub(super) fn create(parent: &Path, _directory: File) -> Result<(File, Self)> {
        #[cfg(target_os = "linux")]
        {
            use rustix::fs::{Mode, OFlags, openat};
            if Path::new("/proc/self/fd").is_dir()
                && let Ok(fd) = openat(
                    &_directory,
                    ".",
                    OFlags::TMPFILE | OFlags::RDWR | OFlags::CLOEXEC,
                    Mode::RUSR | Mode::WUSR,
                )
            {
                return Ok((fd.into(), Self::Anonymous(_directory)));
            }
        }
        let (file, path) = tempfile::Builder::new()
            .prefix(".platter-backup-")
            .permissions(Permissions::from_mode(0o600))
            .tempfile_in(parent)?
            .into_parts();
        Ok((file, Self::Named(path)))
    }

    pub(super) fn publish(self, file: File, archive: &Path) -> Result<()> {
        file.sync_all()?;
        caller_connected()?;
        let result: io::Result<()> = match self {
            #[cfg(target_os = "linux")]
            Self::Anonymous(directory) => {
                use rustix::fs::{AtFlags, CWD, linkat};
                use std::os::fd::AsRawFd;
                // The only followed link is our own anonymous descriptor.
                // linkat does not replace a competing destination.
                let source = format!("/proc/self/fd/{}", file.as_raw_fd());
                let name = archive.file_name().ok_or(Error::REQUEST)?;
                linkat(CWD, source, directory, name, AtFlags::SYMLINK_FOLLOW).map_err(Into::into)
            }
            Self::Named(path) => path.persist_noclobber(archive).map_err(|e| e.error),
        };
        result.map_err(|e| match e.kind() {
            io::ErrorKind::AlreadyExists => EXISTS,
            _ => e.into(),
        })
    }
}

struct Hashed {
    target: BufWriter<File>,
    digest: Sha256,
    bytes: u64,
    limit: u64,
}

impl Write for Hashed {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        if buf.len() as u64 > self.limit - self.bytes {
            return Err(Errno::NOSPC.into());
        }
        let n = self.target.write(buf)?;
        self.digest.update(&buf[..n]);
        self.bytes += n as u64;
        Ok(n)
    }

    fn flush(&mut self) -> io::Result<()> {
        self.target.flush()
    }
}

// Check for cancellation on long reads even when the input compresses to
// very few output bytes. Short reads are detected separately after append.
struct Source {
    reader: io::Take<File>,
    since_poll: usize,
}

impl Read for Source {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        if self.since_poll >= 16 * 1024 * 1024 {
            caller_connected().map_err(|_| io::ErrorKind::BrokenPipe)?;
            self.since_poll = 0;
        }
        let n = self.reader.read(buf)?;
        self.since_poll += n;
        Ok(n)
    }
}

pub struct Writer {
    pub ignore: Ignore,
    tar: Builder<GzEncoder<Hashed>>,
    stats: Stats,
    max_bytes: u64,
    browser: bool,
    max_path: usize,
    headers: u64,
    metadata: u64,
}

// GNU tar's short fallback name is a UTF-8 prefix of the first 100 bytes.
// If the name starts with a non-UTF-8 byte, give that fallback a nonempty
// prefix while preserving all raw filename bytes in the long-name record.
fn archive_path(path: &Path) -> Cow<'_, Path> {
    let bytes = path.as_os_str().as_bytes();
    if bytes.len() > 100 && std::str::from_utf8(&bytes[..100]).is_err_and(|e| e.valid_up_to() == 0)
    {
        Cow::Owned(Path::new(".").join(path))
    } else {
        Cow::Borrowed(path)
    }
}

impl Writer {
    pub(super) fn new(
        file: File,
        ignore: Ignore,
        max_bytes: u64,
        parent: &Path,
        browser: bool,
    ) -> Self {
        let stream = Hashed {
            target: BufWriter::with_capacity(64 * 1024, file),
            digest: Sha256::new(),
            bytes: 0,
            limit: compressed_limit(max_bytes),
        };
        Self {
            ignore,
            tar: Builder::new(GzEncoder::new(stream, Compression::fast())),
            stats: Stats::default(),
            max_bytes,
            browser,
            max_path: super::stage::max_relative_path(parent),
            headers: 0,
            metadata: 0,
        }
    }

    fn header(&mut self, path: &Path, info: &Metadata) -> Result<Header> {
        let bytes = path.as_os_str().as_bytes();
        let size = if info.is_file() { info.len() } else { 0 };
        if bytes != b"." {
            let relative = archive::relative(bytes)?;
            if self.browser {
                super::browser::validate(&relative)?;
            }
            self.stats.account(size, self.max_bytes)?;
        }

        // Match the reader's raw header, extension and directory limits.
        // GNU headers use an extra null-terminated record for long names.
        self.headers += 1;
        if bytes.len() > 100 {
            self.headers += 1;
            self.metadata += bytes.len() as u64 + 1;
        }
        if info.is_dir() {
            self.metadata += bytes.len() as u64 + 64;
        }
        if self.headers > MAX_ENTRIES || self.metadata > MAX_METADATA || bytes.len() > self.max_path
        {
            return Err(LIMIT);
        }
        let mut header = Header::new_gnu();
        header.set_entry_type(if info.is_dir() {
            EntryType::Directory
        } else {
            EntryType::Regular
        });
        header.set_size(size);
        header.set_mode(info.mode() & 0o777);
        header.set_mtime(
            info.modified()?
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default()
                .as_secs(),
        );
        Ok(header)
    }

    pub fn directory(&mut self, path: &Path, info: &Metadata) -> Result<()> {
        let path = archive_path(path);
        let mut header = self.header(&path, info)?;
        self.tar.append_data(&mut header, path, io::empty())?;
        Ok(())
    }

    pub fn file(&mut self, path: &Path, info: &Metadata, file: File) -> Result<()> {
        let path = archive_path(path);
        let mut header = self.header(&path, info)?;
        let mut source = Source {
            reader: file.take(info.len()),
            since_poll: 0,
        };
        self.tar.append_data(&mut header, path, &mut source)?;
        if source.reader.limit() != 0 || !walk::unchanged(source.reader.get_ref(), info)? {
            return Err(SAVE_CHANGED);
        }
        Ok(())
    }

    pub(super) fn finish(self) -> Result<(File, Stats)> {
        let mut stream = self.tar.into_inner()?.finish()?;
        stream.flush()?;
        let file = stream.target.into_inner().map_err(|e| e.into_error())?;
        Ok((
            file,
            Stats {
                bytes: stream.bytes,
                entries: self.stats.entries,
                warning: None,
                receipt: None,
                checksum: Some(format!("{:x}", stream.digest.finalize())),
            },
        ))
    }
}

fn archive_name(id: &str) -> Result<String> {
    if !super::storage_id(id, "bak_") {
        return Err(Error::REQUEST);
    }
    Ok(format!("{id}.tar.gz"))
}

fn inspect(directory: &File, name: &str) -> Result<Option<Stat>> {
    let info = match statat(directory, name, AtFlags::SYMLINK_NOFOLLOW) {
        Ok(info) => info,
        Err(Errno::NOENT) => return Ok(None),
        Err(error) => return Err(error.into()),
    };
    if FileType::from_raw_mode(info.st_mode) != FileType::RegularFile
        || info.st_nlink != 1
        || info.st_dev != fstat(directory)?.st_dev
    {
        return Err(super::UNSAFE);
    }
    Ok(Some(info))
}

// Generated from the still-open writer after staging. This is an identity
// check across the game status check, not a substitute for the content hash.
fn receipt(info: &Stat) -> String {
    format!(
        "{}:{}:{}:{}:{}:{}:{}",
        info.st_dev,
        info.st_ino,
        info.st_size,
        info.st_ctime,
        info.st_ctime_nsec,
        info.st_mtime,
        info.st_mtime_nsec
    )
}

pub(super) fn finish(root: &Path, id: &str, expected: &str, publish: bool) -> Result<Stats> {
    let name = archive_name(id)?;
    let staged = format!("{name}.part");
    let directory = open_absolute(root, DIRECTORY)?;
    let check = || -> Result<()> {
        let info = inspect(&directory, &staged)?.ok_or(CHANGED)?;
        if receipt(&info) != expected {
            return Err(CHANGED);
        }
        Ok(())
    };
    check()?;
    caller_connected()?;
    if !publish {
        unlinkat(&directory, staged.as_str(), AtFlags::empty())?;
        directory.sync_all()?;
        return Ok(Stats::default());
    }

    match renameat_with(
        &directory,
        staged.as_str(),
        &directory,
        name.as_str(),
        RenameFlags::NOREPLACE,
    ) {
        Ok(()) => Ok(Stats {
            warning: directory
                .sync_all()
                .err()
                .map(|_| "Could not confirm that the archive directory was saved."),
            ..Stats::default()
        }),
        Err(error) => {
            // Never clean up a different writer's file after a failed rename.
            check()?;
            unlinkat(&directory, staged.as_str(), AtFlags::empty())?;
            directory.sync_all()?;
            Err(if error == Errno::EXIST {
                EXISTS
            } else {
                error.into()
            })
        }
    }
}

/// Rotation and manual deletion share this operation. Anchor both the
/// inspection and unlink in the same private backup directory, even if a
/// parent is concurrently renamed. A missing archive can be retried safely.
pub(super) fn remove(root: &Path, id: &str) -> Result<Stats> {
    let name = archive_name(id)?;
    let Some(directory) = super::open_if_present(root, DIRECTORY)? else {
        return Ok(Stats::default());
    };
    if inspect(&directory, &name)?.is_none() {
        return Ok(Stats::default());
    }
    caller_connected()?;
    match unlinkat(&directory, name.as_str(), AtFlags::empty()) {
        Ok(()) => directory.sync_all()?,
        Err(Errno::NOENT) => {}
        Err(error) => return Err(error.into()),
    }
    Ok(Stats::default())
}

pub fn create(root: &Path, archive: &Path, patterns: Vec<String>, max_bytes: u64) -> Result<Stats> {
    if !(1..=MAX_BYTES).contains(&max_bytes)
        || !archive.is_absolute()
        || archive.extension().is_none_or(|ext| ext != "part")
        || archive.as_os_str().len() > MAX_PATH
        || archive.starts_with(root)
    {
        return Err(Error::REQUEST);
    }
    let ignore = Ignore::new(patterns)?;
    let live = open_absolute(root, DIRECTORY)?;
    let original = live.metadata()?;
    let parent = archive.parent().ok_or(Error::REQUEST)?;
    let destination = super::private_directory(parent)?;
    if fs::canonicalize(parent)?.starts_with(fs::canonicalize(root)?) {
        return Err(Error::REQUEST);
    }
    match fs::symlink_metadata(archive) {
        Ok(_) => return Err(EXISTS),
        Err(e) if e.kind() == io::ErrorKind::NotFound => {}
        Err(e) => return Err(e.into()),
    }
    caller_connected()?;
    let (file, temp) = Temporary::create(parent, destination)?;
    let mut writer = Writer::new(
        file,
        ignore,
        max_bytes,
        root.parent().ok_or(Error::REQUEST)?,
        false,
    );
    // Emit a valid root member even if the world is empty or all ignored.
    writer.directory(Path::new("."), &original)?;
    walk::visit(&live, walk::Task::Backup(&mut writer))?;
    let current = fs::symlink_metadata(root)?;
    if current.ino() != original.ino() || current.dev() != original.dev() {
        return Err(SAVE_CHANGED);
    }
    let (file, mut stats) = writer.finish()?;
    let staged = file.try_clone()?;
    temp.publish(file, archive)?;
    stats.receipt = Some(receipt(&fstat(staged)?));
    Ok(stats)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    #[test]
    fn archive_rechecks_open_sources_after_the_bounded_read() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("region");
        for change in [
            "stable",
            "same length",
            "growth",
            "truncation",
            "replacement",
        ] {
            fs::write(&path, b"old").unwrap();
            let file = File::open(&path).unwrap();
            file.set_times(
                fs::FileTimes::new()
                    .set_accessed(UNIX_EPOCH)
                    .set_modified(UNIX_EPOCH + Duration::from_secs(1_500_000_000)),
            )
            .unwrap();
            let before = file.metadata().unwrap();
            // Mutate after taking the same metadata used for the tar header.
            match change {
                "stable" => {}
                "same length" => fs::write(&path, b"new").unwrap(),
                "growth" => fs::write(&path, b"more").unwrap(),
                "truncation" => fs::write(&path, b"").unwrap(),
                _ => {
                    let replacement = root.path().join("other");
                    fs::write(&replacement, b"new").unwrap();
                    fs::rename(replacement, &path).unwrap();
                }
            }
            let mut writer = Writer::new(
                tempfile::tempfile().unwrap(),
                Ignore::new(vec![]).ok().unwrap(),
                32,
                root.path(),
                false,
            );
            let written = writer.file(Path::new("region"), &before, file);
            if change == "stable" {
                assert!(written.is_ok());
            } else {
                let error = written.err().unwrap();
                assert_eq!(error.code, "conflict");
                assert!(error.message.contains("Stop the game"));
            }
        }
    }
}
