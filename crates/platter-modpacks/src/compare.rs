//! platter-modpacks compare reads one JSON header line (≤4 KiB including
//! newline), then exactly current.size and target.size bytes, then EOF.
//! By default only declared server files are compared. A caller may set
//! includeOverrides=true for loader versions and a separate comparison
//! of embedded server files. A null comparison means unavailable, while
//! zero counts mean both trees were checked. No payloads or download links
//! are returned and no archive member is extracted.
//! includeConfigPlan=true additionally requires includeOverrides. Only
//! this private mode includes bundled config fingerprints for a separate
//! read-only storage check. Never forward configPlan to a client.
mod archive;
mod config;
mod installer;
mod overrides;
mod required;

pub use required::required_jars;

use crate::catalog::{List, MAX_SAFE_INTEGER, valid_digest, valid_game, valid_loader};
use crate::{ArchiveRole, Error, Result, success, upstream};
use serde::{Deserialize, Deserializer, Serialize, de::DeserializeOwned};
use serde_json::value::RawValue;
use std::collections::BTreeMap;
use std::io::{BufRead, Read};

const MAX_PUBLIC_COMPARE: usize = 512 * 1024;
const MAX_ARCHIVE: u64 = 256 * 1024 * 1024;
const INVALID_INDEX: Error = Error::new(
    "service_unavailable",
    "The modpack index is invalid, ambiguous or too large to compare.",
)
.pack_check(crate::PackCheck::Index);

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
    #[serde(default, rename = "includeOverrides")]
    include_overrides: bool,
    #[serde(default, rename = "includeConfigPlan")]
    include_config_plan: bool,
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
    // Only required-jars may opt into the private inventory. A present
    // flag must be a boolean, never null.
    #[serde(default, deserialize_with = "inventory_flag")]
    include_extra_jars: Option<bool>,
}

fn inventory_flag<'de, D: Deserializer<'de>>(d: D) -> std::result::Result<Option<bool>, D::Error> {
    bool::deserialize(d).map(Some)
}

impl Metadata {
    fn valid(&self) -> bool {
        (1..=MAX_ARCHIVE).contains(&self.size)
            && valid_digest(&self.sha512, 128)
            && valid_game(&self.game_version)
            && valid_loader(&self.loader)
            && self.include_extra_jars.is_none()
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
    fn loader_version(self, meta: &Metadata, role: ArchiveRole) -> Result<Option<String>> {
        let loaders = [
            ("fabric", self.fabric_loader),
            ("quilt", self.quilt_loader),
            ("forge", self.forge),
            ("neoforge", self.neoforge),
        ];
        let mut declared = loaders.into_iter().filter_map(|(name, v)| Some((name, v?)));
        let (name, version) = declared.next().ok_or(INVALID_INDEX)?;
        if self.minecraft != meta.game_version
            || name != meta.loader
            || declared.next().is_some()
            || version.trim().is_empty()
            || version.chars().any(char::is_control)
        {
            return Err(INVALID_INDEX);
        }
        if name == "neoforge" {
            installer::check_neoforge(&self.minecraft, &version, role)?;
        }
        // Preserve the existing binding check even for labels that cannot
        // be safely displayed as versions, e.g. a URL supplied in the index.
        let display = version.len() <= 128
            && version.bytes().any(|c| c.is_ascii_digit())
            && version
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || b"_.+-".contains(&c));
        Ok(display.then_some(version))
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

#[derive(Deserialize, Default)]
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
    #[serde(default, deserialize_with = "object")]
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

struct Pack {
    summary: Summary,
    files: Files,
    loader_version: Option<String>,
}

// Validate the complete index before choosing a subset.
// A preview or comparison needs a valid hash on every row. The optional
// disk check instead counts unsupported hashes and never emits them.
fn parse_index(zip: &platter_zip::Directory, meta: &Metadata, role: ArchiveRole) -> Result<Pack> {
    let bytes = archive::read_index(zip)?;
    if bytes.iter().find(|b| !b.is_ascii_whitespace()) != Some(&b'{') {
        return Err(INVALID_INDEX);
    }
    let index: Index = serde_json::from_slice(&bytes).map_err(|_| INVALID_INDEX)?;
    if index.format_version != 1 || index.game != "minecraft" {
        return Err(INVALID_INDEX);
    }

    let loader_version = index.dependencies.loader_version(meta, role)?;
    let mut summary = Summary::default();
    let mut files = Files::new();
    for row in index.files.0 {
        let mut file: File = upstream(Some(row)).map_err(|_| INVALID_INDEX)?;
        let path = std::mem::take(&mut file.path);
        if !safe_path(&path) || file.file_size > MAX_SAFE_INTEGER {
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
    Ok(Pack {
        summary,
        files,
        loader_version,
    })
}

// Previews and comparisons use the same strict index policy. Only
// required-jars supports reporting rows with missing hashes separately.
fn retain_server_files(pack: &mut Pack) -> Result<usize> {
    if pack.files.values().any(|file| !file.hashes.valid()) {
        return Err(INVALID_INDEX);
    }
    let indexed = pack.files.len();
    pack.files
        .retain(|_, file| file.env.server != Side::Unsupported);
    Ok(indexed - pack.files.len())
}

fn files(
    input: &mut impl Read,
    meta: &Metadata,
    role: ArchiveRole,
    include_overrides: bool,
) -> Result<(Pack, Option<overrides::Tree>)> {
    let zip = archive::receive(input, meta)?;
    let mut pack = parse_index(&zip, meta, role)?;
    retain_server_files(&mut pack)?;
    let overrides = if include_overrides {
        overrides::read(&zip, &pack.files)
    } else {
        None
    };
    Ok((pack, overrides))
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
struct Comparison<'a, T> {
    current: T,
    target: T,
    added: Changes<'a>,
    removed: Changes<'a>,
    changed: Changes<'a>,
    unchanged: usize,
}

fn compare<'a, F, T>(
    before: &'a BTreeMap<String, F>,
    after: &'a BTreeMap<String, F>,
    current: T,
    target: T,
    differs: impl Fn(&F, &F) -> Result<bool>,
) -> Result<Comparison<'a, T>> {
    let mut added = Changes::default();
    let mut changed = Changes::default();
    let mut removed = Changes::default();
    let mut unchanged = 0;
    for (path, old) in before {
        let Some(new) = after.get(path) else {
            removed.push(path);
            continue;
        };
        if differs(old, new)? {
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
    Ok(Comparison {
        current,
        target,
        added,
        removed,
        changed,
        unchanged,
    })
}

#[derive(Serialize)]
struct LoaderVersions {
    current: Option<String>,
    target: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Report<'a> {
    #[serde(flatten)]
    index: Comparison<'a, Summary>,
    loader_versions: LoaderVersions,
    reused_jars: Changes<'a>,
    server_properties: Option<installer::Properties>,
    overrides: Option<Comparison<'a, Totals>>,
    // Absent when not requested, null if either tree was unavailable.
    #[serde(skip_serializing_if = "Option::is_none")]
    config_plan: Option<Option<config::Plan<'a>>>,
}

fn read_header<T: DeserializeOwned>(input: &mut impl BufRead) -> Result<T> {
    let mut line = Vec::new();
    input
        .by_ref()
        .take(4096)
        .read_until(b'\n', &mut line)
        .map_err(|_| Error::INVALID)?;
    if !line.ends_with(b"\n") || line.first() != Some(&b'{') {
        return Err(Error::INVALID);
    }
    serde_json::from_slice(&line).map_err(|_| Error::INVALID)
}

#[derive(Serialize)]
struct Totals {
    count: usize,
    bytes: u64,
}

fn mod_name(path: &str) -> Option<&str> {
    let name = path.strip_prefix("mods/")?;
    let (_, ext) = name.rsplit_once('.')?;
    (!name.contains('/') && ext.eq_ignore_ascii_case("jar")).then_some(name)
}

fn safe_mod_name(name: &str) -> bool {
    !name.starts_with('.') && name.len() <= 255 && name.encode_utf16().count() <= 200
}

// Single-release requests share one strict header, payload and EOF check.
fn single(mut input: impl BufRead, metadata: Metadata) -> Result<(platter_zip::Directory, Pack)> {
    if !metadata.valid() {
        return Err(Error::INVALID);
    }
    let zip = archive::receive(&mut input, &metadata)?;
    if !input.fill_buf().map_err(|_| Error::INVALID)?.is_empty() {
        return Err(Error::INVALID);
    }
    let pack = parse_index(&zip, &metadata, ArchiveRole::Single)?;
    Ok((zip, pack))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Preview<'a> {
    loader_version: Option<String>,
    required: Totals,
    optional: Totals,
    client_only: usize,
    required_mods: Changes<'a>,
    overrides: Option<Totals>,
}

// Describe what the release declares. Bundled replacements are counted
// separately. A declared JAR is not a claim about the eventual installation.
pub fn preview(mut input: impl BufRead) -> Result<Vec<u8>> {
    let metadata = read_header(&mut input)?;
    let (zip, mut pack) = single(input, metadata)?;
    let client_only = retain_server_files(&mut pack)?;
    let mut required_mods = Changes::default();
    let mut required_bytes = 0;
    for (path, file) in &pack.files {
        if file.env.server == Side::Required {
            required_bytes += file.file_size;
            if mod_name(path).is_some_and(safe_mod_name) {
                required_mods.push(path);
            }
        }
    }
    let overrides = overrides::read(&zip, &pack.files)
        .as_ref()
        .map(overrides::totals);
    crate::success_limited(
        Preview {
            loader_version: pack.loader_version,
            required: Totals {
                count: pack.summary.required,
                bytes: required_bytes,
            },
            optional: Totals {
                count: pack.summary.optional,
                bytes: pack.summary.bytes - required_bytes,
            },
            client_only,
            required_mods,
            overrides,
        },
        32 * 1024,
    )
}

pub fn run(mut input: impl BufRead) -> Result<Vec<u8>> {
    let header: Header = read_header(&mut input)?;
    if !header.current.valid()
        || !header.target.valid()
        || (header.include_config_plan && !header.include_overrides)
    {
        return Err(Error::INVALID);
    }
    let (before, current_overrides) = files(
        &mut input,
        &header.current,
        ArchiveRole::Current,
        header.include_overrides,
    )?;
    // A comparison needs both trees. Skip extra work if one was unavailable.
    let (after, target_overrides) = files(
        &mut input,
        &header.target,
        ArchiveRole::Target,
        current_overrides.is_some(),
    )?;
    if !input.fill_buf().map_err(|_| Error::INVALID)?.is_empty() {
        return Err(Error::INVALID);
    }
    let index = compare(
        &before.files,
        &after.files,
        before.summary,
        after.summary,
        |old, new| {
            Ok(old.file_size != new.file_size
                || old.env.server != new.env.server
                || old.hashes.changed(&new.hashes)?)
        },
    )?;
    if !header.include_overrides {
        return crate::success_limited(index, MAX_PUBLIC_COMPARE);
    }
    let overrides = match (&current_overrides, &target_overrides) {
        (Some(current), Some(target)) => Some(compare(
            current,
            target,
            overrides::totals(current),
            overrides::totals(target),
            |a, b| Ok(a != b),
        )?),
        _ => None,
    };
    let mut report = Report {
        index,
        reused_jars: installer::reused_jars(&before.files, &after.files),
        server_properties: installer::properties(
            &before.files,
            &after.files,
            current_overrides.as_ref(),
            target_overrides.as_ref(),
        ),
        loader_versions: LoaderVersions {
            current: before.loader_version,
            target: after.loader_version,
        },
        overrides,
        config_plan: header
            .include_config_plan
            .then(|| config::plan(current_overrides.as_ref()?, target_overrides.as_ref()?)),
    };
    if !header.include_config_plan {
        return crate::success_limited(report, MAX_PUBLIC_COMPARE);
    }
    // Retain the ordinary report even if future schema growth would put the
    // private extension beyond the combined 1 MiB worker limit.
    match success(&report) {
        Err(_) if report.config_plan.as_ref().is_some_and(Option::is_some) => {
            report.config_plan = Some(None);
            success(report)
        }
        other => other,
    }
}
