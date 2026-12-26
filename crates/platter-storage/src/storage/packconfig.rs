//! Read-only comparison of bundled config overrides. Treat the private plan
//! as untrusted. No caller-specified directory enumeration or content output.
use super::observation::{self, Directory, Hash};
use super::{CHANGED, UNSAFE, caller_connected};
use crate::{Error, Result};
use rustix::fs::{Dev, Stat};
use serde::{Deserialize, Serialize};
use sha2::Sha256;
use std::collections::HashSet;
use std::path::Path;
use std::time::{Duration, Instant};

const SIDE_BYTES: u64 = 256 * 1024 * 1024;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Plan {
    #[serde(deserialize_with = "entries")]
    entries: Vec<Entry>,
    omitted: usize,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Entry {
    path: String,
    #[serde(default, deserialize_with = "side")]
    current: Option<Expected>,
    #[serde(default, deserialize_with = "side")]
    target: Option<Expected>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Expected {
    size: u64,
    sha256: String,
}

// Serde structs accept positional arrays as well as named fields. Keep this
// plan object-only so a positional swap cannot invert current and target.
pub(crate) fn object<'de, T: Deserialize<'de>, D: serde::Deserializer<'de>>(
    d: D,
) -> std::result::Result<T, D::Error> {
    struct Named<T>(std::marker::PhantomData<T>);
    impl<'de, T: Deserialize<'de>> serde::de::Visitor<'de> for Named<T> {
        type Value = T;

        fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
            f.write_str("a config plan object")
        }

        fn visit_map<A: serde::de::MapAccess<'de>>(
            self,
            map: A,
        ) -> std::result::Result<T, A::Error> {
            T::deserialize(serde::de::value::MapAccessDeserializer::new(map))
        }
    }
    d.deserialize_map(Named(std::marker::PhantomData))
}

fn entries<'de, D: serde::Deserializer<'de>>(d: D) -> std::result::Result<Vec<Entry>, D::Error> {
    #[derive(Deserialize)]
    struct Named(#[serde(deserialize_with = "object")] Entry);
    Ok(Vec::<Named>::deserialize(d)?
        .into_iter()
        .map(|row| row.0)
        .collect())
}

// A present fingerprint must be valid. Null must not turn a replacement
// into an apparent addition or removal.
fn side<'de, D: serde::Deserializer<'de>>(d: D) -> std::result::Result<Option<Expected>, D::Error> {
    object(d).map(Some)
}

fn validate(plan: &mut Plan) -> Result<()> {
    if plan.entries.len() > 512 || plan.omitted > 8192 - plan.entries.len() {
        return Err(Error::REQUEST);
    }
    let mut seen = HashSet::new();
    let mut remaining = [SIDE_BYTES; 2];
    for entry in &plan.entries {
        let path = &entry.path;
        if !(path.starts_with("config/") || path.starts_with("defaultconfigs/"))
            || path.len() > 352
            || path.split('/').count() > 16
            || path.split('/').any(|s| {
                s.is_empty()
                    || s.starts_with('.')
                    || s.ends_with('.')
                    || s.len() > 255
                    || s.trim() != s
            })
            || path.chars().any(|c| {
                c.is_control()
                    || matches!(c,
                        '\\' | ':' | '\u{061C}' | '\u{200B}'..='\u{200F}' | '\u{2028}'..='\u{202E}'
                        | '\u{2060}'..='\u{206F}' | '\u{FEFF}'
                    )
            })
            || !seen.insert(path.to_lowercase())
            || (entry.current.is_none() && entry.target.is_none())
        {
            return Err(Error::REQUEST);
        }
        for (budget, side) in remaining.iter_mut().zip([&entry.current, &entry.target]) {
            if let Some(item) = side {
                if item.sha256.len() != 64 || !item.sha256.bytes().all(|b| b.is_ascii_hexdigit()) {
                    return Err(Error::REQUEST);
                }
                *budget = budget.checked_sub(item.size).ok_or(Error::REQUEST)?;
            }
        }
    }
    if seen
        .iter()
        .any(|s| s.match_indices('/').any(|(i, _)| seen.contains(&s[..i])))
    {
        return Err(Error::REQUEST);
    }
    plan.entries.sort_unstable_by(|a, b| a.path.cmp(&b.path));
    Ok(())
}

#[derive(Default, Serialize)]
struct Issues {
    count: usize,
    paths: Vec<String>,
}
impl Issues {
    fn add(&mut self, path: &str) {
        self.count += 1;
        if self.paths.len() < 30 {
            self.paths.push(path.to_owned())
        }
    }
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Report {
    complete: bool,
    hashed_bytes: u64,
    omitted: usize,
    matched_target: usize,
    matched_current: usize,
    pending: usize,
    missing: Issues,
    conflicts: Issues,
    modified: Issues,
    removed_modified: Issues,
    #[serde(rename = "unsafe")]
    unsafe_paths: Issues,
    unchecked: Issues,
}

#[derive(Clone, Copy, PartialEq)]
enum Status {
    Target,
    Current,
    Missing,
    Different,
    Unsafe,
    Unchecked,
}

impl Report {
    fn record(&mut self, entry: &Entry, status: Status) {
        let path = &entry.path;
        match status {
            Status::Target => self.matched_target += 1,
            Status::Current => self.matched_current += 1,
            Status::Missing if entry.current.is_none() => self.pending += 1,
            Status::Missing => self.missing.add(path),
            Status::Different if entry.current.is_none() => self.conflicts.add(path),
            Status::Different if entry.target.is_none() => self.removed_modified.add(path),
            Status::Different => self.modified.add(path),
            Status::Unsafe => self.unsafe_paths.add(path),
            Status::Unchecked => self.unchecked.add(path),
        }
    }
}

// Track each parent identity rather than its timestamps. An unrelated config
// save in the same directory must not invalidate an otherwise stable scan.
#[derive(Default)]
struct Snapshot {
    parents: Vec<(Dev, u64)>,
    info: Option<Stat>,
}

fn identity(info: &Stat) -> (Dev, u64) {
    (info.st_dev, info.st_ino)
}

fn inspect(server: &Directory, path: &str) -> Result<(Snapshot, Option<Directory>)> {
    let (folders, leaf) = path.rsplit_once('/').ok_or(Error::REQUEST)?;
    let mut snapshot = Snapshot::default();
    let mut parent: Option<Directory> = None;
    for component in folders.split('/') {
        let base = parent.as_ref().unwrap_or(server);
        let Some(dir) = observation::folder(&base.file, component)? else {
            return Ok((snapshot, None));
        };
        snapshot.parents.push(identity(&dir.stamp));
        parent = Some(dir);
    }
    let dir = parent.ok_or(Error::REQUEST)?;
    snapshot.info = dir.stat(leaf)?;
    if let Some(info) = &snapshot.info
        && !dir.regular(leaf, info)?
    {
        return Err(UNSAFE);
    }
    Ok((snapshot, Some(dir)))
}

impl Snapshot {
    fn recheck(&self, server: &Directory, path: &str) -> Result<Option<Directory>> {
        let (now, parent) = inspect(server, path).map_err(|_| CHANGED)?;
        if self.parents != now.parents {
            return Err(CHANGED);
        }
        match (&self.info, &now.info) {
            (None, None) => Ok(parent),
            (Some(a), Some(b)) if observation::same(a, b) => Ok(parent),
            _ => Err(CHANGED),
        }
    }
}

impl Entry {
    fn candidates(&self, info: &Stat) -> [Option<&Expected>; 2] {
        [&self.target, &self.current].map(|side| {
            side.as_ref()
                .filter(|v| u64::try_from(info.st_size).ok() == Some(v.size))
        })
    }
}

pub(crate) fn read(root: &Path, mut plan: Plan) -> Result<Report> {
    let until = Instant::now() + Duration::from_secs(12);
    validate(&mut plan)?;
    check(root, &plan, until, until + Duration::from_secs(2))
}

fn check(root: &Path, plan: &Plan, until: Instant, deadline: Instant) -> Result<Report> {
    caller_connected()?;
    let server = observation::server_dir(root)?;
    let mut results = vec![Status::Unchecked; plan.entries.len()];
    let mut observed = Vec::new();
    let mut seen = HashSet::new();
    // Record every name before hashing. Never retain a descriptor per row.
    for (i, entry) in plan.entries.iter().enumerate() {
        caller_connected()?;
        if Instant::now() >= until {
            break;
        }
        let snapshot = match inspect(&server, &entry.path) {
            Ok((s, _)) => s,
            Err(e) if e.code == "bad_request" => {
                results[i] = Status::Unsafe;
                continue;
            }
            Err(e) => return Err(e),
        };
        results[i] = match &snapshot.info {
            None => Status::Missing,
            Some(info) if !seen.insert(identity(info)) => return Err(Error::REQUEST),
            Some(info) if entry.candidates(info).iter().all(Option::is_none) => Status::Different,
            Some(_) => Status::Unchecked,
        };
        observed.push((i, snapshot));
    }

    let mut report = Report {
        omitted: plan.omitted,
        ..Report::default()
    };
    let mut buffer = [0; 64 * 1024];
    for (i, snapshot) in &observed {
        if results[*i] != Status::Unchecked {
            continue;
        }
        caller_connected()?;
        if Instant::now() >= until {
            break;
        }
        let entry = &plan.entries[*i];
        let Some(info) = &snapshot.info else { continue };
        let parent = snapshot.recheck(&server, &entry.path)?.ok_or(CHANGED)?;
        let (_, leaf) = entry.path.rsplit_once('/').ok_or(Error::REQUEST)?;
        let [target, current] = entry.candidates(info);
        // Only read a local file when at least one declared size agrees.
        let size = target.or(current).ok_or(Error::REQUEST)?.size;
        results[*i] = match observation::hash::<Sha256>(
            &parent.file,
            leaf,
            info,
            size,
            until,
            &mut report.hashed_bytes,
            &mut buffer,
        )? {
            Hash::Unchecked => Status::Unchecked,
            Hash::Unsafe => Status::Unsafe,
            Hash::Ready(digest)
                if target.is_some_and(|t| t.sha256.eq_ignore_ascii_case(&digest)) =>
            {
                Status::Target
            }
            Hash::Ready(digest)
                if current.is_some_and(|c| c.sha256.eq_ignore_ascii_case(&digest)) =>
            {
                Status::Current
            }
            Hash::Ready(_) => Status::Different,
        };
    }
    let reopen = || {
        let now = observation::server_dir(root).map_err(|_| CHANGED)?;
        if identity(&server.stamp) != identity(&now.stamp) {
            return Err(CHANGED);
        }
        Ok(now)
    };
    let current = reopen()?;
    for (i, snapshot) in observed {
        caller_connected()?;
        if Instant::now() >= deadline {
            results[i..].fill(Status::Unchecked);
            break;
        }
        snapshot.recheck(&current, &plan.entries[i].path)?;
    }
    reopen()?;
    caller_connected()?;
    for (entry, status) in plan.entries.iter().zip(results) {
        report.record(entry, status)
    }
    report.complete =
        report.omitted == 0 && report.unsafe_paths.count == 0 && report.unchecked.count == 0;
    Ok(report)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use tempfile::TempDir;

    #[test]
    fn scan_and_recheck_deadlines_never_credit_incomplete_work() {
        let root = TempDir::new().unwrap();
        fs::create_dir(root.path().join("config")).unwrap();
        fs::write(root.path().join("config/item"), b"x").unwrap();
        let plan = Plan {
            entries: ["config/item", "config/missing"]
                .map(|path| Entry {
                    path: path.into(),
                    current: Some(Expected {
                        size: 1,
                        sha256: "0".repeat(64),
                    }),
                    target: None,
                })
                .into(),
            omitted: 0,
        };
        let now = Instant::now();
        for (until, bytes) in [(now, 0), (now + Duration::from_secs(2), 1)] {
            let Ok(report) = check(root.path(), &plan, until, now) else {
                panic!("scan failed")
            };
            assert_eq!(report.hashed_bytes, bytes);
            assert_eq!(report.unchecked.count, 2);
            assert_eq!(report.missing.count, 0);
            assert_eq!(report.removed_modified.count, 0);
            assert!(!report.complete);
        }
    }

    #[test]
    fn recheck_detects_missing_paths_parent_changes_and_same_size_replacements() {
        let root = TempDir::new().unwrap();
        let Ok(server) = observation::server_dir(root.path()) else {
            panic!("server open failed")
        };
        let name = "config/nested/value";
        let file = root.path().join(name);
        let parent = file.parent().unwrap();
        let snapshot = || inspect(&server, name).ok().unwrap().0;
        let changed = |old: &Snapshot| {
            assert!(matches!(old.recheck(&server,name),Err(e) if e.code=="conflict"));
        };

        let absent_parent = snapshot();
        fs::create_dir_all(parent).unwrap();
        changed(&absent_parent);

        // The leaf stays absent, but its immediate parent is replaced.
        let empty = snapshot();
        fs::rename(parent, root.path().join("empty")).unwrap();
        fs::create_dir(parent).unwrap();
        changed(&empty);

        let missing = snapshot();
        fs::write(&file, b"old").unwrap();
        changed(&missing);

        let regular = snapshot();
        let sibling = parent.join("sibling");
        fs::write(&sibling, b"new").unwrap();
        assert!(regular.recheck(&server, name).is_ok());
        fs::rename(&sibling, &file).unwrap();
        changed(&regular);

        let before = snapshot();
        let other = root.path().join("other");
        fs::rename(parent, &other).unwrap();
        fs::create_dir(parent).unwrap();
        fs::rename(other.join("value"), &file).unwrap();
        changed(&before);
    }
}
