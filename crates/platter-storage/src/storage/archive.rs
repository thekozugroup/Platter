//! Read portable node-tar and native archives, plain or one gzip member. Only
//! accept the regular file, directory and path metadata subset needed here.
//! No archive field is ever passed to a generic unpack operation.
use super::{CORRUPT, LIMIT, MAX_DEPTH, MAX_ENTRIES, MAX_PATH, Stage, UNSAFE};
use crate::{Error, Result};
use flate2::bufread::GzDecoder;
use sha2::{Digest, Sha256};
use std::fs::File;
use std::io::{BufRead, BufReader, Read};
use std::os::unix::ffi::OsStrExt;
use std::path::{Component, Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tar::{Archive, EntryType, PaxExtensions};

struct Hashed<R> {
    source: R,
    digest: Option<Sha256>,
    since_poll: usize,
}

impl<R: Read> Read for Hashed<R> {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        // Empty DEFLATE blocks may consume a long input with no output.
        if self.since_poll >= 16 * 1024 * 1024 {
            super::caller_connected().map_err(|_| std::io::ErrorKind::BrokenPipe)?;
            self.since_poll = 0;
        }
        let n = self.source.read(buf)?;
        self.since_poll += n;
        if let Some(digest) = &mut self.digest {
            digest.update(&buf[..n]);
        }
        Ok(n)
    }
}

// Normalize leading "./" from node-tar before duplicate detection, but never
// collapse a ".." traversal or accept Windows drive paths on a Linux host.
pub(super) fn relative(bytes: &[u8]) -> Result<PathBuf> {
    if bytes.is_empty() || bytes.len() > MAX_PATH || bytes.iter().any(|b| matches!(*b, 0 | b'\\')) {
        return Err(UNSAFE);
    }
    let mut path = PathBuf::new();
    let mut depth = 0;
    for component in Path::new(std::ffi::OsStr::from_bytes(bytes)).components() {
        match component {
            Component::CurDir => {}
            Component::Normal(name) => {
                depth += 1;
                if depth > MAX_DEPTH || name.len() > 255 {
                    return Err(LIMIT);
                }
                if name.as_bytes().get(1) == Some(&b':') && depth == 1 {
                    return Err(UNSAFE);
                }
                path.push(name);
            }
            _ => return Err(UNSAFE),
        }
    }
    Ok(path)
}

#[derive(Default)]
struct Extension {
    path: Option<PathBuf>,
    size: Option<u64>,
}

fn extension(kind: EntryType, data: &[u8]) -> Result<Extension> {
    let mut ext = Extension::default();
    if kind == EntryType::GNULongName {
        ext.path = Some(relative(data.strip_suffix(&[0]).unwrap_or(data))?);
        return Ok(ext);
    }
    if !data.ends_with(b"\n") || data.starts_with(b"\n") || data.windows(2).any(|w| w == b"\n\n") {
        return Err(CORRUPT);
    }
    for pair in PaxExtensions::new(data) {
        let pair = pair.map_err(|_| CORRUPT)?;
        match pair.key().map_err(|_| CORRUPT)? {
            "path" if ext.path.is_none() => ext.path = Some(relative(pair.value_bytes())?),
            "size" if ext.size.is_none() => {
                ext.size = Some(
                    pair.value()
                        .map_err(|_| CORRUPT)?
                        .parse()
                        .map_err(|_| CORRUPT)?,
                );
            }
            "linkpath" if pair.value_bytes().is_empty() => {}
            "mtime" | "atime" | "ctime" | "uid" | "gid" | "uname" | "gname" | "charset"
            | "comment" | "SCHILY.dev" | "SCHILY.ino" | "SCHILY.nlink" => {}
            _ => return Err(UNSAFE),
        }
    }
    Ok(ext)
}

pub enum Source<'a> {
    Backup(&'a str),
    Browser(&'a Path),
}

// Both verification and restore consume every member of the same checked
// stream. Only the restore target may create directories or persist bytes.
pub(super) trait Target {
    fn max_bytes(&self) -> u64;
    fn metadata(&mut self, size: u64) -> Result<()>;
    fn directory(&mut self, path: &Path, mode: u32, time: Option<SystemTime>) -> Result<()>;
    fn file(
        &mut self,
        path: &Path,
        size: u64,
        mode: u32,
        time: Option<SystemTime>,
        data: &mut dyn Read,
    ) -> Result<()>;
}

impl Target for Stage {
    fn max_bytes(&self) -> u64 {
        self.max_bytes
    }
    fn metadata(&mut self, size: u64) -> Result<()> {
        self.metadata(size)
    }
    fn directory(&mut self, path: &Path, mode: u32, time: Option<SystemTime>) -> Result<()> {
        self.directory(path, mode, time, false)
    }
    fn file(
        &mut self,
        path: &Path,
        size: u64,
        mode: u32,
        time: Option<SystemTime>,
        data: &mut dyn Read,
    ) -> Result<()> {
        self.file(path, size, mode, time, data)
    }
}

pub fn extract(file: File, source: Source<'_>, target: &mut dyn Target) -> Result<()> {
    let info = file.metadata()?;
    if !info.is_file() {
        return Err(UNSAFE);
    }
    if info.len() > super::compressed_limit(target.max_bytes()) {
        return Err(LIMIT);
    }
    let compressed = Hashed {
        source: file.take(info.len() + 1),
        digest: matches!(source, Source::Backup(_)).then(Sha256::new),
        since_poll: 0,
    };
    let mut reader = BufReader::with_capacity(64 * 1024, compressed);
    let destination = match source {
        Source::Backup(_) => None,
        Source::Browser(dest) => Some(dest),
    };
    let result = if destination.is_none() || reader.fill_buf()?.starts_with(&[0x1f, 0x8b]) {
        let result = members(GzDecoder::new(&mut reader), info.len(), target, destination);
        if result.is_ok() && !reader.fill_buf()?.is_empty() {
            Err(CORRUPT)
        } else {
            result
        }
    } else {
        members(&mut reader, info.len(), target, destination)
    };
    let hashed = reader.into_inner();
    if hashed.source.limit() != 1 {
        result?;
        return Err(super::CHANGED);
    }
    if let Source::Backup(checksum) = source
        && !format!("{:x}", hashed.digest.ok_or(CORRUPT)?.finalize()).eq_ignore_ascii_case(checksum)
    {
        return Err(Error::new(
            "conflict",
            "That backup archive failed its checksum check and will not be restored.",
        ));
    }
    result
}

fn members(
    reader: impl Read,
    length: u64,
    target: &mut dyn Target,
    destination: Option<&Path>,
) -> Result<()> {
    let mut tar = Archive::new(reader);
    let mut pending = None;
    let mut found_member = false;
    // Valid DEFLATE streams can expand by about 1032x on repeated data.
    let mut expansion = length.saturating_mul(1100).saturating_add(16 * 1024 * 1024);

    // Raw iteration leaves the PAX and GNU long-name headers visible so a
    // declared metadata size can be checked before allocating its buffer.
    for (index, item) in tar.entries().map_err(|_| CORRUPT)?.raw(true).enumerate() {
        if index % 4096 == 0 {
            super::caller_connected()?;
        }
        let mut item = item.map_err(|_| CORRUPT)?;
        let size = item.size();
        if index as u64 >= MAX_ENTRIES || size > expansion {
            return Err(LIMIT);
        }
        expansion -= size;
        let kind = item.header().entry_type();
        if matches!(kind, EntryType::XHeader | EntryType::GNULongName) {
            if size > 65536 {
                return Err(LIMIT);
            }
            if pending.is_some() {
                return Err(CORRUPT);
            }
            target.metadata(size)?;
            let mut data = vec![0; size as usize];
            item.read_exact(&mut data).map_err(|_| CORRUPT)?;
            pending = Some(extension(kind, &data)?);
            continue;
        }
        if !matches!(kind, EntryType::Regular | EntryType::Directory)
            || item.link_name_bytes().is_some()
        {
            return Err(UNSAFE);
        }
        let ext = pending.take().unwrap_or_default();
        if ext.size.is_some_and(|s| s != size) {
            return Err(CORRUPT);
        }
        let path = match ext.path {
            Some(path) => path,
            None => relative(&item.path_bytes())?,
        };
        if let Some(dest) = destination
            && !path.as_os_str().is_empty()
        {
            super::browser::validate(&dest.join(&path))?;
        }
        let mode = item.header().mode().map_err(|_| CORRUPT)?;
        let modified = item
            .header()
            .mtime()
            .ok()
            .and_then(|seconds| UNIX_EPOCH.checked_add(Duration::from_secs(seconds)));
        match kind {
            EntryType::Directory if size == 0 => target.directory(&path, mode, modified)?,
            EntryType::Regular if !path.as_os_str().is_empty() => {
                target.file(&path, size, mode, modified, &mut item)?
            }
            _ => return Err(CORRUPT),
        }
        found_member = true;
    }
    if !found_member || pending.is_some() {
        return Err(CORRUPT);
    }
    // tar stops at the first zero block and would accept a short archive
    // ending immediately after the last file. Require the second end block,
    // then drain to gzip EOF for CRC/length verification. Reject extra members.
    let mut decoder = tar.into_inner();
    let mut buf = [0; 8192];
    let mut padding = 0;
    loop {
        let n = decoder.read(&mut buf).map_err(|_| CORRUPT)?;
        if n == 0 {
            break;
        }
        padding += n;
        if padding > 1024 * 1024 || buf[..n].iter().any(|b| *b != 0) {
            return Err(CORRUPT);
        }
    }
    if padding < 512 || padding % 512 != 0 {
        return Err(CORRUPT);
    }
    Ok(())
}
