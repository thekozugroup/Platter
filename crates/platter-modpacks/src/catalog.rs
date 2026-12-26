//! A narrow view of the public Modrinth v2 API. Unknown fields are discarded.
//! https://docs.modrinth.com/openapi.yaml
use crate::{Error, Result, upstream};
use chrono::{DateTime, Utc};
use serde::de::{self, SeqAccess, Visitor};
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::value::RawValue;
use std::collections::{HashMap, HashSet};
use std::fmt;
use std::marker::PhantomData;

// A byte limit alone would allow millions of small objects. Enforce cardinality
// while parsing, before allocating a Vec for the entire response.
pub(crate) struct List<T, const MAX: usize>(pub(crate) Vec<T>);

impl<'de, T: Deserialize<'de>, const MAX: usize> Deserialize<'de> for List<T, MAX> {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> std::result::Result<Self, D::Error> {
        struct Items<T>(PhantomData<T>);
        impl<'de, T: Deserialize<'de>, const N: usize> Visitor<'de> for Items<List<T, N>> {
            type Value = List<T, N>;
            fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
                write!(f, "at most {N} entries")
            }
            fn visit_seq<A: SeqAccess<'de>>(
                self,
                mut seq: A,
            ) -> std::result::Result<Self::Value, A::Error> {
                let mut items = Vec::new();
                while let Some(item) = seq.next_element()? {
                    if items.len() == N {
                        return Err(de::Error::invalid_length(N + 1, &self));
                    }
                    items.push(item);
                }
                Ok(List(items))
            }
        }
        deserializer.deserialize_seq(Items::<Self>(PhantomData))
    }
}

pub fn valid_id(value: &str) -> bool {
    // itzg/mc-image-helper 1.64.1 ProjectRef treats any other version
    // reference as a version number or name, not an immutable ID.
    value.len() == 8 && value.bytes().all(|c| c.is_ascii_alphanumeric())
}

fn valid_slug(value: &str) -> bool {
    !matches!(value, "" | "." | "..")
        && value.len() <= 128
        && value
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"_.-".contains(&c))
}

pub fn valid_loader(value: &str) -> bool {
    matches!(value, "fabric" | "forge" | "neoforge" | "quilt")
}

// A managed pack needs a concrete release line for its Java runtime.
// Weekly snapshots can change their minimum runtime mid-season. Keep
// them in the manual server blueprint until their metadata is available.
pub fn valid_game(value: &str) -> bool {
    fn digits(s: &str) -> bool {
        !s.is_empty() && s.bytes().all(|c| c.is_ascii_digit())
    }
    if value.len() > 32 || !value.is_ascii() {
        return false;
    }
    let release = match value.split_once('-') {
        None => value,
        Some((version, suffix)) => {
            if !suffix
                .strip_prefix("pre")
                .or_else(|| suffix.strip_prefix("rc"))
                .is_some_and(digits)
            {
                return false;
            }
            version
        }
    };
    (2..=3).contains(&release.split('.').count()) && release.split('.').all(digits)
}

pub(crate) fn valid_cdn(url: &str) -> bool {
    url.starts_with("https://cdn.modrinth.com/")
        && url.len() <= 2048
        && !url.contains(['\\', '#'])
        && !url.chars().any(|c| c.is_whitespace() || c.is_control())
}

// Decode a single path component. A '+' in a path is literal. Reject
// malformed escapes, alternate separators, dot segments and control bytes.
fn segment(encoded: &str) -> Option<String> {
    let mut bytes = encoded.bytes();
    let mut out = Vec::with_capacity(encoded.len());
    while let Some(next) = bytes.next() {
        if next == b'%' {
            let hi = char::from(bytes.next()?).to_digit(16)?;
            let lo = char::from(bytes.next()?).to_digit(16)?;
            out.push((hi * 16 + lo) as u8);
        } else {
            out.push(next);
        }
    }
    let value = String::from_utf8(out).ok()?;
    (text(&value, 1024) && !value.contains(['/', '\\']) && !matches!(value.as_str(), "." | ".."))
        .then_some(value)
}

#[derive(PartialEq, Eq)]
pub(crate) enum ReleaseLocation {
    Id,
    LegacyNumber,
}

// A CDN origin alone is insufficient. The release, file and URL must
// agree. Older uploads can have an extra slash after the host or use a
// release number and a percent-encoded name in both metadata fields.
pub(crate) fn release_location(
    url: &str,
    filename: &str,
    project: &str,
    id: &str,
    number: &str,
    suffix: &str,
) -> Option<ReleaseLocation> {
    if !valid_cdn(url) || url.contains('?') {
        return None;
    }
    let tail = url.strip_prefix("https://cdn.modrinth.com/")?;
    let path = tail.strip_prefix('/').unwrap_or(tail);
    let mut parts = path.split('/');
    if parts.next() != Some("data")
        || parts.next() != Some(project)
        || parts.next() != Some("versions")
    {
        return None;
    }
    let version = segment(parts.next()?)?;
    let raw = parts.next()?;
    let name = segment(raw)?;
    if parts.next().is_some()
        || (filename != name && filename != raw)
        || name.starts_with('.')
        || !name.to_ascii_lowercase().ends_with(suffix)
        || !filename.to_ascii_lowercase().ends_with(suffix)
    {
        return None;
    }
    if version == id {
        Some(ReleaseLocation::Id)
    } else if !valid_id(&version) && version == number {
        Some(ReleaseLocation::LegacyNumber)
    } else {
        None
    }
}

pub(crate) fn text(value: &str, max: usize) -> bool {
    !value.trim().is_empty() && value.len() <= max && !value.chars().any(char::is_control)
}

#[derive(Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Side {
    Required,
    Optional,
}

// v2.7 introduced per-version environments. The deprecated server_side field
// alone can report "unsupported" for a project with a dedicated server build.
pub(crate) fn environment(value: &str) -> Option<Side> {
    match value {
        "client_and_server"
        | "server_only"
        | "server_only_client_optional"
        | "dedicated_server_only" => Some(Side::Required),
        "client_only_server_optional" | "client_or_server" | "client_or_server_prefers_both" => {
            Some(Side::Optional)
        }
        _ => None,
    }
}

#[derive(Deserialize)]
struct Project {
    #[serde(alias = "project_id")]
    id: String,
    project_type: String,
    slug: String,
    title: String,
    #[serde(default)]
    description: String,
    icon_url: Option<String>,
    #[serde(default)]
    downloads: u64,
    server_side: Option<String>,
    environment: Option<List<String, 16>>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Pack {
    pub id: String,
    pub slug: String,
    pub title: String,
    description: String,
    icon_url: Option<String>,
    downloads: u64,
    url: String,
    server_side: Side,
    #[serde(skip)]
    requires_environment: bool,
}

impl Project {
    fn pack(self) -> Result<Pack> {
        if self.project_type != "modpack" {
            return Err(Error::new("bad_request", "Choose a Modrinth modpack."));
        }
        if !valid_id(&self.id)
            || !valid_slug(&self.slug)
            || !text(&self.title, 512)
            || self.description.len() > 4096
            || self.downloads > MAX_SAFE_INTEGER
        {
            return Err(Error::UPSTREAM);
        }
        let (side, requires_environment) = match self.environment {
            Some(List(envs)) if !envs.is_empty() => (
                envs.iter().find_map(|v| environment(v)),
                envs.iter().any(|v| environment(v).is_none()),
            ),
            _ => (
                match self.server_side.as_deref() {
                    Some("required") => Some(Side::Required),
                    Some("optional") => Some(Side::Optional),
                    _ => None,
                },
                false,
            ),
        };
        Ok(Pack {
            id: self.id,
            url: format!("https://modrinth.com/modpack/{}", self.slug),
            slug: self.slug,
            title: self.title,
            description: self.description,
            downloads: self.downloads,
            icon_url: self.icon_url.filter(|url| valid_cdn(url)),
            server_side: side.ok_or(Error::new(
                "bad_request",
                "This modpack does not declare server support.",
            ))?,
            requires_environment,
        })
    }
}

pub fn project(raw: Option<&RawValue>, reference: &str) -> Result<Pack> {
    if !valid_slug(reference) {
        return Err(Error::INVALID);
    }
    let pack = upstream::<Project>(raw)?.pack()?;
    if reference != pack.id && !reference.eq_ignore_ascii_case(&pack.slug) {
        return Err(Error::new(
            "conflict",
            "Modrinth returned a different project.",
        ));
    }
    Ok(pack)
}

#[derive(Deserialize)]
struct Page<'a> {
    #[serde(borrow)]
    hits: List<&'a RawValue, 100>,
    total_hits: u32,
    offset: u32,
    limit: u32,
}

#[derive(Serialize)]
pub struct Results {
    hits: Vec<Pack>,
    total: u32,
    offset: u32,
    limit: u32,
}

pub fn search(raw: &RawValue) -> Result<Results> {
    if !raw.get().starts_with('{') {
        return Err(Error::UPSTREAM);
    }
    let page: Page = serde_json::from_str(raw.get()).map_err(|_| Error::UPSTREAM)?;
    if !(1..=100).contains(&page.limit) || page.hits.0.len() > page.limit as usize {
        return Err(Error::UPSTREAM);
    }
    let mut seen = HashSet::new();
    let hits = page
        .hits
        .0
        .into_iter()
        .filter_map(|hit| upstream::<Project>(Some(hit)).ok()?.pack().ok())
        .filter(|pack| seen.insert(pack.id.clone()))
        .collect();
    // Preserve upstream pagination even when individual malformed hits are skipped.
    Ok(Results {
        hits,
        total: page.total_hits,
        offset: page.offset,
        limit: page.limit,
    })
}

pub(crate) const MAX_SAFE_INTEGER: u64 = (1 << 53) - 1;

pub(crate) fn valid_digest(value: &str, length: usize) -> bool {
    value.len() == length && value.bytes().all(|b| b.is_ascii_hexdigit())
}

#[derive(Serialize)]
pub struct Archive {
    url: String,
    sha512: String,
}

#[derive(Deserialize)]
struct File {
    filename: String,
    #[serde(default)]
    primary: bool,
    size: u64,
    url: String,
    hashes: Option<Box<RawValue>>,
}

impl File {
    // Hash metadata is optional for installation. A malformed digest can
    // only disable comparison, never invalidate an existing pin.
    fn archive(&self, project: &str, version: &str) -> Option<Archive> {
        #[derive(Deserialize)]
        struct Hashes {
            sha512: String,
        }
        let hashes = upstream::<Hashes>(self.hashes.as_deref()).ok()?;
        let path = self
            .url
            .strip_prefix(&format!(
                "https://cdn.modrinth.com/data/{project}/versions/{version}/"
            ))?
            .split('?')
            .next()?;
        if !valid_digest(&hashes.sha512, 128)
            || path.split('/').any(|p| matches!(p, "" | "." | ".."))
        {
            return None;
        }
        Some(Archive {
            url: self.url.clone(),
            sha512: hashes.sha512.to_ascii_lowercase(),
        })
    }
}

#[derive(Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Channel {
    Release,
    Beta,
    Alpha,
}

#[derive(Deserialize)]
struct Release {
    id: String,
    project_id: String,
    status: String,
    environment: Option<String>,
    #[serde(default)]
    name: String,
    version_number: String,
    version_type: Channel,
    date_published: DateTime<Utc>,
    game_versions: List<String, 64>,
    loaders: List<String, 16>,
    files: List<File, 64>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Version {
    pub id: String,
    name: String,
    pub version_number: String,
    pub version_type: Channel,
    pub date_published: DateTime<Utc>,
    pub game_versions: [String; 1],
    pub loaders: [String; 1],
    size: u64,
    #[serde(skip)]
    pub archive: Option<Archive>,
    file_checks_available: bool,
    #[serde(skip)]
    location: Option<ReleaseLocation>,
}

impl Release {
    fn version(self, project: &Pack) -> Option<Version> {
        let supports_server = match self.environment {
            Some(env) => environment(&env).is_some(),
            None => !project.requires_environment,
        };
        if !supports_server
            || self.status != "listed"
            || !valid_id(&self.id)
            || !text(&self.version_number, 256)
        {
            return None;
        }
        // Match mc-image-helper's pickVersionFile, including its first-file
        // fallback. A secondary .mrpack next to a primary jar is insufficient.
        let mut primaries = self.files.0.iter().filter(|f| f.primary);
        let file = primaries.next().or_else(|| self.files.0.first())?;
        if primaries.next().is_some()
            || !text(&file.filename, 1024)
            || file.filename.contains(['/', '\\'])
            || !file.filename.to_ascii_lowercase().ends_with(".mrpack")
            || !(1..=MAX_SAFE_INTEGER).contains(&file.size)
            || !valid_cdn(&file.url)
        {
            return None;
        }
        // With a version ID, mc-image-helper installs the one target in
        // modrinth.index.json. It does not choose between targets based on
        // VERSION or MODRINTH_LOADER. Check uniqueness before validation:
        // a second unknown target is still a second target.
        let mut games = self.game_versions.0;
        let mut loaders = self.loaders.0;
        games.dedup();
        loaders.dedup();
        let game_versions: [String; 1] = games.try_into().ok()?;
        let loaders: [String; 1] = loaders.try_into().ok()?;
        if !valid_game(&game_versions[0]) || !valid_loader(&loaders[0]) {
            return None;
        }
        // The panel checks only canonical release-ID downloads. A legacy
        // version-number URL can still be installed by the server image.
        let archive = file.archive(&project.id, &self.id);
        Some(Version {
            location: release_location(
                &file.url,
                &file.filename,
                &project.id,
                &self.id,
                &self.version_number,
                ".mrpack",
            ),
            id: self.id,
            name: if text(&self.name, 512) {
                self.name
            } else {
                self.version_number.clone()
            },
            version_number: self.version_number,
            version_type: self.version_type,
            date_published: self.date_published,
            game_versions,
            loaders,
            size: file.size,
            file_checks_available: archive.is_some(),
            archive,
        })
    }
}

pub struct Versions<'a> {
    // Keep the verified row by ID without decoding its changelog. Only
    // visible choices are candidates for bounded text previews.
    pub note_sources: Option<HashMap<String, &'a RawValue>>,
    pub eligible: Vec<Version>,
    pub mismatched_files: HashSet<String>,
    // A number can also exist on an incompatible or unlisted version.
    // Keep the collision even though that build is never offered.
    pub numbers: HashMap<String, Option<String>>,
}

pub fn versions<'a>(
    raw: Option<&'a RawValue>,
    project: &Pack,
    notes: bool,
) -> Result<Versions<'a>> {
    let mut note_sources = notes.then(HashMap::new);
    let rows: List<&RawValue, 4096> =
        serde_json::from_str(raw.ok_or(Error::UPSTREAM)?.get()).map_err(|_| Error::UPSTREAM)?;
    let mut versions = Vec::new();
    let mut seen = HashSet::new();
    let mut numbers = HashMap::new();
    for row in rows.0 {
        // Even malformed releases can make a number ambiguous. If we cannot
        // establish the row's identity at all, fail closed on the response.
        #[derive(Deserialize)]
        struct Identity {
            id: String,
            project_id: String,
            version_number: String,
        }
        let release = upstream::<Release>(Some(row)).ok();
        let identity = match &release {
            Some(item) => Identity {
                id: item.id.clone(),
                project_id: item.project_id.clone(),
                version_number: item.version_number.clone(),
            },
            None => upstream::<Identity>(Some(row))?,
        };
        if identity.project_id != project.id || !seen.insert(identity.id.clone()) {
            return Err(Error::new(
                "conflict",
                "Modrinth returned inconsistent version metadata.",
            ));
        }
        numbers
            .entry(identity.version_number)
            .and_modify(|id| *id = None)
            .or_insert(Some(identity.id));
        if let Some(version) = release.and_then(|r| r.version(project)) {
            if let Some(sources) = &mut note_sources {
                sources.insert(version.id.clone(), row);
            }
            versions.push(version);
        }
    }
    // A legacy URL such as /versions/1.0/file.mrpack can bind to only
    // one build, including releases omitted from the visible selector.
    let mut mismatched_files = HashSet::new();
    versions.retain(|v| {
        let valid = match v.location {
            Some(ReleaseLocation::Id) => true,
            Some(ReleaseLocation::LegacyNumber) => {
                numbers.get(&v.version_number).is_some_and(Option::is_some)
            }
            None => false,
        };
        if !valid {
            mismatched_files.insert(v.id.clone());
        }
        valid
    });
    versions.sort_unstable_by(|a, b| {
        b.date_published
            .cmp(&a.date_published)
            .then(a.id.cmp(&b.id))
    });
    Ok(Versions {
        note_sources,
        eligible: versions,
        mismatched_files,
        numbers,
    })
}
