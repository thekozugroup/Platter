//! The installer applies overrides/ first, then server-overrides/ with
//! replacement. Compare exact, server-relative names after that precedence,
//! independently of indexed downloads or any live server exclusion rules.
use super::{Files, archive::Decoder, safe_path};
use platter_zip::Directory;
use rawzip::{CompressionMethod, FileReader, ZipEntry};
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};
use std::time::{Duration, Instant};

const MAX_FILES: usize = 4096;
const MAX_NAMES: usize = 4 * 1024 * 1024;
const MAX_EXPANDED: u64 = 256 * 1024 * 1024;
const TIME_BUDGET: Duration = Duration::from_secs(8);

#[derive(PartialEq)]
pub(super) struct Fingerprint {
    bytes: u64,
    sha256: [u8; 32],
}
pub(super) type Tree = BTreeMap<String, Fingerprint>;

#[derive(Serialize)]
pub(super) struct Totals {
    count: usize,
    bytes: u64,
}

pub(super) fn totals(files: &Tree) -> Totals {
    Totals {
        count: files.len(),
        bytes: files.values().map(|f| f.bytes).sum(),
    }
}

/// None discards the entire optional result. Never present a partial
/// comparison as complete or let it invalidate a checked index.
pub(super) fn read(zip: &Directory, indexed: &Files) -> Option<Tree> {
    let mut decoder = Decoder::new();
    let mut remaining = MAX_EXPANDED;
    collect(zip, indexed, |member, method, deadline| {
        let bytes = member.reader().claim_verifier().uncompressed_size;
        remaining = remaining.checked_sub(bytes)?;
        let mut digest = Sha256::new();
        decoder.visit(member, method, Some(deadline), |part| digest.update(part))?;
        Some(Fingerprint {
            bytes,
            sha256: digest.finalize().into(),
        })
    })
}

/// The disk check only needs to rule out shadowed paths. Check headers,
/// descriptors and file types, but never inflate unrelated bundled content.
pub(super) fn paths(zip: &Directory, indexed: &Files) -> Option<BTreeMap<String, ()>> {
    collect(zip, indexed, |_, _, _| Some(()))
}

fn collect<T>(
    zip: &Directory,
    indexed: &Files,
    mut inspect: impl FnMut(&ZipEntry<'_, FileReader>, CompressionMethod, Instant) -> Option<T>,
) -> Option<BTreeMap<String, T>> {
    let deadline = Instant::now().checked_add(TIME_BUDGET)?;
    let mut names = MAX_NAMES;
    let mut common = BTreeMap::new();
    let mut server = BTreeMap::new();
    let mut directories = BTreeSet::new();
    let mut buffer = vec![0; rawzip::RECOMMENDED_BUFFER_SIZE];
    let mut local = vec![0; rawzip::RECOMMENDED_BUFFER_SIZE];
    let mut entries = zip.entries(&mut buffer);
    while let Some(entry) = entries.next_entry().ok()? {
        if Instant::now() >= deadline {
            return None;
        }
        let raw = entry.file_path().as_bytes();
        let (subpath, specific) = if let Some(rest) = raw.strip_prefix(b"overrides/") {
            (rest, false)
        } else if let Some(rest) = raw.strip_prefix(b"server-overrides/") {
            (rest, true)
        } else {
            continue;
        };
        names = names.checked_sub(raw.len())?;
        let path = std::str::from_utf8(subpath).ok()?;
        let path = path.strip_suffix('/').unwrap_or(path);
        if !(entry.is_dir() && subpath.is_empty()) && !safe_path(path) {
            return None;
        }
        // Charge even shadowed files before applying precedence.
        if !entry.is_dir() && common.len() + server.len() >= MAX_FILES {
            return None;
        }
        let member = zip.member(&entry, &mut local).ok()?;
        let file = inspect(&member, entry.compression_method(), deadline)?;
        if entry.is_dir() {
            directories.insert(path.to_owned());
            continue;
        }
        let layer = if specific { &mut server } else { &mut common };
        if layer.insert(path.to_owned(), file).is_some() {
            return None;
        }
    }

    // append keeps server entries at equal keys, regardless of ZIP order.
    common.append(&mut server);
    for path in directories
        .iter()
        .chain(common.keys())
        .chain(indexed.keys())
    {
        if Instant::now() >= deadline
            || (directories.contains(path)
                && (common.contains_key(path) || indexed.contains_key(path)))
            || path.match_indices('/').any(|(at, _)| {
                common.contains_key(&path[..at]) || indexed.contains_key(&path[..at])
            })
        {
            return None;
        }
    }
    Some(common)
}
