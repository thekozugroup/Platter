//! Private required-jars protocol. The API resolves the saved release ID to
//! its archive and sends {size,sha512,gameVersion,loader}, newline, exactly
//! size bytes, EOF. The index's author-defined versionId is not a release ID.
//! Only the storage worker needs these fingerprints. This process does not
//! access the server, fetch dependencies, extract files or run game code.
use super::{
    INVALID_INDEX, Metadata, Side, archive, overrides, parse_index, read_header, valid_digest,
};
use crate::{Error, Result, success_limited};
use serde::Serialize;
use std::collections::BTreeMap;
use std::io::BufRead;

const MAX_FILES: usize = 2048;
const MAX_JAR: u64 = 256 * 1024 * 1024;
const MAX_TOTAL: u64 = 4 * 1024 * 1024 * 1024;
const TOO_LARGE: Error = Error::new(
    "service_unavailable",
    "This pack exceeds the verification limit of 2,048 required mod JARs or 4 GiB.",
)
.pack_check(crate::PackCheck::Limits);
const BAD_OVERRIDES: Error = Error::new(
    "service_unavailable",
    "The bundled files cannot be checked safely for replacements of indexed mods.",
)
.pack_check(crate::PackCheck::Overrides);

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Expected {
    size_bytes: u64,
    sha512: String,
}

#[derive(Serialize)]
struct Entry {
    path: String,
    expected: Expected,
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct Excluded {
    optional: usize,
    client_only: usize,
    other: usize,
    unverifiable: usize,
    overridden: usize,
}

#[derive(Default, Serialize)]
struct Plan {
    entries: Vec<Entry>,
    bytes: u64,
    excluded: Excluded,
}

fn mod_name(path: &str) -> Option<&str> {
    let name = path.strip_prefix("mods/")?;
    let (_, ext) = name.rsplit_once('.')?;
    (!name.contains('/') && ext.eq_ignore_ascii_case("jar")).then_some(name)
}

pub fn required_jars(mut input: impl BufRead) -> Result<Vec<u8>> {
    let metadata: Metadata = read_header(&mut input)?;
    if !metadata.valid() {
        return Err(Error::INVALID);
    }
    let zip = archive::receive(&mut input, &metadata)?;
    if !input.fill_buf().map_err(|_| Error::INVALID)?.is_empty() {
        return Err(Error::INVALID);
    }
    let pack = parse_index(&zip, &metadata)?;
    let bundled = overrides::paths(&zip, &pack.files).ok_or(BAD_OVERRIDES)?;

    // An exact overlay displaces the indexed bytes. Different spellings
    // may alias on a case-insensitive volume. Never choose between them.
    let mut names = BTreeMap::new();
    for path in pack.files.keys().chain(bundled.keys()) {
        let key = path.to_lowercase();
        if mod_name(&key).is_some() && names.insert(key, path).is_some_and(|other| other != path) {
            return Err(INVALID_INDEX);
        }
    }

    let mut plan = Plan::default();
    for (path, file) in pack.files {
        let excluded = &mut plan.excluded;
        let Some(name) = mod_name(&path) else {
            excluded.other += 1;
            continue;
        };
        match file.env.server {
            Side::Unsupported => excluded.client_only += 1,
            Side::Optional => excluded.optional += 1,
            Side::Required if bundled.contains_key(&path) => excluded.overridden += 1,
            Side::Required => {
                let Some(hash) = file.hashes.sha512.filter(|value| valid_digest(value, 128)) else {
                    excluded.unverifiable += 1;
                    continue;
                };
                if name.starts_with('.')
                    || name.len() > 255
                    || name.encode_utf16().count() > 200
                    || !(1..=MAX_JAR).contains(&file.file_size)
                {
                    excluded.unverifiable += 1;
                    continue;
                }
                plan.bytes += file.file_size;
                if plan.entries.len() >= MAX_FILES || plan.bytes > MAX_TOTAL {
                    return Err(TOO_LARGE);
                }
                plan.entries.push(Entry {
                    path,
                    expected: Expected {
                        size_bytes: file.file_size,
                        sha512: hash.to_ascii_lowercase(),
                    },
                });
            }
        }
    }

    // Empty entries mean there is nothing we can check, never a clean bill
    // of health. Every row contributes to one exclusion count or one entry.
    success_limited(plan, 2 * 1024 * 1024)
}
