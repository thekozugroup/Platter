//! Private, bounded description of the effective bundled server configs.
//! Both layers were already streamed and checked by the override reader.
//! No filesystem access, dependency downloads, or caller-supplied paths.
use super::overrides::{Fingerprint, Tree};
use serde::Serialize;
use std::collections::{BTreeSet, HashSet};

#[derive(Serialize)]
pub(super) struct Plan<'a> {
    entries: Vec<Entry<'a>>,
    omitted: usize,
}

#[derive(Serialize)]
struct Entry<'a> {
    path: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    current: Option<Expected>,
    #[serde(skip_serializing_if = "Option::is_none")]
    target: Option<Expected>,
}

#[derive(Serialize)]
struct Expected {
    size: u64,
    sha256: String,
}

impl From<&Fingerprint> for Expected {
    fn from(value: &Fingerprint) -> Self {
        use std::fmt::Write;
        let mut sha256 = String::with_capacity(64);
        for byte in value.sha256 {
            let _ = write!(sha256, "{byte:02x}");
        }
        Self {
            size: value.bytes,
            sha256,
        }
    }
}

fn in_scope(path: &str) -> bool {
    path.starts_with("config/") || path.starts_with("defaultconfigs/")
}

// Paths have already passed safe_path in each archive. Reconcile both
// trees before taking the first page, so a late alias cannot slip through.
pub(super) fn plan<'a>(current: &'a Tree, target: &'a Tree) -> Option<Plan<'a>> {
    let paths: BTreeSet<&str> = current
        .keys()
        .chain(target.keys())
        .map(String::as_str)
        .collect();
    let mut names = BTreeSet::new();
    let mut ambiguous = HashSet::new();
    for path in &paths {
        let name = path.to_lowercase();
        if !names.insert(name.clone()) {
            ambiguous.insert(name);
        }
    }
    let collides = |path: &str| {
        let name = path.to_lowercase();
        let prefix = format!("{name}/");
        ambiguous.contains(&name)
            || name
                .match_indices('/')
                .any(|(i, _)| names.contains(&name[..i]))
            || names
                .range(prefix.clone()..)
                .next()
                .is_some_and(|s| s.starts_with(&prefix))
    };
    let mut entries = Vec::new();
    let mut omitted = 0;
    for path in paths.into_iter().filter(|p| in_scope(p)) {
        // Even if every byte needs JSON quoting, 512 entries plus two
        // fingerprints per entry fit the private 512 KiB plan budget.
        if entries.len() == 512
            || path.len() > 352
            || path.split('/').count() > 16
            || path
                .split('/')
                .any(|part| part.starts_with('.') || part.len() > 255)
            || collides(path)
        {
            omitted += 1;
            continue;
        }
        entries.push(Entry {
            path,
            current: current.get(path).map(Expected::from),
            target: target.get(path).map(Expected::from),
        });
    }
    let plan = Plan { entries, omitted };
    (serde_json::to_vec(&plan).ok()?.len() <= 512 * 1024).then_some(plan)
}
