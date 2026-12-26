//! Archive evidence only. The installer can keep a same-name indexed
//! download, but copies overrides with replacement. Neither observation
//! tells us which files are on disk or what the running server loaded.
use super::{Changes, File, Files, mod_name, overrides, safe_mod_name};
use serde::Serialize;

fn different(old: &File, new: &File) -> bool {
    // Incomparable hashes alone are not evidence of different bytes.
    // The strict index diff already rejects them unless size or role differs.
    old.file_size != new.file_size || matches!(old.hashes.changed(&new.hashes), Ok(true))
}

pub(super) fn reused_jars<'a>(before: &'a Files, after: &Files) -> Changes<'a> {
    let mut reused = Changes::default();
    for (path, old) in before {
        if mod_name(path).is_some_and(safe_mod_name)
            && after.get(path).is_some_and(|new| different(old, new))
        {
            reused.push(path);
        }
    }
    reused
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) enum Properties {
    Supplied,
    Changed,
    Removed,
    Unavailable,
}

pub(super) fn properties(
    before: &Files,
    after: &Files,
    current: Option<&overrides::Tree>,
    target: Option<&overrides::Tree>,
) -> Option<Properties> {
    const KEY: &str = "server.properties";
    let (Some(current), Some(target)) = (current, target) else {
        return Some(Properties::Unavailable);
    };
    // Case-only aliases are ambiguous on shared filesystems.
    if before
        .keys()
        .chain(after.keys())
        .chain(current.keys())
        .chain(target.keys())
        .any(|path| path != KEY && path.eq_ignore_ascii_case(KEY))
    {
        return Some(Properties::Unavailable);
    }
    // Overrides take precedence over downloads. Across these sources the
    // digests have different formats, so report presence without equality.
    match (current.get(KEY), target.get(KEY)) {
        (Some(old), Some(new)) if old != new => Some(Properties::Changed),
        (_, Some(_)) => Some(Properties::Supplied),
        (Some(_), None) if after.contains_key(KEY) => Some(Properties::Supplied),
        (Some(_), None) => Some(Properties::Removed),
        (None, None) => match (before.get(KEY), after.get(KEY)) {
            (Some(old), Some(new)) if different(old, new) => Some(Properties::Changed),
            (_, Some(_)) => Some(Properties::Supplied),
            (Some(_), None) => Some(Properties::Removed),
            _ => None,
        },
    }
}
