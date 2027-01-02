//! Archive evidence only. The installer can keep a same-name indexed
//! download, but copies overrides with replacement. Neither observation
//! tells us which files are on disk or what the running server loaded.
use super::{Changes, File, Files, mod_name, overrides, safe_mod_name};
use crate::{ArchiveRole, Error, PackCheck, Result};
use serde::Serialize;

// mc-image-helper 1.64.1 NeoForgeInstallerResolver resolves a specific build
// by its number and derives Minecraft from the result. The installer may
// therefore open a world in a different game than the index advertises.
pub(super) fn check_neoforge(game: &str, version: &str, role: ArchiveRole) -> Result<()> {
    if game == "1.20.1" {
        // Uses the legacy Forge artifact with a separate Minecraft prefix.
        return Ok(());
    }

    let (numbers, qualifier) = version
        .split_once('-')
        .map_or((version, None), |(v, q)| (v, Some(q)));
    let parts: Vec<_> = numbers.split('.').take(5).collect();
    if !parts
        .iter()
        .all(|p| !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit()))
    {
        return Ok(());
    }
    let expected = match parts.as_slice() {
        // 21.1.268 -> 1.21.1, 26.1.0.19-beta -> 26.1
        [minor, patch, _] => ("1", *minor, *patch),
        [major, minor, patch, _] => (*major, *minor, *patch),
        _ => return Ok(()),
    };
    if qualifier.is_some_and(|q| !q.eq_ignore_ascii_case("beta")) {
        // The resolver only accepts release and beta artifacts. Alpha
        // prereleases cannot establish which Minecraft version would run.
        return Err(Error::new(
            "service_unavailable",
            "The installer cannot verify this NeoForge build. Choose a release or beta build.",
        )
        .pack_check(PackCheck::Index));
    }
    let (major, minor, patch) = expected;
    let target = [Some(major), Some(minor), (patch != "0").then_some(patch)];
    if game.split('.').ne(target.into_iter().flatten()) {
        return Err(Error {
            incompatible_archive: Some(role),
            ..Error::new(
                "service_unavailable",
                "The NeoForge build in this modpack targets a different Minecraft version. Choose a different release.",
            ).pack_check(PackCheck::Index)
        });
    }
    Ok(())
}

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
