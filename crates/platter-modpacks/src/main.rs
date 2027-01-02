//! One JSON request per process. The parent owns HTTP, authorization and server
//! mutations. This process never downloads a pack or handles server credentials.
//!
//! The envelope contains either a search response or project and versions
//! from the Modrinth v2 API. Detail accepts an optional requestedVersion
//! (a link's exact ID or unique number). Its match is always first in the
//! returned list of at most 200 eligible versions. currentVersion identifies
//! the installed line independently and never selects a substitute on error.
//! Updates evaluates 1..=24 independent checks against one public project.
//! Each carries only the current version, game version and loader. Output
//! positions correspond to the request order; the API owns server identity.
//! Only detail may opt into includeReleaseNotes. Its releaseNotes array is
//! aligned by ID with versions. Render as plain text, never HTML or Markdown.
//! Pin requires an exact ID. Only legacy creation may opt into release numbers
//! or leave the selection blank to resolve a stable release.
//! Only the internal pin response includes the optional archive descriptor.
//! Compare accepts two verified archives. Preview and required-jars accept
//! one. Only required-jars returns private fingerprints to the storage check.
//! modVersions accepts an individual mod/plugin release response with a
//! separate filter object. It never selects an artifact from a pack.
mod catalog;
mod compare;
mod jars;
mod notes;
mod selection;

use serde::{Deserialize, Serialize, de::DeserializeOwned};
use serde_json::value::RawValue;
use std::io::{self, Read, Write};

const MAX_INPUT: u64 = 12 * 1024 * 1024;
const MAX_OUTPUT: usize = 1024 * 1024;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
enum Operation {
    Search,
    Detail,
    Pin,
    ModVersions,
    Updates,
}

// Keep upstream responses as slices. In particular, huge changelogs and dependency
// lists never become trees of Rust objects and are never sent back to the UI.
#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Request<'a> {
    op: Operation,
    #[serde(borrow)]
    response: Option<&'a RawValue>,
    #[serde(borrow)]
    filter: Option<&'a RawValue>,
    #[serde(borrow)]
    project: Option<&'a RawValue>,
    #[serde(borrow)]
    versions: Option<&'a RawValue>,
    #[serde(borrow)]
    checks: Option<catalog::List<&'a RawValue, 24>>,
    project_ref: Option<String>,
    game_version: Option<String>,
    loader: Option<String>,
    current_version: Option<String>,
    requested_version: Option<String>,
    #[serde(default)]
    include_release_notes: bool,
    version_id: Option<String>,
    #[serde(default)]
    legacy: bool,
}

/// Stable hints for an operator. Archive data never becomes an error message.
#[derive(Serialize)]
#[serde(rename_all = "snake_case")]
enum PackCheck {
    Index,
    Overrides,
    Limits,
    Integrity,
    Scratch,
}

/// Set only on a verified incompatibility in one identified archive.
#[derive(Serialize)]
#[serde(rename_all = "lowercase")]
enum ArchiveRole {
    Single,
    Current,
    Target,
}

#[derive(Serialize)]
struct Error {
    ok: bool,
    code: &'static str,
    message: &'static str,
    #[serde(rename = "packCheck", skip_serializing_if = "Option::is_none")]
    pack_check: Option<PackCheck>,
    #[serde(
        rename = "incompatibleArchive",
        skip_serializing_if = "Option::is_none"
    )]
    incompatible_archive: Option<ArchiveRole>,
}

impl Error {
    const fn new(code: &'static str, message: &'static str) -> Self {
        Self {
            ok: false,
            code,
            message,
            pack_check: None,
            incompatible_archive: None,
        }
    }

    const fn pack_check(self, reason: PackCheck) -> Self {
        Self {
            pack_check: Some(reason),
            ..self
        }
    }

    const INVALID: Self = Self::new("bad_request", "Invalid modpack request.");
    const UPSTREAM: Self = Self::new(
        "service_unavailable",
        "Modrinth returned invalid or oversized modpack data.",
    );
}

type Result<T> = std::result::Result<T, Error>;

fn upstream<T: DeserializeOwned>(data: Option<&RawValue>) -> Result<T> {
    let raw = data.ok_or(Error::UPSTREAM)?.get();
    if !raw.starts_with('{') {
        return Err(Error::UPSTREAM);
    }
    serde_json::from_str(raw).map_err(|_| Error::UPSTREAM)
}

fn success(data: impl Serialize) -> Result<Vec<u8>> {
    success_limited(data, MAX_OUTPUT)
}

fn success_limited(data: impl Serialize, limit: usize) -> Result<Vec<u8>> {
    #[derive(Serialize)]
    struct Success<T> {
        ok: bool,
        data: T,
    }
    let output = serde_json::to_vec(&Success { ok: true, data }).map_err(|_| Error::UPSTREAM)?;
    if output.len() > limit {
        return Err(Error::UPSTREAM);
    }
    Ok(output)
}

fn run(input: impl Read) -> Result<Vec<u8>> {
    let mut bytes = Vec::new();
    input
        .take(jars::MAX_REQUEST + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| Error::INVALID)?;
    if bytes.len() as u64 > jars::MAX_REQUEST {
        return Err(Error::UPSTREAM);
    }
    if bytes.iter().find(|b| !b.is_ascii_whitespace()) != Some(&b'{') {
        if bytes.len() as u64 > MAX_INPUT {
            return Err(Error::UPSTREAM);
        }
        return Err(Error::INVALID);
    }
    // The parent appends unparsed upstream JSON to trusted controls. A
    // broken JSON frame signals a registry failure. Duplicate or unknown
    // control keys are invalid requests, even when their values agree.
    let request: Request = serde_json::from_slice(&bytes).map_err(|error| {
        if error.is_data() {
            Error::INVALID
        } else {
            Error::UPSTREAM
        }
    })?;
    if bytes.len() as u64 > MAX_INPUT && !matches!(request.op, Operation::ModVersions) {
        return Err(Error::UPSTREAM);
    }
    let updates = matches!(request.op, Operation::Updates);
    if updates != request.checks.is_some()
        || (updates
            && (request.current_version.is_some()
                || request.game_version.is_some()
                || request.loader.is_some()))
        || (request.filter.is_some() && !matches!(request.op, Operation::ModVersions))
        || ((request.requested_version.is_some() || request.include_release_notes)
            && !matches!(request.op, Operation::Detail))
        || ((request.legacy || request.version_id.is_some())
            && !matches!(request.op, Operation::Pin))
    {
        return Err(Error::INVALID);
    }
    match request.op {
        Operation::ModVersions => jars::run(request),
        Operation::Search => {
            if request.project.is_some() || request.versions.is_some() {
                return Err(Error::UPSTREAM);
            }
            success(catalog::search(request.response.ok_or(Error::UPSTREAM)?)?)
        }
        Operation::Detail | Operation::Pin | Operation::Updates => {
            if request.response.is_some() || request.project.is_none() || request.versions.is_none()
            {
                return Err(Error::UPSTREAM);
            }
            selection::resolve(request)
        }
    }
}

fn main() -> io::Result<()> {
    let mut output = io::stdout().lock();
    let mut args = std::env::args_os().skip(1);
    let input = io::stdin().lock();
    let reply = match args.next() {
        None => run(input),
        Some(cmd) if cmd == "compare" && args.next().is_none() => compare::run(input),
        Some(cmd) if cmd == "preview" && args.next().is_none() => compare::preview(input),
        Some(cmd) if cmd == "required-jars" && args.next().is_none() => {
            compare::required_jars(input)
        }
        _ => Err(Error::INVALID),
    };
    match reply {
        Ok(bytes) => output.write_all(&bytes),
        Err(error) => Ok(serde_json::to_writer(&mut output, &error)?),
    }
}
