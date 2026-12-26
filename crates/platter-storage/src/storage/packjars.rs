//! Compare only the required direct mod JARs selected by platter-modpacks.
//! The optional inventory enumerates only direct names. No extra contents
//! are opened. No operation writes files or loads executable code.
mod extra;
use super::observation::{Hash, server_dir};
use super::{CHANGED, caller_connected, installer, jar, observation};
use crate::{Error, Result};
pub(crate) use extra::Inventory;
use rustix::fs::Stat;
use serde::{Deserialize, Serialize};
use sha2::Sha512;
use std::collections::HashSet;
use std::fs::File;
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
    #[serde(skip_serializing_if = "Option::is_none")]
    installer_record: Option<installer::Record>,
    #[serde(skip_serializing_if = "Option::is_none")]
    extra_jars: Option<Option<extra::Report>>,
}

fn mod_name(path: &str) -> Result<&str> {
    jar::validate(Path::new(path))?;
    let name = path.strip_prefix("mods/").ok_or(Error::REQUEST)?;
    if name.len() > 255
        || name.chars().any(|c| {
            c.is_control()
                || matches!(c,
                    ':' | '\u{061C}' | '\u{200B}'..='\u{200F}' | '\u{2028}'..='\u{202E}'
                    | '\u{2060}'..='\u{206F}' | '\u{FEFF}'
                )
        })
    {
        return Err(Error::REQUEST);
    }
    Ok(name)
}

// The provider worker filters for required server items. Keep this boundary
// independent: never allow a modpack name to select a world or plugin file.
fn validate(entries: &[Entry]) -> Result<(Vec<&str>, u64)> {
    if entries.len() > 2048 {
        return Err(LIMIT);
    }
    let mut seen = HashSet::new();
    let mut bytes = 0;
    let mut names = Vec::with_capacity(entries.len());
    for entry in entries {
        let name = mod_name(&entry.path)?;
        let expected = &entry.expected;
        if !seen.insert(name.to_lowercase())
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
    Ok((names, bytes))
}

// Keep routine checks short. Larger packs need time proportional to the
// verified plan to avoid skipping the same suffix on every retry. The API
// mirrors this rate for its hard timeout (apps/api/src/mods/pack-files.ts).
fn hash_budget(bytes: u64) -> Duration {
    let seconds = bytes.min(MAX_TOTAL).div_ceil(48 * 1024 * 1024);
    Duration::from_secs(seconds.max(23))
}

fn hash(
    dir: &File,
    name: &str,
    before: &Stat,
    expected: &Expected,
    until: Instant,
    bytes: &mut u64,
    buf: &mut [u8; 64 * 1024],
) -> Result<Status> {
    Ok(
        match observation::hash::<Sha512>(
            dir,
            name,
            before,
            expected.size_bytes,
            until,
            bytes,
            buf,
        )? {
            Hash::Unsafe => Status::Unsafe,
            Hash::Unchecked => Status::Unchecked,
            Hash::Ready(digest) if expected.sha512.eq_ignore_ascii_case(&digest) => Status::Matched,
            Hash::Ready(_) => Status::ChecksumMismatch,
        },
    )
}

pub(crate) fn read(
    root: &Path,
    entries: &[Entry],
    version_id: Option<&str>,
    inventory: Inventory,
) -> Result<Report> {
    if (entries.is_empty() && version_id.is_none() && !inventory.requested())
        || version_id.is_some_and(|id| !installer::valid_id(id))
    {
        return Err(Error::REQUEST);
    }
    let start = Instant::now();
    let (names, total) = validate(entries)?;
    let until = start + hash_budget(total);
    check(
        root,
        entries,
        &names,
        version_id,
        inventory,
        until,
        until + Duration::from_secs(2),
    )
}

fn check(
    root: &Path,
    entries: &[Entry],
    names: &[&str],
    version_id: Option<&str>,
    inventory: Inventory,
    until: Instant,
    deadline: Instant,
) -> Result<Report> {
    caller_connected()?;
    let server = server_dir(root)?;
    let record = version_id.map(|id| installer::Snapshot::read(&server, id));
    let confirm = || {
        record.map(|read| read.map_or(installer::Record::Unavailable, |s| s.confirm(root, &server)))
    };
    if entries.is_empty() {
        let extra_jars = inventory.requested().then(|| {
            let directory = observation::folder(&server.file, "mods").ok()?;
            inventory
                .scan(root, &server.stamp, directory.as_ref(), names)
                .ok()
        });
        caller_connected()?;
        return Ok(Report {
            complete: false,
            hashed_bytes: 0,
            results: vec![],
            installer_record: confirm(),
            extra_jars,
        });
    }
    let directory = observation::folder(&server.file, "mods")?;
    let stamp = directory.as_ref().map(|d| d.stamp);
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
            let info = dir.stat(name)?;
            results[i] = match &info {
                None => Status::Missing,
                Some(s) if !dir.regular(name, s)? => Status::Unsafe,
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
        let mut buf = [0; 64 * 1024];
        for (i, (name, info)) in observations.iter().enumerate() {
            if results[i] != Status::Unchecked {
                continue;
            }
            let Some(before) = info else { continue };
            if Instant::now() >= until {
                break;
            }
            results[i] = hash(
                &dir.file,
                name,
                before,
                &entries[i].expected,
                until,
                &mut hashed_bytes,
                &mut buf,
            )?;
        }
    } else {
        results.fill(Status::Missing);
    }

    // Always recheck required names last, so optional work cannot widen
    // the window for a replacement after verification. Preserve the full
    // original recheck budget, excluding only time spent on inventory.
    let started = Instant::now();
    let extra_jars = inventory.requested().then(|| {
        inventory
            .scan(root, &server.stamp, directory.as_ref(), names)
            .ok()
    });
    let idle = if extra_jars.is_some() {
        started.elapsed().min(extra::BUDGET)
    } else {
        Duration::ZERO
    };
    recheck(
        root,
        &server.stamp,
        stamp,
        &observations,
        &mut results,
        deadline + idle,
    )?;
    Ok(Report {
        extra_jars,
        complete: !results.contains(&Status::Unchecked),
        hashed_bytes,
        results,
        installer_record: confirm(),
    })
}

fn reopen(
    root: &Path,
    original: &Stat,
    stamp: Option<Stat>,
) -> Result<Option<observation::Directory>> {
    let current = server_dir(root).map_err(|_| CHANGED)?;
    let now = current.stamp;
    if original.st_dev != now.st_dev || original.st_ino != now.st_ino {
        return Err(CHANGED);
    }
    match (
        stamp.as_ref(),
        observation::folder(&current.file, "mods").map_err(|_| CHANGED)?,
    ) {
        (None, None) => Ok(None),
        (Some(old), Some(dir)) if observation::same(old, &dir.stamp) => Ok(Some(dir)),
        _ => Err(CHANGED),
    }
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
    let reopen = || reopen(root, original, stamp);
    let Some(dir) = reopen()? else { return Ok(()) };
    for (i, (name, before)) in observations.iter().enumerate() {
        caller_connected()?;
        if Instant::now() >= deadline {
            results[i..].fill(Status::Unchecked);
            break;
        }
        match (before, dir.stat(name)?) {
            (None, None) => {}
            (Some(a), Some(b))
                if observation::same(a, &b)
                    && (results[i] == Status::Unsafe || dir.regular(name, &b)?) => {}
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
    use rustix::fs;
    use sha2::Digest;

    #[test]
    fn the_read_budget_scales_only_for_large_plans_and_remains_bounded() {
        const RATE: u64 = 48 * 1024 * 1024;
        for (bytes, seconds) in [
            (1, 23),
            (23 * RATE, 23),
            (23 * RATE + 1, 24),
            (MAX_TOTAL, 86),
            (u64::MAX, 86),
        ] {
            assert_eq!(hash_budget(bytes), Duration::from_secs(seconds));
        }
    }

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
        let (names, _) = validate(&entries).unwrap_or_else(|e| panic!("{}", e.message));
        let now = Instant::now();
        for (work, verify, bytes) in [(now, now, 0), (now + Duration::from_secs(10), now, 3)] {
            let r = check(
                temp.path(),
                &entries,
                &names,
                None,
                Inventory::default(),
                work,
                verify,
            )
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

#[cfg(test)]
mod read_tests {
    use super::*;
    use sha2::Digest;
    use std::fs;

    #[test]
    fn shared_buffer_hashes_only_the_current_jar_and_rejects_a_short_read() {
        let root = tempfile::tempdir().unwrap();
        let dir = File::open(root.path()).unwrap();
        let mut buffer = [0; 64 * 1024];
        let mut total = 0;
        let file = root.path().join("sample.jar");
        for size in [256 * 1024 + 9, 1, 64 * 1024, 77] {
            let bytes = vec![size as u8; size];
            fs::write(&file, &bytes).unwrap();
            let mut expected = Expected {
                size_bytes: size as u64,
                sha512: format!("{:x}", Sha512::digest(&bytes)),
            };
            let before = rustix::fs::stat(&file).unwrap();
            let mut check = |expected: &Expected, until: Instant| {
                hash(
                    &dir,
                    "sample.jar",
                    &before,
                    expected,
                    until,
                    &mut total,
                    &mut buffer,
                )
            };
            assert!(matches!(
                check(&expected, Instant::now()),
                Ok(Status::Unchecked)
            ));
            let until = Instant::now() + Duration::from_secs(5);
            assert!(matches!(check(&expected, until), Ok(Status::Matched)));
            // Simulate EOF before the advertised byte count, even when the
            // available prefix has exactly the expected digest.
            expected.size_bytes += 1;
            assert!(matches!(check(&expected,until), Err(e) if e.code=="conflict"));
        }
    }

    #[test]
    fn same_size_replacement_invalidates_earlier_digest_even_with_stable_parent_stamp() {
        let temp = tempfile::tempdir().unwrap();
        let folder = temp.path().join("mods");
        fs::create_dir(&folder).unwrap();
        let path = folder.join("one.jar");
        fs::write(&path, b"abc").unwrap();
        let old = rustix::fs::stat(&path).unwrap();
        let replacement = folder.join("incoming");
        fs::write(&replacement, b"xyz").unwrap();
        fs::rename(&replacement, &path).unwrap();
        let result = recheck(
            temp.path(),
            &rustix::fs::stat(temp.path()).unwrap(),
            Some(rustix::fs::stat(&folder).unwrap()),
            &[("one.jar", Some(old))],
            &mut [Status::Matched],
            Instant::now() + Duration::from_secs(5),
        );
        assert!(matches!(result, Err(e) if e.code == "conflict"));
    }
}
