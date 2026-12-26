//! Stream only through verified descriptors. Upload bytes and control fields
//! never share a parser. A missing final frame cannot publish a partial file.
use super::{CHANGED, LIMIT, browser, caller_connected, jar, list, verify};
use crate::{Error, Result};
use rustix::fs::{self, AtFlags, FileType, Mode, RenameFlags, Stat};
use rustix::io::Errno;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::ffi::OsStr;
use std::fs::{File, OpenOptions, Permissions};
use std::io::{self, Read, Write};
use std::os::unix::fs::{FileExt, MetadataExt, OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant, UNIX_EPOCH};

const PREVIEW: u64 = 8 * 1024 * 1024;
const UPLOAD: u64 = 2 * 1024 * 1024 * 1024;
const MAX_FRAME: usize = 1024 * 1024;
pub(super) const MAX_PROPERTIES: u64 = 256 * 1024;
const MAX_MANIFEST: u64 = 2 * 1024 * 1024;
const STALE: Error = Error::new(
    "conflict",
    "The file changed or was removed since you opened it. Reload before saving.",
);
pub(super) const EXISTS: Error =
    Error::new("already_exists", "That file or folder already exists.");
const UNSAFE_TARGET: Error = Error::new("conflict", "Choose a regular file without links.");
const INCOMPLETE: Error = Error::new("bad_request", "The upload was interrupted or malformed.");
const TOO_LARGE: Error = Error::new(
    "payload_too_large",
    "That file is larger than the upload limit.",
);
// The winner of the exchange is uncertain. The API must not try to undo
// a second write on the assumption this one never reached the live tree.
const RETAINED: Error = Error::new(
    "service_unavailable",
    "The destination changed during the save. Check the file and the retained .platter-write-* folder before retrying.",
);

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Download {
    size_bytes: u64,
    bytes: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    sha256: Option<String>,
    #[serde(skip)]
    exact: bool,
    #[serde(skip)]
    file: File,
    #[serde(skip)]
    check: Option<BackupCheck>,
}

enum BackupCheck {
    Ready(Vec<u8>),
    Pending(String),
}

pub(super) fn read(root: &Path, path: &Path, max_bytes: Option<u64>) -> Result<Download> {
    if max_bytes.is_some_and(|limit| !(1..=PREVIEW).contains(&limit)) {
        return Err(Error::REQUEST);
    }
    let (file, info) = browser::source(&browser::server(root)?, path)?;
    if !info.is_file() {
        return Err(Error::new("bad_request", "Choose a regular file."));
    }
    let size_bytes = info.len();
    if size_bytes >= (1 << 53) {
        return Err(LIMIT);
    }
    Ok(Download {
        file,
        size_bytes,
        bytes: max_bytes.unwrap_or(size_bytes).min(size_bytes),
        exact: max_bytes.is_none(),
        sha256: None,
        check: None,
    })
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Editor {
    size_bytes: u64,
    bytes: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    sha256: Option<String>,
    #[serde(skip)]
    contents: Vec<u8>,
}

pub(super) fn editor(root: &Path, path: &Path, limit: u64) -> Result<Editor> {
    let source = read(root, path, Some(limit))?;
    let mut contents = Vec::with_capacity(source.bytes as usize);
    source.file.take(source.bytes).read_to_end(&mut contents)?;
    let bytes = contents.len();
    let sha256 = (bytes as u64 == source.size_bytes
        && !contents.contains(&0)
        && std::str::from_utf8(&contents).is_ok())
    .then(|| format!("{:x}", Sha256::digest(&contents)));
    Ok(Editor {
        size_bytes: source.size_bytes,
        bytes,
        sha256,
        contents,
    })
}

// Use serde_json's string escaping even for damaged text. Replacing invalid
// sequences incrementally avoids allocating a second 24 MiB string per reader.
impl std::fmt::Display for Editor {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        for chunk in self.contents.utf8_chunks() {
            formatter.write_str(chunk.valid())?;
            if !chunk.invalid().is_empty() {
                formatter.write_str("�")?;
            }
        }
        Ok(())
    }
}

impl Editor {
    pub(crate) fn send(self, output: &mut impl Write) -> io::Result<()> {
        use serde::Serializer;
        let mut buffer = io::BufWriter::with_capacity(64 * 1024, output);
        serde_json::Serializer::new(&mut buffer).collect_str(&self)?;
        buffer.flush()
    }
}

const TAIL: usize = 64 * 1024;
const BAD_BACKUP: Error = Error::new(
    "conflict",
    "That backup archive failed its checksum check. Verify the archive before retrying.",
);

pub(super) fn read_backup(
    root: &Path,
    path: &Path,
    checksum: String,
    size_bytes: Option<u64>,
) -> Result<Download> {
    if !verify::valid_checksum(&checksum) {
        return Err(Error::REQUEST);
    }
    let mut download = read(root, path, None)?;
    if size_bytes.is_some_and(|n| n != download.size_bytes) {
        return Err(verify::SIZE_MISMATCH);
    }
    // Small archives can fail before the HTTP handoff. Keep the verified
    // bytes rather than rewinding a descriptor that might change in place.
    let verified = checksum.to_ascii_lowercase();
    download.check = Some(if download.bytes <= TAIL as u64 {
        let mut bytes = vec![0; download.bytes as usize];
        download.file.read_exact(&mut bytes)?;
        if !format!("{:x}", Sha256::digest(&bytes)).eq_ignore_ascii_case(&checksum) {
            return Err(BAD_BACKUP);
        }
        BackupCheck::Ready(bytes)
    } else {
        preflight(&download.file, download.bytes, &checksum)?;
        BackupCheck::Pending(checksum)
    });
    // A mixed installation must not mistake the old, streaming-only
    // worker's length header for acknowledgement of a completed check.
    download.sha256 = Some(verified);
    Ok(download)
}

// A proxy can turn a late failure into a successful short download.
// Check the compressed bytes before emitting a success header. Positional
// reads leave the same descriptor ready for the transfer from offset zero.
fn preflight(file: &File, size: u64, checksum: &str) -> Result<()> {
    let before = file.metadata()?;
    if before.len() != size {
        return Err(verify::SIZE_MISMATCH);
    }
    let mut hash = Sha256::new();
    let mut block = vec![0; TAIL];
    let mut checked = 0_u64;
    let mut last = Instant::now();
    while checked < size {
        if checked.is_multiple_of(1024 * 1024) {
            caller_connected()?;
        }
        let n = (size - checked).min(TAIL as u64) as usize;
        file.read_exact_at(&mut block[..n], checked)
            .map_err(|error| {
                if error.kind() == io::ErrorKind::UnexpectedEof {
                    verify::SIZE_MISMATCH
                } else {
                    error.into()
                }
            })?;
        hash.update(&block[..n]);
        checked += n as u64;
        if checked.is_multiple_of(64 * 1024 * 1024) || last.elapsed() >= Duration::from_secs(10) {
            let mut output = io::stdout().lock();
            writeln!(output, "{{\"checking\":{checked}}}")?;
            output.flush()?;
            last = Instant::now();
        }
    }
    let after = file.metadata()?;
    if after.len() != size {
        return Err(verify::SIZE_MISMATCH);
    }
    // Renaming a backup can change ctime without affecting this file's data.
    if before.modified()? != after.modified()?
        || !format!("{:x}", hash.finalize()).eq_ignore_ascii_case(checksum)
    {
        return Err(BAD_BACKUP);
    }
    Ok(())
}

// An in-place edit can still race a successful preflight. Recheck exactly
// the bytes sent and withhold the final block on any mismatch.
fn send_checked(
    mut input: File,
    mut left: u64,
    checksum: &str,
    output: &mut impl Write,
) -> io::Result<()> {
    let mut hash = Sha256::new();
    let mut block = vec![0; TAIL];
    while left > TAIL as u64 {
        let n = (left - TAIL as u64).min(TAIL as u64) as usize;
        input.read_exact(&mut block[..n])?;
        hash.update(&block[..n]);
        output.write_all(&block[..n])?;
        left -= n as u64;
    }
    input.read_exact(&mut block)?;
    hash.update(&block);
    if !format!("{:x}", hash.finalize()).eq_ignore_ascii_case(checksum) {
        return Err(io::ErrorKind::InvalidData.into());
    }
    output.write_all(&block)
}

impl Download {
    pub(crate) fn send(self, output: &mut impl Write) -> io::Result<()> {
        match self.check {
            Some(BackupCheck::Ready(bytes)) => output.write_all(&bytes)?,
            Some(BackupCheck::Pending(checksum)) => {
                send_checked(self.file, self.bytes, &checksum, output)?
            }
            None => {
                let n = io::copy(&mut self.file.take(self.bytes), output)?;
                if self.exact && n != self.bytes {
                    return Err(io::ErrorKind::UnexpectedEof.into());
                }
            }
        }
        output.flush()
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct WriteOptions {
    root: PathBuf,
    path: PathBuf,
    max_bytes: u64,
    create_only: bool,
    blueprint: bool,
    jar: Option<jar::Install>,
    if_sha256: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Written {
    size_bytes: u64,
    mode: String,
    modified_ms: u64,
    text: bool,
    #[serde(flatten)]
    verified: Option<jar::Verified>,
    #[serde(skip_serializing_if = "Option::is_none")]
    warning: Option<&'static str>,
}

fn receive(
    mut input: impl Read,
    file: &mut File,
    limit: u64,
    jar: Option<&jar::Install>,
) -> Result<Option<jar::Verified>> {
    let mut hashes = jar.map(|install| (&install.expected, jar::Hashes::default()));
    let mut buffer = [0; 64 * 1024];
    let mut file = io::BufWriter::with_capacity(buffer.len(), file);
    let mut total = 0;
    let mut next_poll = 16 * 1024 * 1024;
    loop {
        let mut header = [0; 4];
        input.read_exact(&mut header).map_err(|_| INCOMPLETE)?;
        let mut length = u32::from_be_bytes(header) as usize;
        if length == 0 {
            if input.read(&mut buffer[..1])? != 0 {
                return Err(INCOMPLETE);
            }
            file.flush()?;
            return hashes
                .map(|(expected, hashes)| hashes.finish(expected, total))
                .transpose();
        }
        if length > MAX_FRAME {
            return Err(INCOMPLETE);
        }
        total += length as u64;
        if total > limit {
            return Err(TOO_LARGE);
        }
        if let Some((expected, _)) = &hashes {
            expected.check_length(total)?;
        }
        if total >= next_poll {
            caller_connected()?;
            next_poll += 16 * 1024 * 1024;
        }
        while length > 0 {
            let count = length.min(buffer.len());
            input
                .read_exact(&mut buffer[..count])
                .map_err(|_| INCOMPLETE)?;
            file.write_all(&buffer[..count])?;
            if let Some((_, hashes)) = &mut hashes {
                hashes.update(&buffer[..count]);
            }
            length -= count;
        }
    }
}

fn existing(dir: &File, name: &OsStr, opts: &WriteOptions) -> Result<Option<Stat>> {
    let info = match fs::statat(dir, name, AtFlags::SYMLINK_NOFOLLOW) {
        Err(Errno::NOENT) => return Ok(None),
        Err(Errno::NAMETOOLONG) => return Err(Error::REQUEST),
        result => result?,
    };
    if opts.create_only && !opts.blueprint {
        return Err(EXISTS);
    }
    if info.st_dev != fs::fstat(dir)?.st_dev
        || info.st_nlink != 1
        || FileType::from_raw_mode(info.st_mode) != FileType::RegularFile
    {
        return Err(UNSAFE_TARGET);
    }
    // Only a safe, existing regular file is a valid operator override.
    if opts.create_only {
        return Err(EXISTS);
    }
    Ok(Some(info))
}

pub(super) fn same(old: &Stat, new: &Stat) -> bool {
    old.st_dev == new.st_dev
        && old.st_ino == new.st_ino
        && old.st_mode == new.st_mode
        && new.st_nlink == 1
        && old.st_size == new.st_size
        && old.st_mtime == new.st_mtime
        && old.st_mtime_nsec == new.st_mtime_nsec
}

pub(super) fn unchanged(old: &Stat, now: &Stat) -> bool {
    same(old, now) && old.st_ctime == now.st_ctime && old.st_ctime_nsec == now.st_ctime_nsec
}

fn revision_limit(opts: &WriteOptions) -> Result<Option<u64>> {
    let Some(digest) = &opts.if_sha256 else {
        return Ok(None);
    };
    if opts.jar.is_some()
        || opts.create_only
        || digest.len() != 64
        || !digest.bytes().all(|byte| byte.is_ascii_hexdigit())
    {
        return Err(Error::REQUEST);
    }
    let cap = match opts.path.to_str() {
        Some(".platter/mods.json") => MAX_MANIFEST,
        _ if opts.blueprint => return Err(Error::REQUEST),
        Some("server.properties") => MAX_PROPERTIES,
        _ => PREVIEW,
    };
    Ok(Some(cap))
}

// Check the original bytes through the same regular inode observed before
// transfer. A growing file cannot extend this scan past the original size.
fn verify_revision(root: &File, path: &Path, old: &Stat, expected: &str) -> Result<()> {
    let (file, _) = browser::source(root, path)
        .map_err(|err| if err.code == "not_found" { STALE } else { err })?;
    if !unchanged(old, &fs::fstat(&file)?) {
        return Err(STALE);
    }
    let mut hash = Sha256::new();
    let mut buffer = [0_u8; 64 * 1024];
    let mut input = (&file).take(old.st_size as u64);
    while input.limit() != 0 {
        let n = input.read(&mut buffer)?;
        if n == 0 {
            return Err(STALE);
        }
        hash.update(&buffer[..n]);
    }
    if !expected.eq_ignore_ascii_case(&format!("{:x}", hash.finalize()))
        || !unchanged(old, &fs::fstat(&file)?)
    {
        return Err(STALE);
    }
    Ok(())
}

// Two independent workers can both pass the final stat before either
// exchanges the file. Serialize just that publication window on the opened
// directory. A game need not cooperate, so keep the displaced-inode check.
// Never wait indefinitely on a directory that another process can lock.
fn lock_publication(dir: &File) -> Result<()> {
    let deadline = Instant::now() + Duration::from_millis(250);
    loop {
        match fs::flock(dir, fs::FlockOperation::NonBlockingLockExclusive) {
            Ok(()) => return Ok(()),
            Err(Errno::AGAIN | Errno::INTR) => {
                if Instant::now() >= deadline {
                    return Err(Error::new(
                        "conflict",
                        "Another process is updating this folder. Check the file before saving again.",
                    ));
                }
                caller_connected()?;
                std::thread::sleep(Duration::from_millis(2));
            }
            Err(_) => {
                return Err(Error::new(
                    "conflict",
                    "The volume could not lock this folder for a safe replacement. Check filesystem locking support.",
                ));
            }
        }
    }
}

enum Source<'a> {
    Upload(&'a mut dyn Read),
    Snapshot(&'a jar::Snapshot),
}

pub(crate) fn write(opts: WriteOptions, mut input: impl Read) -> Result<Written> {
    publish(opts, Source::Upload(&mut input))
}

pub(super) fn copy_jar(
    root: PathBuf,
    path: PathBuf,
    jar: jar::Install,
    source: &jar::Snapshot,
) -> Result<Option<&'static str>> {
    let opts = WriteOptions {
        root,
        path,
        max_bytes: jar::MAX_BYTES,
        create_only: jar.previous.is_none(),
        blueprint: false,
        jar: Some(jar),
        if_sha256: None,
    };
    publish(opts, Source::Snapshot(source)).map(|result| result.warning)
}

fn publish(opts: WriteOptions, mut source: Source<'_>) -> Result<Written> {
    if !(1..=UPLOAD).contains(&opts.max_bytes) {
        return Err(Error::REQUEST);
    }
    browser::validate(&opts.path)?;
    let cap = revision_limit(&opts)?;
    if let Some(install) = &opts.jar {
        install.check(&opts.path, opts.create_only, opts.blueprint)?;
    }
    let (parent, name) = browser::split(&opts.path)?;
    let root = browser::server(&opts.root)?;
    // A failed digest must not leave even an empty folder behind. Only
    // the private journal may acquire a new directory during a JAR copy.
    let create_parent =
        opts.blueprint || matches!(&source,Source::Snapshot(s) if s.private_destination);
    let original = match browser::folder(&root, parent) {
        Ok(dir) => Some(dir),
        Err(e) if cap.is_some() && e.code == "not_found" => return Err(STALE),
        Err(e) if create_parent && e.code == "not_found" => None,
        Err(e) => return Err(e),
    };
    let previous = match &original {
        Some(dir) => existing(dir, name, &opts)?,
        None => None,
    };
    if let Some(max) = cap
        && previous.as_ref().is_none_or(|old| old.st_size as u64 > max)
    {
        return Err(STALE);
    }
    // A missing file at the initial backup is a repair (createOnly).
    // A later disappearance must not turn a replacement into a create.
    if previous.is_none() && opts.jar.as_ref().is_some_and(|j| j.previous.is_some()) {
        return Err(CHANGED);
    }
    let limit = opts.max_bytes.min(cap.unwrap_or(UPLOAD));
    // The game cannot inspect, rename or replace a partially written file.
    let stage = tempfile::Builder::new()
        .prefix(".platter-write-")
        .permissions(Permissions::from_mode(0o700))
        .tempdir_in(opts.root.parent().ok_or(Error::REQUEST)?)?;
    let path = stage.path().join("file");
    let mut file = OpenOptions::new()
        .create_new(true)
        .read(true)
        .write(true)
        .mode(0o600)
        .open(&path)?;
    let verified = match &mut source {
        Source::Upload(input) => receive(input, &mut file, limit, opts.jar.as_ref())?,
        Source::Snapshot(snapshot) => Some(snapshot.stage(
            &mut file,
            &opts.jar.as_ref().ok_or(Error::REQUEST)?.expected,
        )?),
    };
    if let (Some(old), Some(expected)) = (
        &previous,
        opts.jar
            .as_ref()
            .and_then(|install| install.previous.as_ref()),
    ) {
        let (current, _) = browser::source(&root, &opts.path)?;
        if !unchanged(old, &jar::verify_file(current, expected)?) {
            return Err(CHANGED);
        }
    }
    if let Some(info) = &previous {
        fs::fchmod(&file, Mode::from_raw_mode(info.st_mode & 0o777))?;
    }
    // Include mode changes in the sync before publication.
    file.sync_all()?;
    let info = file.metadata()?;
    let mut result = Written {
        size_bytes: info.len(),
        mode: format!("{:04o}", info.mode() & 0o777),
        modified_ms: info
            .modified()?
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis() as u64,
        text: list::is_text(&file)?,
        verified,
        warning: None,
    };
    caller_connected()?;
    let current = browser::server(&opts.root)?;
    let same_folder = |a: &File, b: &File| -> Result<()> {
        let (a, b) = (a.metadata()?, b.metadata()?);
        if (a.dev(), a.ino()) != (b.dev(), b.ino()) {
            return Err(CHANGED);
        }
        Ok(())
    };
    same_folder(&root, &current)?;
    if let (Some(old), Some(expected)) = (&previous, &opts.if_sha256) {
        verify_revision(&current, &opts.path, old, expected)?;
    }
    let dir = browser::open_folder(&current, parent, create_parent && original.is_none())?;
    if let Some(before) = &original {
        same_folder(before, &dir)?;
    }
    // An absent target already uses an atomic, no-replace publication.
    if previous.is_some() {
        lock_publication(&dir)?;
    }
    caller_connected()?;
    if let Source::Snapshot(snapshot) = source {
        snapshot.recheck(&opts.path)?;
    }
    match (previous, existing(&dir, name, &opts)?) {
        (None, None) => {
            if let Err(error) = browser::publish(&path, &dir, name, EXISTS) {
                if error.code == "already_exists" {
                    existing(&dir, name, &opts)?;
                    return Err(CHANGED);
                }
                return Err(error);
            }
        }
        (Some(old), Some(now)) if unchanged(&old, &now) => {
            // Plain rename cannot check the destination inode atomically.
            // Exchange keeps the displaced object so we can validate the
            // actual winner of any race, without ever following a link.
            let swap = || fs::renameat_with(fs::CWD, &path, &dir, name, RenameFlags::EXCHANGE);
            swap().map_err(|error| match error {
                Errno::NOENT => CHANGED,
                Errno::NOSYS | Errno::INVAL | Errno::OPNOTSUPP | Errno::XDEV => Error::UNSUPPORTED,
                other => other.into(),
            })?;
            let displaced = fs::statat(fs::CWD, &path, AtFlags::SYMLINK_NOFOLLOW);
            if !displaced.is_ok_and(|s| same(&old, &s)) {
                // Do not run TempDir cleanup on an untrusted displaced object.
                let _ = stage.keep();
                if fs::statat(&dir, name, AtFlags::SYMLINK_NOFOLLOW)
                    .is_ok_and(|s| s.st_ino == info.ino() && s.st_dev == old.st_dev)
                {
                    let _ = swap();
                }
                return Err(RETAINED);
            }
        }
        _ => return Err(CHANGED),
    }
    // Errors above close the descriptor and release the lock automatically.
    // Let independent saves in this directory progress during the fsync.
    if previous.is_some() {
        let _ = fs::flock(&dir, fs::FlockOperation::Unlock);
    }
    if dir.sync_all().is_err() {
        if previous.is_some() {
            let _ = stage.keep();
            result.warning = Some(
                "File saved, but the volume could not confirm the change was durable. Check disk health. The previous file was retained in a sibling .platter-write-* folder.",
            );
        } else {
            result.warning = Some(
                "File saved, but the volume could not confirm the change was durable. Check disk health.",
            );
        }
    }
    Ok(result)
}
