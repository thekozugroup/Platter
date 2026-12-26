//! Inspect one private, flat backup directory. No file payloads, arbitrary
//! paths, recursive walks or authority to modify storage.
use super::observation::{Directory, folder, same};
use super::{CHANGED, DIRECTORY, caller_connected, open_if_present, storage_id};
use crate::{Error, Result};
use rustix::fs::{Dir, Stat};
use serde::{Deserialize, Serialize};
use std::collections::BTreeSet;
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

fn open(root: &Path, id: &str) -> Result<Option<Directory>> {
    let Some(parent) = open_if_present(root, DIRECTORY)? else {
        return Ok(None);
    };
    folder(&parent, id)
}

#[derive(Default)]
struct Scan {
    report: Report,
    observed: Vec<(String, Option<Stat>)>,
}

impl Scan {
    fn check(
        &mut self,
        dir: Option<&Directory>,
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
        let info = dir.map(|d| d.stat(&name)).transpose()?.flatten();
        let reason = if let (Some(directory), Some(stat)) = (dir, info) {
            let regular = directory.regular(&name, &stat)?;
            let bytes = u64::try_from(stat.st_size).ok();
            self.observed.push((name, Some(stat)));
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
        } else {
            if record.is_none() {
                return Err(CHANGED);
            }
            // Missing files and absent .part files matter too. A directory
            // timestamp may not advance on every write on coarse filesystems.
            self.observed.push((name, None));
            if expected.is_none() {
                return Ok(());
            }
            "missing"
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

    fn extra(&mut self, dir: &Directory, known: &BTreeSet<&str>) -> Result<()> {
        let mut extra = 0;
        let mut index: usize = 0;
        for entry in Dir::read_from(&dir.file)? {
            let entry = entry?;
            if matches!(entry.file_name().to_bytes(), b"." | b"..") {
                continue;
            }
            if index.is_multiple_of(64) {
                caller_connected()?;
            }
            if index == MAX_SCAN {
                self.report.complete = false;
                break;
            }
            index += 1;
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

    fn recheck(&self, dir: &Directory) -> Result<()> {
        for (i, (name, before)) in self.observed.iter().enumerate() {
            if i % 64 == 0 {
                caller_connected()?;
            }
            match (before, dir.stat(name).map_err(|_| CHANGED)?) {
                (None, None) => {}
                (Some(old), Some(now)) if same(old, &now) => {}
                _ => return Err(CHANGED),
            }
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
        scan.recheck(directory)?;
    }
    match (dir.as_ref(), open(&root, &server_id)?) {
        (None, None) => {}
        (Some(before), Some(current)) if same(&before.stamp, &current.stamp) => {}
        _ => return Err(CHANGED),
    }
    caller_connected()?;
    Ok(scan.report)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use tempfile::tempdir;

    #[test]
    fn rechecks_missing_final_and_partial_names_and_same_size_replacements() {
        for (partial, existed) in [(false, false), (true, false), (false, true)] {
            let root = tempdir().unwrap();
            let dir = root.path().join("srv_a");
            fs::create_dir(&dir).unwrap();
            let leaf = dir.join(if partial {
                "bak_1.tar.gz.part"
            } else {
                "bak_1.tar.gz"
            });
            if existed {
                fs::write(&leaf, b"old").unwrap();
            }
            let row = Record {
                id: "bak_1".into(),
                completed: true,
                size_bytes: Some(3),
            };
            let folder = open(root.path(), "srv_a")
                .unwrap_or_else(|e| panic!("{}", e.message))
                .unwrap();
            let mut scan = Scan::default();
            scan.check(Some(&folder), &row.id, partial, Some(&row))
                .unwrap_or_else(|e| panic!("{}", e.message));
            assert!(scan.recheck(&folder).is_ok());
            let replacement = dir.join("other");
            fs::write(&replacement, b"new").unwrap();
            fs::rename(replacement, &leaf).unwrap();
            // Independent of directory timestamps: the filesystem can round
            // both changes to the same timestamp on a fast rename.
            assert!(matches!(scan.recheck(&folder), Err(err) if err.code == "conflict"));
        }
    }

    #[test]
    fn listing_limit_counts_real_entries_only() {
        let root = tempdir().unwrap();
        let dir = root.path().join("srv_a");
        fs::create_dir(&dir).unwrap();
        let complete = || {
            read(Options {
                root: root.path().to_owned(),
                server_id: "srv_a".into(),
                records: vec![],
            })
            .unwrap_or_else(|e| panic!("{}", e.message))
            .complete
        };
        for n in 0..MAX_SCAN {
            fs::File::create(dir.join(n.to_string())).unwrap();
        }
        assert!(complete());
        fs::File::create(dir.join("one more")).unwrap();
        assert!(!complete());
    }
}
