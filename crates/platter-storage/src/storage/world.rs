//! Inspect one stopped Java server's configured primary save. No directory
//! search, dimension selection or level.dat_old fallback. The version in a
//! save is a hint about the last writer, not evidence a downgrade is safe.
mod nbt;

use super::observation::{self, Directory};
use super::{CHANGED, REGULAR, caller_connected, stream, teardown};
use crate::{Error, Result};
use flate2::bufread::GzDecoder;
use rustix::fs::{self, OFlags, Stat};
use serde::Serialize;
use std::ffi::CString;
use std::fs::File;
use std::io::Read;
use std::os::fd::AsFd;
use std::path::Path;

const PROPERTIES: &str = "server.properties";
const SAVE: &str = "level.dat";
const COMPRESSED: u64 = 2 * 1024 * 1024;
const EXPANDED: usize = 8 * 1024 * 1024;

#[derive(Debug, Serialize, PartialEq)]
#[serde(tag = "status", rename_all = "lowercase")]
pub(crate) enum Report {
    Known {
        version: String,
        #[serde(rename = "dataVersion")]
        data_version: i32,
    },
    Missing,
    Ambiguous,
    Unsupported,
    Unavailable,
}

// Match Platter's LEVEL grammar and require a single unambiguous filename.
fn valid_level(name: &str) -> bool {
    (1..=64).contains(&name.len())
        && !name.starts_with(['.', ' '])
        && !name.ends_with(['.', ' '])
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b" _.-".contains(&b))
}

// itzg maps LEVEL to level-name at creation and when rewriting. When
// rewriting would switch folders, do not decide which save to report.
// Only interpret literal properties. Any escaped key, possible continuation
// or duplicate selector falls outside this limited projection.
fn select<'a>(level: &'a str, rewrite: bool, properties: Option<&'a [u8]>) -> Option<&'a str> {
    let Some(bytes) = properties else {
        return Some(level);
    };
    let text = std::str::from_utf8(bytes).ok()?;
    if text.contains('\0') || text.starts_with('\u{feff}') {
        return None;
    }
    let mut selected = None;
    let whitespace = [' ', '\t', '\x0c'];
    for raw in text.lines() {
        if raw.contains('\r') {
            return None;
        }
        let line = raw.trim_start_matches(whitespace);
        if line.is_empty() || line.starts_with(['#', '!']) {
            continue;
        }
        let key = line.split([' ', '\t', '\x0c', '=', ':']).next()?;
        if key.contains('\\') || line.ends_with('\\') {
            return None;
        }
        if key != "level-name" {
            continue;
        }
        let rest = line[key.len()..].trim_start_matches(whitespace);
        let name = rest
            .strip_prefix(['=', ':'])
            .unwrap_or(rest)
            .trim_start_matches(whitespace);
        if selected.is_some() || !valid_level(name) || (rewrite && name != level) {
            return None;
        }
        selected = Some(name);
    }
    // Existing files without level-name use the vanilla default when left
    // alone. Don't silently assume a different, custom LEVEL is in effect.
    selected.or_else(|| (level == "world").then_some(level))
}

fn snapshot(dir: &Directory, name: &str, limit: u64) -> Result<(Option<Stat>, Vec<u8>)> {
    let stamp = dir.stat(name)?;
    let Some(stat) = stamp else {
        return Ok((None, Vec::new()));
    };
    let size = u64::try_from(stat.st_size).map_err(|_| CHANGED)?;
    if size > limit || !dir.regular(name, &stat)? {
        return Err(CHANGED);
    }
    let name = CString::new(name).map_err(|_| CHANGED)?;
    let fd = teardown::checked_open(dir.file.as_fd(), &name, REGULAR | OFlags::NOCTTY)?;
    let mut file = File::from(fd);
    if !observation::same(&stat, &fs::fstat(&file)?) {
        return Err(CHANGED);
    }
    let mut data = vec![0; size as usize];
    for chunk in data.chunks_mut(64 * 1024) {
        caller_connected()?;
        file.read_exact(chunk)?;
    }
    if !observation::same(&stat, &fs::fstat(file)?) {
        return Err(CHANGED);
    }
    Ok((stamp, data))
}

fn confirm(dir: &Directory, name: &str, stamp: Option<Stat>) -> Result<()> {
    match (stamp, dir.stat(name)?) {
        (None, None) => Ok(()),
        (Some(a), Some(b)) if observation::same(&a, &b) && dir.regular(name, &b)? => Ok(()),
        _ => Err(CHANGED),
    }
}

fn metadata(compressed: &[u8]) -> Result<Report> {
    let mut gzip = GzDecoder::new(compressed);
    let mut buf = [0; 64 * 1024];
    let mut data = Vec::new();
    loop {
        caller_connected()?;
        let n = gzip.read(&mut buf)?;
        if n == 0 {
            break;
        }
        if n > EXPANDED - data.len() {
            return Err(CHANGED);
        }
        data.extend_from_slice(&buf[..n]);
    }
    // Force CRC/ISIZE verification and reject a second member or trailer.
    if !gzip.get_ref().is_empty() {
        return Err(CHANGED);
    }
    nbt::parse(&data)
}

fn inspect(root: &Path, level: &str, rewrite: bool) -> Result<Report> {
    let server = observation::server_dir(root)?;
    let (settings, bytes) = snapshot(&server, PROPERTIES, stream::MAX_PROPERTIES)?;
    if bytes.split_inclusive(|b| *b == b'\n').take(8193).count() > 8192 {
        return Err(CHANGED);
    }
    let Some(name) = select(level, rewrite, settings.as_ref().map(|_| bytes.as_slice())) else {
        return Ok(Report::Ambiguous);
    };
    let world = observation::folder(&server.file, name)?;
    let (file, report) = if let Some(dir) = &world {
        let (stamp, compressed) = snapshot(dir, SAVE, COMPRESSED)?;
        let report = if stamp.is_some() {
            metadata(&compressed)?
        } else {
            Report::Missing
        };
        (stamp, report)
    } else {
        (None, Report::Missing)
    };

    // Read relationships again after decoding, including absence. Keep
    // unrelated log and plugin activity out of the root identity check.
    let now = observation::server_dir(root)?;
    if server.stamp.st_dev != now.stamp.st_dev || server.stamp.st_ino != now.stamp.st_ino {
        return Err(CHANGED);
    }
    match (world, observation::folder(&now.file, name)?) {
        (None, None) => {}
        (Some(before), Some(after)) if observation::same(&before.stamp, &after.stamp) => {
            confirm(&after, SAVE, file)?
        }
        _ => return Err(CHANGED),
    }
    confirm(&now, PROPERTIES, settings)?;
    Ok(report)
}

pub(crate) fn read(root: &Path, level: &str, rewrite: bool) -> Result<Report> {
    if !root.is_absolute() || root.file_name().is_none() {
        return Err(Error::REQUEST);
    }
    if !valid_level(level) {
        return Ok(Report::Ambiguous);
    }
    let report = inspect(root, level, rewrite).unwrap_or(Report::Unavailable);
    caller_connected()?;
    Ok(report)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    #[test]
    fn reject_a_new_or_replaced_file_at_confirmation() {
        let root = tempfile::tempdir().unwrap();
        let dir = observation::server_dir(root.path()).unwrap_or_else(|e| panic!("{}", e.message));
        for name in [PROPERTIES, SAVE] {
            let save = root.path().join(name);
            fs::write(&save, b"a").unwrap();
            assert!(confirm(&dir, name, None).is_err());
            let (stamp, _) = snapshot(&dir, name, 16).unwrap_or_else(|e| panic!("{}", e.message));
            assert!(confirm(&dir, name, stamp).is_ok());
            fs::rename(&save, root.path().join(format!("{name}.bak"))).unwrap();
            fs::write(&save, b"a").unwrap();
            assert!(confirm(&dir, name, stamp).is_err());
        }
    }
}
