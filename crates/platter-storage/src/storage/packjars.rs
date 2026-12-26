//! Compare only the required direct mod JARs selected by platter-modpacks.
//! No directory enumeration, optional artifacts, writes, or executable loading.
use super::{CHANGED, REGULAR, browser, caller_connected, jar, observation, teardown};
use crate::{Error, Result};
use rustix::fs::{self, AtFlags, OFlags, Stat};
use rustix::io::Errno;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha512};
use std::collections::HashSet;
use std::ffi::CString;
use std::fs::File;
use std::io::Read;
use std::os::fd::AsFd;
use std::path::Path;
use std::time::{Duration, Instant};

const MAX_TOTAL: u64 = 4 * 1024 * 1024 * 1024;
const LIMIT: Error = Error::new(
    "payload_too_large",
    "Check at most 2048 required JARs, 256 MiB each and 4 GiB total.",
);

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Entry {
    path: String,
    expected: Expected,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Expected {
    size_bytes: u64,
    sha512: String,
}

#[derive(Clone, Copy, PartialEq, Debug, Serialize)]
#[serde(rename_all = "snake_case")]
enum Status {
    Matched,
    Missing,
    Unsafe,
    SizeMismatch,
    ChecksumMismatch,
    Unchecked,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Report {
    complete: bool,
    hashed_bytes: u64,
    results: Vec<Status>,
}

// The provider worker filters for required server items. Keep this boundary
// independent: never allow a modpack name to select a world or plugin file.
fn validate(entries: &[Entry]) -> Result<Vec<&str>> {
    if entries.is_empty() {
        return Err(Error::REQUEST);
    }
    if entries.len() > 2048 {
        return Err(LIMIT);
    }
    let mut seen = HashSet::new();
    let mut bytes = 0;
    let mut names = Vec::with_capacity(entries.len());
    for entry in entries {
        jar::validate(Path::new(&entry.path))?;
        let name = entry.path.strip_prefix("mods/").ok_or(Error::REQUEST)?;
        let expected = &entry.expected;
        if name.len() > 255
            || name.chars().any(|c| {
                c.is_control()
                    || matches!(c,
                        ':' | '\u{061C}' | '\u{200B}'..='\u{200F}' | '\u{2028}'..='\u{202E}'
                        | '\u{2060}'..='\u{206F}' | '\u{FEFF}'
                    )
            })
            || !seen.insert(name.to_lowercase())
            || expected.size_bytes == 0
            || expected.sha512.len() != 128
            || !expected.sha512.bytes().all(|c| c.is_ascii_hexdigit())
        {
            return Err(Error::REQUEST);
        }
        if expected.size_bytes > jar::MAX_BYTES || expected.size_bytes > MAX_TOTAL - bytes {
            return Err(LIMIT);
        }
        bytes += expected.size_bytes;
        names.push(name);
    }
    Ok(names)
}

// Only the configured servers directory may be a mount. Open its direct
// child and mods/ with the same no-crossing guard as backup inventory.
fn server_dir(root: &Path) -> Result<File> {
    let (parent, name) = root
        .to_str()
        .and_then(|s| s.rsplit_once('/'))
        .ok_or(Error::REQUEST)?;
    let parent = browser::server(Path::new(parent))?;
    observation::folder(&parent, name)?.ok_or(Error::new(
        "not_found",
        "The server's files are unavailable.",
    ))
}

fn stat(directory: &File, name: &str) -> Result<Option<Stat>> {
    match fs::statat(directory, name, AtFlags::SYMLINK_NOFOLLOW) {
        Err(Errno::NOENT) => Ok(None),
        Err(error) => Err(error.into()),
        Ok(info) => Ok(Some(info)),
    }
}

fn hash(
    dir: &File,
    name: &str,
    before: &Stat,
    expected: &Expected,
    until: Instant,
    bytes: &mut u64,
) -> Result<Status> {
    let name = CString::new(name).map_err(|_| Error::REQUEST)?;
    let Ok(fd) = teardown::checked_open(dir.as_fd(), &name, REGULAR | OFlags::NOCTTY) else {
        // Never call a blocked read a checksum mismatch. A replacement is
        // distinguished by the mandatory final metadata pass.
        return Ok(Status::Unsafe);
    };
    if !observation::same(before, &fs::fstat(&fd)?) {
        return Err(CHANGED);
    }
    let mut file = File::from(fd);
    let mut hasher = Sha512::new();
    let mut remaining = expected.size_bytes;
    let mut buf = [0; 64 * 1024];
    while remaining > 0 {
        if (expected.size_bytes - remaining).is_multiple_of(1024 * 1024) {
            caller_connected()?;
            if Instant::now() >= until {
                return Ok(Status::Unchecked);
            }
        }
        let len = buf.len().min(remaining as usize);
        file.read_exact(&mut buf[..len]).map_err(|_| CHANGED)?;
        hasher.update(&buf[..len]);
        remaining -= len as u64;
        *bytes += len as u64;
    }
    if !observation::same(before, &fs::fstat(file)?) {
        return Err(CHANGED);
    }
    Ok(
        if expected
            .sha512
            .eq_ignore_ascii_case(&format!("{:x}", hasher.finalize()))
        {
            Status::Matched
        } else {
            Status::ChecksumMismatch
        },
    )
}

pub(crate) fn read(root: &Path, entries: &[Entry]) -> Result<Report> {
    let start = Instant::now();
    check(
        root,
        entries,
        start + Duration::from_secs(23),
        start + Duration::from_secs(25),
    )
}

fn check(root: &Path, entries: &[Entry], until: Instant, deadline: Instant) -> Result<Report> {
    let names = validate(entries)?;
    caller_connected()?;
    let server = server_dir(root)?;
    let original = fs::fstat(&server)?;
    let directory = observation::folder(&server, "mods")?;
    let stamp = directory.as_ref().map(fs::fstat).transpose()?;
    let mut results = vec![Status::Unchecked; entries.len()];
    let mut hashed_bytes = 0;
    let mut observations = Vec::with_capacity(entries.len());
    if let Some(dir) = &directory {
        let mut seen = HashSet::new();
        // Collect all sizes first, even if a large earlier JAR ultimately times out.
        for (i, name) in names.iter().enumerate() {
            caller_connected()?;
            if Instant::now() >= until {
                break;
            }
            let info = stat(dir, name)?;
            results[i] = match &info {
                None => Status::Missing,
                Some(s) if !observation::regular(dir, name, s)? => Status::Unsafe,
                Some(s) if !seen.insert((s.st_dev, s.st_ino)) => return Err(Error::REQUEST),
                Some(s)
                    if u64::try_from(s.st_size).ok() != Some(entries[i].expected.size_bytes) =>
                {
                    Status::SizeMismatch
                }
                Some(_) => Status::Unchecked,
            };
            observations.push((*name, info));
        }
        for (i, (name, info)) in observations.iter().enumerate() {
            if results[i] != Status::Unchecked {
                continue;
            }
            let Some(before) = info else { continue };
            if Instant::now() >= until {
                break;
            }
            results[i] = hash(
                dir,
                name,
                before,
                &entries[i].expected,
                until,
                &mut hashed_bytes,
            )?;
        }
    } else {
        results.fill(Status::Missing);
    }

    recheck(
        root,
        &original,
        stamp,
        &observations,
        &mut results,
        deadline,
    )?;
    Ok(Report {
        complete: !results.contains(&Status::Unchecked),
        hashed_bytes,
        results,
    })
}

fn recheck(
    root: &Path,
    original: &Stat,
    stamp: Option<Stat>,
    observations: &[(&str, Option<Stat>)],
    results: &mut [Status],
    deadline: Instant,
) -> Result<()> {
    // Re-open every parent from the trusted absolute path. A swap, deletion,
    // edit or new file appearing at a previously missing name invalidates the
    // scan. No checksum is credited if there was no time to recheck the name.
    caller_connected()?;
    let reopen = || -> Result<Option<File>> {
        let current = server_dir(root).map_err(|_| CHANGED)?;
        let now = fs::fstat(&current)?;
        if original.st_dev != now.st_dev || original.st_ino != now.st_ino {
            return Err(CHANGED);
        }
        match (
            stamp.as_ref(),
            observation::folder(&current, "mods").map_err(|_| CHANGED)?,
        ) {
            (None, None) => Ok(None),
            (Some(old), Some(dir)) if observation::same(old, &fs::fstat(&dir)?) => Ok(Some(dir)),
            _ => Err(CHANGED),
        }
    };
    let Some(dir) = reopen()? else { return Ok(()) };
    for (i, (name, before)) in observations.iter().enumerate() {
        caller_connected()?;
        if Instant::now() >= deadline {
            results[i..].fill(Status::Unchecked);
            break;
        }
        match (before, stat(&dir, name)?) {
            (None, None) => {}
            (Some(a), Some(b))
                if observation::same(a, &b)
                    && (results[i] == Status::Unsafe || observation::regular(&dir, name, &b)?) => {}
            _ => return Err(CHANGED),
        }
    }
    reopen()?;
    caller_connected()?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn deadlines_never_claim_unverified_matches() {
        let temp = tempfile::tempdir().unwrap();
        std::fs::create_dir(temp.path().join("mods")).unwrap();
        std::fs::write(temp.path().join("mods/test.jar"), b"abc").unwrap();
        let entries = [Entry {
            path: "mods/test.jar".into(),
            expected: Expected {
                size_bytes: 3,
                sha512: format!("{:x}", Sha512::digest(b"abc")),
            },
        }];
        let now = Instant::now();
        for (work, verify, bytes) in [(now, now, 0), (now + Duration::from_secs(10), now, 3)] {
            let r = check(temp.path(), &entries, work, verify)
                .unwrap_or_else(|err| panic!("{}", err.message));
            assert_eq!(r.hashed_bytes, bytes);
            assert!(!r.complete);
            assert_eq!(r.results, [Status::Unchecked]);
        }
    }

    #[test]
    fn a_formerly_missing_directory_or_name_invalidates_the_result() {
        let root = tempfile::tempdir().unwrap();
        let original = fs::stat(root.path()).unwrap();
        let check = |stamp| {
            let result = recheck(
                root.path(),
                &original,
                stamp,
                &[("absent.jar", None)],
                &mut [Status::Missing],
                Instant::now() + Duration::from_secs(5),
            );
            assert!(matches!(result, Err(e) if e.code == "conflict"));
        };
        let folder = root.path().join("mods");
        std::fs::create_dir(&folder).unwrap();
        check(None);
        std::fs::write(folder.join("absent.jar"), b"new").unwrap();
        // Simulate a filesystem with a coarse directory timestamp. The
        // previously absent name must still be checked explicitly.
        check(Some(fs::stat(&folder).unwrap()));
    }

    #[test]
    fn invalidates_a_saved_result_if_the_file_or_parent_changed() {
        let temp = tempfile::tempdir().unwrap();
        let folder = temp.path().join("mods");
        let path = folder.join("one.jar");
        std::fs::create_dir(&folder).unwrap();
        std::fs::write(&path, b"abc").unwrap();
        let root = File::open(temp.path()).unwrap();
        let dir = File::open(&folder).unwrap();
        let check = |old, original| {
            let result = recheck(
                temp.path(),
                &fs::fstat(&root).unwrap(),
                Some(original),
                &[("one.jar", Some(old))],
                &mut [Status::Matched],
                Instant::now() + Duration::from_secs(5),
            );
            assert!(matches!(result, Err(e) if e.code == "conflict"));
        };
        let original = fs::fstat(&dir).unwrap();
        let old = fs::stat(&path).unwrap();
        std::fs::write(&path, b"edited").unwrap();
        check(old, original);
        let old = fs::stat(&path).unwrap();
        let original = fs::fstat(&dir).unwrap();
        std::fs::rename(&folder, temp.path().join("old")).unwrap();
        std::fs::create_dir(&folder).unwrap();
        std::fs::write(&path, b"edited").unwrap();
        check(old, original);
    }
}
