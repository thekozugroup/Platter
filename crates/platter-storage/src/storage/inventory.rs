//! Inspect one private, flat backup directory. No file payloads, arbitrary
//! paths, recursive walks or authority to modify storage.
use super::{CHANGED, DIRECTORY, UNSAFE, caller_connected, open_if_present, storage_id, teardown};
use crate::{Error, Result};
use rustix::fs::{self, AtFlags, Dir, FileType, Stat};
use rustix::io::Errno;
use serde::{Deserialize, Serialize};
use std::collections::BTreeSet;
use std::ffi::CString;
use std::fs::File;
use std::os::fd::AsFd;
use std::path::{Path, PathBuf};

// Normal installations have at most 50 rows. Bound work for older databases
// and directories full of unrelated entries independently of the report size.
const MAX_RECORDS: usize = 256;
const MAX_SCAN: usize = 4096;
const MAX_EXTRA: usize = 512;
const MAX_ISSUES: usize = 128;
const MAX_SAFE: u64 = (1 << 53) - 1;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Options {
    root: PathBuf,
    server_id: String,
    records: Vec<Record>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Record {
    id: String,
    completed: bool,
    size_bytes: Option<u64>,
}

#[derive(Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Report {
    complete: bool,
    checked_backups: usize,
    recognized_files: usize,
    issues: Vec<Issue>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Issue {
    backup_id: String,
    file: &'static str,
    reason: &'static str,
    size_bytes: Option<u64>,
    expected_size_bytes: Option<u64>,
}

fn same(a: &Stat, b: &Stat) -> bool {
    a.st_dev == b.st_dev
        && a.st_ino == b.st_ino
        && a.st_size == b.st_size
        && a.st_ctime == b.st_ctime
        && a.st_ctime_nsec == b.st_ctime_nsec
        && a.st_mtime == b.st_mtime
        && a.st_mtime_nsec == b.st_mtime_nsec
}

fn open(root: &Path, id: &str) -> Result<Option<File>> {
    let Some(parent) = open_if_present(root, DIRECTORY)? else {
        return Ok(None);
    };
    let info = match fs::statat(&parent, id, AtFlags::SYMLINK_NOFOLLOW) {
        Err(Errno::NOENT) => return Ok(None),
        other => other?,
    };
    if FileType::from_raw_mode(info.st_mode) != FileType::Directory
        || info.st_dev != fs::fstat(&parent)?.st_dev
    {
        return Err(UNSAFE);
    }
    let id = CString::new(id).map_err(|_| Error::REQUEST)?;
    let fd = teardown::checked_open(parent.as_fd(), &id, DIRECTORY).map_err(|_| UNSAFE)?;
    if !same(&info, &fs::fstat(&fd)?) {
        return Err(CHANGED);
    }
    Ok(Some(fd.into()))
}

fn regular(dir: &File, name: &str, stat: &Stat) -> Result<bool> {
    if FileType::from_raw_mode(stat.st_mode) != FileType::RegularFile
        || stat.st_nlink != 1
        || stat.st_dev != fs::fstat(dir)?.st_dev
    {
        return Ok(false);
    }
    // statat alone cannot distinguish a bind mount of a file on the same
    // device. O_PATH never opens its contents, even if the type changes.
    #[cfg(target_os = "linux")]
    {
        use fs::OFlags;
        let name = CString::new(name).map_err(|_| Error::REQUEST)?;
        let flags = OFlags::PATH | OFlags::NOFOLLOW | OFlags::CLOEXEC;
        let Ok(fd) = teardown::checked_open(dir.as_fd(), &name, flags) else {
            return Ok(false);
        };
        if !same(stat, &fs::fstat(&fd)?) {
            return Err(CHANGED);
        }
    }
    #[cfg(target_os = "macos")]
    let _ = name;
    Ok(true)
}

#[derive(Default)]
struct Scan {
    report: Report,
    observed: Vec<(String, Stat)>,
}

impl Scan {
    fn check(
        &mut self,
        dir: Option<&File>,
        id: &str,
        partial: bool,
        record: Option<&Record>,
    ) -> Result<()> {
        let expected = record.filter(|r| r.completed && !partial);
        let size = expected.and_then(|r| r.size_bytes);
        let mut actual = None;
        let name = if partial {
            format!("{id}.tar.gz.part")
        } else {
            format!("{id}.tar.gz")
        };
        let info = match dir.map(|d| fs::statat(d, name.as_str(), AtFlags::SYMLINK_NOFOLLOW)) {
            Some(Ok(info)) => Some(info),
            Some(Err(Errno::NOENT)) | None => None,
            Some(Err(error)) => return Err(error.into()),
        };
        let reason = if let (Some(directory), Some(stat)) = (dir, info) {
            let regular = regular(directory, &name, &stat)?;
            let bytes = u64::try_from(stat.st_size).ok();
            self.observed.push((name, stat));
            if !regular {
                "unsafe"
            } else {
                self.report.recognized_files += 1;
                actual = bytes.filter(|n| *n <= MAX_SAFE);
                if actual.is_none() {
                    self.report.complete = false;
                }
                if partial {
                    "partial"
                } else if record.is_none() {
                    "untracked"
                } else if expected.is_none() {
                    "unconfirmed"
                } else if size.is_some() && size != bytes {
                    "size_mismatch"
                } else {
                    return Ok(());
                }
            }
        } else if expected.is_some() {
            "missing"
        } else if record.is_none() {
            return Err(CHANGED);
        } else {
            return Ok(());
        };
        if self.report.issues.len() < MAX_ISSUES {
            self.report.issues.push(Issue {
                backup_id: id.to_owned(),
                file: if partial { "partial" } else { "archive" },
                reason,
                size_bytes: actual,
                expected_size_bytes: size,
            });
        } else {
            self.report.complete = false;
        }
        Ok(())
    }

    fn extra(&mut self, dir: &File, known: &BTreeSet<&str>) -> Result<()> {
        let mut extra = 0;
        for (index, entry) in Dir::read_from(dir)?.enumerate() {
            if index % 64 == 0 {
                caller_connected()?;
            }
            if index == MAX_SCAN {
                self.report.complete = false;
                break;
            }
            let entry = entry?;
            let Ok(name) = entry.file_name().to_str() else {
                continue;
            };
            let partial = name.ends_with(".part");
            let Some(id) = name.strip_suffix(if partial { ".tar.gz.part" } else { ".tar.gz" })
            else {
                continue;
            };
            if !storage_id(id, "bak_") || known.contains(id) {
                continue;
            }
            if extra == MAX_EXTRA {
                self.report.complete = false;
                break;
            }
            self.check(Some(dir), id, partial, None)?;
            extra += 1;
        }
        Ok(())
    }
}

pub(crate) fn read(options: Options) -> Result<Report> {
    let Options {
        root,
        server_id,
        records,
    } = options;
    if !storage_id(&server_id, "srv_") || records.len() > MAX_RECORDS {
        return Err(Error::REQUEST);
    }
    let mut known = BTreeSet::new();
    for record in &records {
        if !storage_id(&record.id, "bak_")
            || record.size_bytes.is_some_and(|n| n > MAX_SAFE)
            || !known.insert(record.id.as_str())
        {
            return Err(Error::REQUEST);
        }
    }

    caller_connected()?;
    let dir = open(&root, &server_id)?;
    let initial = dir.as_ref().map(fs::fstat).transpose()?;
    let mut scan = Scan::default();
    scan.report.complete = true;
    // Direct lookups for known records first. A truncated directory listing
    // can never make a complete archive look missing.
    for row in &records {
        caller_connected()?;
        if row.completed {
            scan.report.checked_backups += 1;
        }
        scan.check(dir.as_ref(), &row.id, false, Some(row))?;
        scan.check(dir.as_ref(), &row.id, true, Some(row))?;
    }
    if let Some(directory) = &dir {
        scan.extra(directory, &known)?;
        // Catch in-place changes that do not update the directory timestamp.
        for (i, (name, stat)) in scan.observed.iter().enumerate() {
            if i % 64 == 0 {
                caller_connected()?;
            }
            let now = fs::statat(directory, name.as_str(), AtFlags::SYMLINK_NOFOLLOW)
                .map_err(|_| CHANGED)?;
            if !same(stat, &now) {
                return Err(CHANGED);
            }
        }
    }
    match (initial, open(&root, &server_id)?) {
        (None, None) => {}
        (Some(before), Some(current)) if same(&before, &fs::fstat(&current)?) => {}
        _ => return Err(CHANGED),
    }
    caller_connected()?;
    Ok(scan.report)
}
