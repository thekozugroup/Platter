//! platter-modpacks compare reads one JSON header line (≤4 KiB including
//! newline), then exactly current.size and target.size bytes, then EOF.
//! It compares declared server files only. Overrides, client-only files,
//! dependency URLs and metadata outside the index are never returned.
mod archive;

use crate::catalog::{List, MAX_SAFE_INTEGER, valid_digest, valid_game, valid_loader};
use crate::{Error, Result, success, upstream};
use serde::{Deserialize, Deserializer, Serialize, de::DeserializeOwned};
use serde_json::value::RawValue;
use std::collections::BTreeMap;
use std::io::{BufRead, Read};

const MAX_ARCHIVE: u64 = 256 * 1024 * 1024;
const INVALID_INDEX: Error = Error::new(
    "service_unavailable",
    "The modpack index is invalid, ambiguous or too large to compare.",
);

// Derived serde structs also accept positional arrays. Require JSON objects
// on this boundary while permitting extra fields in the Modrinth format.
fn object<'de, T: DeserializeOwned, D: Deserializer<'de>>(
    d: D,
) -> std::result::Result<T, D::Error> {
    let raw = <&RawValue>::deserialize(d)?;
    upstream(Some(raw)).map_err(|_| serde::de::Error::custom("expected an object"))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Header {
    #[serde(deserialize_with = "object")]
    current: Metadata,
    #[serde(deserialize_with = "object")]
    target: Metadata,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Metadata {
    size: u64,
    sha512: String,
    game_version: String,
    loader: String,
}

impl Metadata {
    fn valid(&self) -> bool {
        (1..=MAX_ARCHIVE).contains(&self.size)
            && valid_digest(&self.sha512, 128)
            && valid_game(&self.game_version)
            && valid_loader(&self.loader)
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Index<'a> {
    format_version: u32,
    game: String,
    #[serde(deserialize_with = "object")]
    dependencies: Dependencies,
    #[serde(borrow)]
    files: List<&'a RawValue, 8192>,
}

#[derive(Deserialize)]
#[serde(rename_all = "kebab-case")]
struct Dependencies {
    minecraft: String,
    fabric_loader: Option<String>,
    quilt_loader: Option<String>,
    forge: Option<String>,
    neoforge: Option<String>,
}

impl Dependencies {
    fn matches(self, meta: &Metadata) -> bool {
        let loaders = [
            ("fabric", self.fabric_loader),
            ("quilt", self.quilt_loader),
            ("forge", self.forge),
            ("neoforge", self.neoforge),
        ];
        self.minecraft == meta.game_version
            && loaders.into_iter().all(|(loader, version)| match version {
                Some(v) => {
                    loader == meta.loader
                        && !v.trim().is_empty()
                        && !v.chars().any(char::is_control)
                }
                None => loader != meta.loader,
            })
    }
}

#[derive(Deserialize, PartialEq, Default)]
#[serde(rename_all = "lowercase")]
enum Side {
    #[default]
    Required,
    Optional,
    Unsupported,
}

// Derived enum deserializers can also accept {"unsupported": null}.
// A malformed field must never hide a server file from the comparison.
fn server_side<'de, D: Deserializer<'de>>(d: D) -> std::result::Result<Side, D::Error> {
    use serde::de::IntoDeserializer;
    Side::deserialize(String::deserialize(d)?.into_deserializer())
}

#[derive(Deserialize, Default)]
struct Environment {
    #[serde(default, deserialize_with = "server_side")]
    server: Side,
}

#[derive(Deserialize)]
struct Hashes {
    sha512: Option<String>,
    sha1: Option<String>,
}

impl Hashes {
    fn valid(&self) -> bool {
        (self.sha512.is_some() || self.sha1.is_some())
            && self.sha512.as_ref().is_none_or(|v| valid_digest(v, 128))
            && self.sha1.as_ref().is_none_or(|v| valid_digest(v, 40))
    }

    fn changed(&self, other: &Self) -> Result<bool> {
        let sha512 = self.sha512.as_ref().zip(other.sha512.as_ref());
        let sha1 = self.sha1.as_ref().zip(other.sha1.as_ref());
        if sha512.is_none() && sha1.is_none() {
            return Err(INVALID_INDEX);
        }
        Ok([sha512, sha1]
            .into_iter()
            .flatten()
            .any(|(a, b)| !a.eq_ignore_ascii_case(b)))
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct File {
    path: String,
    file_size: u64,
    #[serde(deserialize_with = "object")]
    hashes: Hashes,
    #[serde(default, deserialize_with = "object")]
    env: Environment,
}

fn safe_path(path: &str) -> bool {
    path.chars().count() <= 512
        && !path.chars().any(|c| {
            c.is_control()
                || matches!(c,
                    '\\' | ':' | '\u{061C}' | '\u{200B}'..='\u{200F}' | '\u{2028}'..='\u{202E}'
                    | '\u{2060}'..='\u{206F}' | '\u{FEFF}'
                )
        })
        && path
            .split('/')
            .all(|part| !part.is_empty() && part.trim() == part && !part.ends_with('.'))
}

#[derive(Default, Serialize)]
struct Summary {
    required: usize,
    optional: usize,
    bytes: u64,
}

type Files = BTreeMap<String, File>;

fn files(input: &mut impl Read, meta: &Metadata) -> Result<(Summary, Files)> {
    let bytes = archive::read_index(input, meta)?;
    if bytes.iter().find(|b| !b.is_ascii_whitespace()) != Some(&b'{') {
        return Err(INVALID_INDEX);
    }
    let index: Index = serde_json::from_slice(&bytes).map_err(|_| INVALID_INDEX)?;
    if index.format_version != 1 || index.game != "minecraft" || !index.dependencies.matches(meta) {
        return Err(INVALID_INDEX);
    }

    let mut summary = Summary::default();
    let mut files = Files::new();
    for row in index.files.0 {
        let mut file: File = upstream(Some(row)).map_err(|_| INVALID_INDEX)?;
        let path = std::mem::take(&mut file.path);
        if !safe_path(&path) || !file.hashes.valid() || file.file_size > MAX_SAFE_INTEGER {
            return Err(INVALID_INDEX);
        }
        if file.env.server != Side::Unsupported {
            if file.env.server == Side::Required {
                summary.required += 1;
            } else {
                summary.optional += 1;
            }
            summary.bytes += file.file_size;
            if summary.bytes > MAX_SAFE_INTEGER || summary.required + summary.optional > 4096 {
                return Err(INVALID_INDEX);
            }
        }
        if files.insert(path, file).is_some() {
            return Err(INVALID_INDEX);
        }
    }
    // A path cannot be both a file and another file's directory.
    for path in files.keys() {
        if path
            .match_indices('/')
            .any(|(i, _)| files.contains_key(&path[..i]))
        {
            return Err(INVALID_INDEX);
        }
    }
    files.retain(|_, file| file.env.server != Side::Unsupported);
    Ok((summary, files))
}

#[derive(Default, Serialize)]
struct Changes<'a> {
    count: usize,
    paths: Vec<&'a str>,
}

impl<'a> Changes<'a> {
    fn push(&mut self, path: &'a str) {
        self.count += 1;
        if self.paths.len() < 30 {
            self.paths.push(path);
        }
    }
}

#[derive(Serialize)]
struct Comparison<'a> {
    current: Summary,
    target: Summary,
    added: Changes<'a>,
    removed: Changes<'a>,
    changed: Changes<'a>,
    unchanged: usize,
}

pub fn run(mut input: impl BufRead) -> Result<Vec<u8>> {
    let mut line = Vec::new();
    input
        .by_ref()
        .take(4096)
        .read_until(b'\n', &mut line)
        .map_err(|_| Error::INVALID)?;
    if !line.ends_with(b"\n") || line.first() != Some(&b'{') {
        return Err(Error::INVALID);
    }
    let header: Header = serde_json::from_slice(&line).map_err(|_| Error::INVALID)?;
    if !header.current.valid() || !header.target.valid() {
        return Err(Error::INVALID);
    }
    let (current, before) = files(&mut input, &header.current)?;
    let (target, after) = files(&mut input, &header.target)?;
    if !input.fill_buf().map_err(|_| Error::INVALID)?.is_empty() {
        return Err(Error::INVALID);
    }
    let mut added = Changes::default();
    let mut changed = Changes::default();
    let mut removed = Changes::default();
    let mut unchanged = 0;
    for (path, old) in &before {
        let Some(new) = after.get(path) else {
            removed.push(path);
            continue;
        };
        if old.file_size != new.file_size
            || old.env.server != new.env.server
            || old.hashes.changed(&new.hashes)?
        {
            changed.push(path);
        } else {
            unchanged += 1;
        }
    }
    for path in after.keys() {
        if !before.contains_key(path) {
            added.push(path);
        }
    }
    success(Comparison {
        current,
        target,
        added,
        removed,
        changed,
        unchanged,
    })
}
