//! Individual Modrinth mods and plugins, distinct from managed modpacks.
//! The API supplies the HTTP response unchanged. Inspect every identity
//! before ranking or capping, then decode one candidate at a time.
use crate::catalog::{
    Channel, List, MAX_SAFE_INTEGER, environment, text, valid_cdn, valid_digest, valid_id,
};
use crate::{Error, Request, Result, success_limited};
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::value::RawValue;
use std::collections::HashSet;

const BODY_LIMIT: usize = 16 * 1024 * 1024;
pub const MAX_REQUEST: u64 = BODY_LIMIT as u64 + 4096;
const INVALID: Error = Error::new("bad_request", "Invalid mod release request.");
const MALFORMED: Error = Error::new(
    "service_unavailable",
    "Modrinth returned invalid or oversized release data.",
);
const MISMATCH: Error = Error::new(
    "conflict",
    "Modrinth returned a different project, version or duplicate version ID.",
);
const UNAVAILABLE: Error = Error::new(
    "not_found",
    "That Modrinth version has no unambiguous, verifiable server JAR.",
);

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Filter {
    project_id: Option<String>,
    version_id: Option<String>,
    installed_version_id: Option<String>,
    game_version: Option<String>,
    loaders: List<String, 32>,
    limit: usize,
}

impl Filter {
    fn valid(&self) -> bool {
        let ids = [
            &self.project_id,
            &self.installed_version_id,
            &self.version_id,
        ];
        ids.into_iter().flatten().all(|id| valid_id(id))
            && (1..=200).contains(&self.limit)
            && self.game_version.as_deref().is_none_or(|s| text(s, 128))
            && self.loaders.0.iter().all(|s| text(s, 64))
            && if self.version_id.is_some() {
                self.installed_version_id.is_none()
                    && self.game_version.is_none()
                    && self.loaders.0.is_empty()
                    && self.limit == 1
            } else {
                self.project_id.is_some()
            }
    }
}

#[derive(Deserialize)]
struct Identity {
    id: String,
    project_id: String,
    status: String,
    date_published: DateTime<Utc>,
}

#[derive(Deserialize, Serialize)]
struct Hashes {
    sha512: Option<String>,
    sha1: Option<String>,
}

#[derive(Deserialize)]
struct File {
    filename: String,
    url: String,
    #[serde(default)]
    primary: bool,
    size: u64,
    hashes: Hashes,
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

impl File {
    fn valid(&self, id: &Identity, number: &str) -> bool {
        if !valid_cdn(&self.url) || self.url.contains('?') {
            return false;
        }
        let Some(tail) = self.url.strip_prefix("https://cdn.modrinth.com/") else {
            return false;
        };
        // Older Modrinth uploads can use a release number, a doubled slash
        // after the host or a percent-encoded filename in both fields.
        let path = tail.strip_prefix('/').unwrap_or(tail);
        let mut parts = path.split('/');
        if parts.next() != Some("data")
            || parts.next() != Some(id.project_id.as_str())
            || parts.next() != Some("versions")
        {
            return false;
        }
        let Some(version) = parts.next().and_then(segment) else {
            return false;
        };
        let Some(raw) = parts.next() else {
            return false;
        };
        let Some(name) = segment(raw) else {
            return false;
        };
        let hashes = &self.hashes;
        parts.next().is_none()
            && (version == id.id || (!valid_id(&version) && version == number))
            && (self.filename == name || self.filename == raw)
            && !name.starts_with('.')
            && self.filename.trim() == self.filename
            && name.to_ascii_lowercase().ends_with(".jar")
            && self.filename.to_ascii_lowercase().ends_with(".jar")
            && self.filename.len() <= 255
            && self.filename.encode_utf16().count() <= 200
            && (1..=256 * 1024 * 1024).contains(&self.size)
            && (hashes.sha512.is_some() || hashes.sha1.is_some())
            && hashes
                .sha512
                .as_deref()
                .is_none_or(|s| valid_digest(s, 128))
            && hashes.sha1.as_deref().is_none_or(|s| valid_digest(s, 40))
    }
}

fn source() -> &'static str {
    "modrinth"
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all(serialize = "camelCase"))]
struct Dependency {
    #[serde(skip_deserializing, default = "source")]
    source: &'static str,
    project_id: Option<String>,
    version_id: Option<String>,
    file_name: Option<String>,
    #[serde(rename(serialize = "kind"))]
    dependency_type: String,
}

#[derive(Deserialize)]
struct Release {
    #[serde(default)]
    name: String,
    version_number: String,
    version_type: Channel,
    environment: Option<String>,
    game_versions: List<String, 256>,
    loaders: List<String, 32>,
    files: List<File, 64>,
    dependencies: List<Dependency, 64>,
    #[serde(default)]
    downloads: u64,
    changelog: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Version {
    source: &'static str,
    project_id: String,
    version_id: String,
    name: String,
    version_number: String,
    channel: Channel,
    game_versions: Vec<String>,
    loaders: Vec<String>,
    published_at: DateTime<Utc>,
    downloads: u64,
    dependencies: Vec<Dependency>,
    file: Artifact,
    changelog: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Artifact {
    filename: String,
    url: String,
    size_bytes: u64,
    #[serde(flatten)]
    hashes: Hashes,
}

// Mirror the provider-neutral registry's display limit. Never truncate
// dependencies or loader metadata, which are used to approve a plan.
fn changelog(mut s: String) -> String {
    let mut units = 0;
    for (index, ch) in s.char_indices() {
        units += ch.len_utf16();
        if units > 32 * 1024 {
            s.truncate(index);
            s.push_str("\n\n…truncated by Platter.");
            break;
        }
    }
    s
}

impl Release {
    fn version(self, id: Identity, filter: &Filter) -> Option<Version> {
        let games = self.game_versions.0;
        let loaders = self.loaders.0;
        if !text(&self.version_number, 256)
            || (!self.name.is_empty() && !text(&self.name, 512))
            // Legacy releases can have no environment or "unknown". The
            // resolver also checks project type and server-side eligibility.
            || self.environment.as_deref().is_some_and(|s|s!="unknown" && environment(s).is_none())
            || self.downloads > MAX_SAFE_INTEGER
            || games.is_empty()
            || loaders.is_empty()
            || games.iter().any(|v| !text(v, 128))
            || loaders.iter().any(|v| !text(v, 64))
            || filter
                .game_version
                .as_ref()
                .is_some_and(|v| !games.contains(v))
            || (!filter.loaders.0.is_empty()
                && !filter
                    .loaders
                    .0
                    .iter()
                    .any(|want| loaders.iter().any(|s| s.eq_ignore_ascii_case(want))))
            || self.dependencies.0.iter().any(|d| {
                !matches!(
                    d.dependency_type.as_str(),
                    "required" | "optional" | "embedded" | "incompatible"
                ) || d.project_id.as_deref().is_some_and(|s| !valid_id(s))
                    || d.version_id.as_deref().is_some_and(|s| !valid_id(s))
                    || d.file_name.as_deref().is_some_and(|s| !text(s, 512))
            })
        {
            return None;
        }
        let mut files = self.files.0;
        let marked = files.iter().any(|f| f.primary);
        files.retain(|f| {
            if marked {
                f.primary
            } else {
                f.filename.to_ascii_lowercase().ends_with(".jar")
            }
        });
        if files.len() != 1 {
            return None;
        }
        let file = files.pop()?;
        if !file.valid(&id, &self.version_number) {
            return None;
        }
        Some(Version {
            source: source(),
            project_id: id.project_id,
            version_id: id.id,
            name: if self.name.is_empty() {
                self.version_number.clone()
            } else {
                self.name
            },
            version_number: self.version_number,
            channel: self.version_type,
            game_versions: games,
            loaders,
            published_at: id.date_published,
            downloads: self.downloads,
            dependencies: self.dependencies.0,
            file: Artifact {
                filename: file.filename,
                url: file.url,
                size_bytes: file.size,
                hashes: file.hashes,
            },
            changelog: self
                .changelog
                .filter(|s| !s.trim().is_empty())
                .map(changelog),
        })
    }
}

pub fn run(request: Request<'_>) -> Result<Vec<u8>> {
    if request.project.is_some()
        || request.versions.is_some()
        || request.project_ref.is_some()
        || request.game_version.is_some()
        || request.loader.is_some()
        || request.current_version.is_some()
    {
        return Err(INVALID);
    }
    let filter: Filter =
        serde_json::from_str(request.filter.ok_or(INVALID)?.get()).map_err(|_| INVALID)?;
    if !filter.valid() {
        return Err(INVALID);
    }
    let raw = request.response.ok_or(MALFORMED)?;
    if raw.get().len() > BODY_LIMIT {
        return Err(MALFORMED);
    }
    let exact = filter.version_id.is_some();
    let rows = if exact {
        vec![raw]
    } else {
        serde_json::from_str::<List<&RawValue, 8192>>(raw.get())
            .map_err(|_| MALFORMED)?
            .0
    };
    let mut seen = HashSet::new();
    let mut ranked = Vec::new();
    for row in rows {
        if !row.get().starts_with('{') {
            return Err(MALFORMED);
        }
        let id: Identity = serde_json::from_str(row.get()).map_err(|_| MALFORMED)?;
        if !valid_id(&id.id)
            || !valid_id(&id.project_id)
            || !seen.insert(id.id.clone())
            || filter
                .project_id
                .as_ref()
                .is_some_and(|s| s != &id.project_id)
            || filter.version_id.as_ref().is_some_and(|s| s != &id.id)
        {
            return Err(MISMATCH);
        }
        if id.status == "listed" || (id.status == "unlisted" && exact) {
            ranked.push((id, row));
        }
    }
    ranked.sort_unstable_by(|(a, _), (b, _)| {
        b.date_published
            .cmp(&a.date_published)
            .then_with(|| b.id.cmp(&a.id))
    });
    let mut versions: Vec<Version> = Vec::new();
    let mut stable = None;
    for (id, row) in ranked {
        // An old manifest may have no publication date. The update checker
        // can recover it from the exact installed ID below the display cap.
        let baseline = filter.installed_version_id.as_ref() == Some(&id.id);
        let full = versions.len() == filter.limit;
        let need_stable = filter.limit >= 3 && stable.is_none();
        if full && !need_stable && !(baseline && filter.limit > 1) {
            continue;
        }
        let Some(version) = serde_json::from_str::<Release>(row.get())
            .ok()
            .and_then(|v| v.version(id, &filter))
        else {
            continue;
        };
        let first_stable = stable.is_none() && version.channel == Channel::Release;
        if full {
            // Preserve the newest row, the first stable build and (when
            // requested) the installed baseline before returning a page.
            if !baseline && !first_stable {
                continue;
            }
            let Some(index) = (1..versions.len()).rev().find(|i| {
                (filter.limit < 3 || stable.as_ref() != Some(&versions[*i].version_id))
                    && filter.installed_version_id.as_ref() != Some(&versions[*i].version_id)
            }) else {
                continue;
            };
            versions.remove(index);
        }
        if first_stable {
            stable = Some(version.version_id.clone());
        }
        versions.push(version);
    }
    if exact && versions.is_empty() {
        return Err(UNAVAILABLE);
    }
    success_limited(versions, 8 * 1024 * 1024).map_err(|_| MALFORMED)
}
