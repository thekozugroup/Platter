//! Optional name-only inventory. A path absent from the archive might be
//! intentional. Never infer ownership from the name or open the file's data.
use super::{CHANGED, caller_connected, mod_name, observation, reopen};
use crate::Result;
use rustix::fs::{Dir, Stat};
use serde::{Deserialize, Serialize, de};
use std::collections::{HashMap, HashSet, hash_map::Entry};
use std::path::Path;
use std::time::{Duration, Instant};
use unicode_normalization::UnicodeNormalization;

const MAX_OTHER: usize = 4096;
const MAX_CHILDREN: usize = 8192;
pub(super) const BUDGET: Duration = Duration::from_secs(2);

#[derive(Default)]
pub(crate) struct Inventory(Option<Vec<String>>);

// Missing disables enumeration. A present value must be an array. Bound
// both count and encoded bytes before any filesystem access.
impl<'de> Deserialize<'de> for Inventory {
    fn deserialize<D: de::Deserializer<'de>>(d: D) -> std::result::Result<Self, D::Error> {
        struct Names;
        impl<'de> de::Visitor<'de> for Names {
            type Value = Inventory;
            fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
                f.write_str("a list of declared direct mod JAR names")
            }
            fn visit_seq<A: de::SeqAccess<'de>>(
                self,
                mut seq: A,
            ) -> std::result::Result<Inventory, A::Error> {
                let mut paths = Vec::new();
                while let Some(path) = seq.next_element::<String>()? {
                    if paths.len() >= MAX_OTHER || mod_name(&path).is_err() {
                        return Err(de::Error::custom("invalid inventory path or count"));
                    }
                    paths.push(path);
                }
                if serde_json::to_vec(&paths).map_err(de::Error::custom)?.len() > 512 * 1024 {
                    return Err(de::Error::custom("oversize inventory"));
                }
                Ok(Inventory(Some(paths)))
            }
        }
        d.deserialize_seq(Names)
    }
}

#[derive(Serialize)]
pub(super) struct Report {
    count: usize,
    paths: Vec<String>,
    complete: bool,
}

// Match the API's NFC and lowercase comparison. Normalize only validated
// names (<=255 bytes). Always use the original spelling with the OS.
fn key(name: &str) -> String {
    if name.is_ascii() {
        return name.to_ascii_lowercase();
    }
    name.nfc().collect::<String>().to_lowercase()
}

fn check_budget(deadline: Instant) -> Result<()> {
    caller_connected()?;
    if Instant::now() >= deadline {
        return Err(CHANGED);
    }
    Ok(())
}

impl Inventory {
    pub(super) fn requested(&self) -> bool {
        self.0.is_some()
    }

    pub(super) fn scan(
        self,
        root: &Path,
        server: &Stat,
        directory: Option<&observation::Directory>,
        required: &[&str],
    ) -> Result<Report> {
        let deadline = Instant::now() + BUDGET;
        let mut known = HashSet::new();
        let other = self.0.ok_or(CHANGED)?;
        let names = other.iter().map(|path| &path["mods/".len()..]);
        for (i, name) in required.iter().copied().chain(names).enumerate() {
            if i.is_multiple_of(64) {
                check_budget(deadline)?;
            }
            if !known.insert(key(name)) {
                return Err(CHANGED);
            }
        }
        let mut report = Report {
            count: 0,
            paths: Vec::new(),
            complete: true,
        };
        let Some(dir) = directory else {
            reopen(root, server, None)?;
            check_budget(deadline)?;
            return Ok(report);
        };
        // A collision invalidates both spellings, even on case-sensitive
        // filesystems. Keep checking the remaining unambiguous names.
        let mut candidates = HashMap::new();
        let mut examined = 0;
        for row in Dir::read_from(&dir.file)? {
            let row = row?;
            let raw = row.file_name().to_bytes();
            if matches!(raw, b"." | b"..") {
                continue;
            }
            check_budget(deadline)?;
            examined += 1;
            // An unvisited alias could affect even the first 30 names.
            if examined > MAX_CHILDREN {
                return Err(CHANGED);
            }
            if raw.len() < 4 || !raw[raw.len() - 4..].eq_ignore_ascii_case(b".jar") {
                continue;
            }
            let Ok(name) = row.file_name().to_str() else {
                report.complete = false;
                continue;
            };
            let path = format!("mods/{name}");
            if mod_name(&path).is_err() {
                report.complete = false;
                continue;
            }
            let slot = match candidates.entry(key(name)) {
                Entry::Occupied(mut slot) => {
                    report.complete = false;
                    slot.insert(None);
                    continue;
                }
                Entry::Vacant(slot) => slot,
            };
            let info = dir.stat(name)?.ok_or(CHANGED)?;
            if !dir.regular(name, &info)? {
                report.complete = false;
                slot.insert(None);
                continue;
            }
            let extra = !known.contains(slot.key());
            slot.insert(extra.then_some((path, info)));
        }
        let current = reopen(root, server, Some(dir.stamp))?.ok_or(CHANGED)?;
        for (path, before) in candidates.into_values().flatten() {
            check_budget(deadline)?;
            let name = &path["mods/".len()..];
            let after = current.stat(name)?.ok_or(CHANGED)?;
            if !observation::same(&before, &after) || !current.regular(name, &after)? {
                return Err(CHANGED);
            }
            report.paths.push(path);
        }
        reopen(root, server, Some(dir.stamp))?;
        report.paths.sort_unstable();
        report.count = report.paths.len();
        report.paths.truncate(30);
        check_budget(deadline)?;
        Ok(report)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_timeout_or_directory_swap_is_not_an_empty_scan() {
        assert!(check_budget(Instant::now()).is_err());
        let root = tempfile::tempdir().unwrap();
        let dir = root.path().join("mods");
        std::fs::create_dir(&dir).unwrap();
        let server =
            observation::server_dir(root.path()).unwrap_or_else(|e| panic!("{}", e.message));
        let initial =
            observation::folder(&server.file, "mods").unwrap_or_else(|e| panic!("{}", e.message));
        std::fs::rename(&dir, root.path().join("original")).unwrap();
        std::fs::create_dir(&dir).unwrap();
        let inventory = Inventory(Some(vec![]));
        assert!(
            inventory
                .scan(root.path(), &server.stamp, initial.as_ref(), &[])
                .is_err()
        );
    }
}
