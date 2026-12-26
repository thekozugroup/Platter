//! Resolve immutable pins and recommend only newer stable releases in the
//! current server's Minecraft and loader line.
use crate::catalog::{self, Channel, Pack, Version, Versions};
use crate::{Error, Operation, Request, Result, notes, success};
use serde::Serialize;
use std::collections::HashSet;

mod updates;

const NOT_FOUND: Error = Error::new(
    "not_found",
    "No matching installable Modrinth version was found.",
);
const INCOMPATIBLE: Error = Error::new(
    "bad_request",
    "Choose a version that supports this Minecraft version and mod loader.",
);
const AMBIGUOUS: Error = Error::new(
    "bad_request",
    "Choose a specific Modrinth version, Minecraft version and mod loader.",
);

struct Filter<'a> {
    game: Option<&'a str>,
    loader: Option<&'a str>,
}

impl<'a> Filter<'a> {
    fn new(game: Option<&'a str>, loader: Option<&'a str>) -> Result<Self> {
        let game = game.filter(|g| !matches!(*g, "" | "LATEST" | "SNAPSHOT"));
        let loader = loader.filter(|l| !l.is_empty());
        if game.is_some_and(|g| !catalog::valid_game(g))
            || loader.is_some_and(|l| !catalog::valid_loader(l))
        {
            return Err(Error::INVALID);
        }
        Ok(Self { game, loader })
    }

    // A known legacy pin can fill in a missing Minecraft version or loader.
    // If the installed target is ambiguous, offering a different build could
    // accidentally migrate a world. Require both constraints in that case.
    fn locked(self, current: Option<&'a Version>) -> Result<Self> {
        if let Some(version) = current {
            if !self.matches(version) {
                return Err(INCOMPATIBLE);
            }
            Ok(Self {
                game: Some(&version.game_versions[0]),
                loader: Some(&version.loaders[0]),
            })
        } else if self.game.is_some() && self.loader.is_some() {
            Ok(self)
        } else {
            Err(AMBIGUOUS)
        }
    }

    fn matches(&self, version: &Version) -> bool {
        self.game.is_none_or(|g| version.game_versions[0] == g)
            && self.loader.is_none_or(|l| version.loaders[0] == l)
    }
}

// mc-image-helper interprets every eight-character base62 reference as an
// ID. A vanished ID must never silently select a version with the same label.
fn lookup<'a>(versions: &'a Versions, reference: &str) -> Result<&'a Version> {
    let id = if catalog::valid_id(reference) {
        reference
    } else {
        versions
            .numbers
            .get(reference)
            .ok_or(NOT_FOUND)?
            .as_deref()
            .ok_or(AMBIGUOUS)?
    };
    if versions.mismatched_files.contains(id) {
        return Err(Error::new(
            "service_unavailable",
            "The published archive does not match this Modrinth release. Check the release on Modrinth.",
        ));
    }
    versions
        .eligible
        .iter()
        .find(|v| v.id == id)
        .ok_or(NOT_FOUND)
}

#[derive(Serialize)]
struct Detail<'a> {
    project: &'a Pack,
    versions: Vec<&'a Version>,
    current: Option<&'a Version>,
    update: Option<&'a Version>,
    #[serde(rename = "releaseNotes", skip_serializing_if = "Option::is_none")]
    release_notes: Option<Vec<notes::Note<'a>>>,
}

// Catalog ordering covers the entire history, newest first. Both the
// version selector and the grouped checks must compare publication times,
// even for a beta pin or two releases with the same timestamp.
fn recommendation<'a>(
    mut compatible: impl Iterator<Item = &'a Version>,
    current: Option<&Version>,
) -> (Option<&'a Version>, Option<&'a Version>) {
    let stable = compatible.find(|v| v.version_type == Channel::Release);
    let update =
        stable.filter(|v| current.is_some_and(|pin| v.date_published > pin.date_published));
    (stable, update)
}

const MAX_CHOICES: usize = 200;

// When creating a server, a busy release line can otherwise hide every
// installable build for older Minecraft versions or other loaders. Reserve
// one stable per target first, then cover preview-only targets. Ties follow
// the catalog order. Keep the exact link first and the newest row available.
fn cover_targets<'a>(
    choices: &mut Vec<&'a Version>,
    versions: &'a [Version],
    requested: Option<&'a Version>,
) {
    let mut keep = HashSet::new();
    for v in requested.into_iter().chain(versions.first()) {
        keep.insert(v.id.as_str());
    }
    let mut targets = HashSet::new();
    let stable = versions
        .iter()
        .filter(|v| v.version_type == Channel::Release);
    for v in stable.chain(versions) {
        if targets.insert((&v.game_versions[0], &v.loaders[0])) {
            keep.insert(v.id.as_str());
            if keep.len() == MAX_CHOICES {
                break;
            }
        }
    }
    // Fill any spare slots from the original newest-first selection.
    for &v in choices.iter() {
        if keep.len() == MAX_CHOICES {
            break;
        }
        keep.insert(v.id.as_str());
    }
    choices.clear();
    choices.extend(
        requested
            .into_iter()
            .chain(versions)
            .filter(|v| keep.remove(v.id.as_str())),
    );
}

fn detail(
    project: &Pack,
    versions: &Versions,
    filter: Option<&Filter>,
    current: Option<&Version>,
    requested: Option<&Version>,
) -> Result<Vec<u8>> {
    let matches = |v: &Version| filter.is_some_and(|f| f.matches(v));
    if requested.is_some_and(|v| !matches(v)) {
        return Err(INCOMPATIBLE);
    }
    let compatible = versions.eligible.iter().filter(|v| matches(v));
    let (stable, update) = recommendation(compatible.clone(), current);
    let mut choices: Vec<_> = requested
        .into_iter()
        .chain(
            compatible
                .clone()
                .filter(|v| requested.is_none_or(|r| r.id != v.id)),
        )
        .take(MAX_CHOICES)
        .collect();
    if versions.eligible.len() > MAX_CHOICES
        && filter.is_some_and(|f| f.game.is_none() && f.loader.is_none())
    {
        cover_targets(&mut choices, &versions.eligible, requested);
    } else if let Some(release) = stable
        && choices.len() == MAX_CHOICES
        && !choices.iter().any(|item| item.id == release.id)
    {
        // Keep the stable recommendation visible even after a preview burst.
        choices[MAX_CHOICES - 1] = release;
    }
    let release_notes = versions
        .note_sources
        .as_ref()
        .map(|sources| notes::history(&choices, compatible, current, update, sources));
    success(Detail {
        release_notes,
        project,
        versions: choices,
        current,
        update,
    })
}

#[derive(Serialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
struct Variables<'a> {
    #[serde(rename = "TYPE")]
    server_type: &'static str,
    modrinth_modpack: &'a str,
    modrinth_version: &'a str,
    modrinth_loader: &'a str,
    version: &'a str,
}

#[derive(Serialize)]
struct Pin<'a> {
    project: &'a Pack,
    version: &'a Version,
    archive: Option<&'a catalog::Archive>,
    variables: Variables<'a>,
}

fn pin(project: &Pack, versions: &Versions, filter: &Filter, request: &Request) -> Result<Vec<u8>> {
    let reference = request.version_id.as_deref().unwrap_or_default();
    let version = if request.legacy && reference.is_empty() {
        versions
            .eligible
            .iter()
            .find(|v| v.version_type == Channel::Release && filter.matches(v))
            .ok_or(NOT_FOUND)?
    } else {
        if !request.legacy && !catalog::valid_id(reference) {
            return Err(Error::INVALID);
        }
        lookup(versions, reference)?
    };
    if !filter.matches(version) {
        return Err(INCOMPATIBLE);
    }

    // Only validated, canonical fields reach the container environment. A URL,
    // wildcard, file path or release label cannot stand in for a pinned ID.
    success(Pin {
        project,
        version,
        archive: version.archive.as_ref(),
        variables: Variables {
            server_type: "MODRINTH",
            modrinth_modpack: &project.id,
            modrinth_version: &version.id,
            modrinth_loader: &version.loaders[0],
            version: &version.game_versions[0],
        },
    })
}

pub fn resolve(request: Request) -> Result<Vec<u8>> {
    let filter = Filter::new(request.game_version.as_deref(), request.loader.as_deref())?;
    let project = catalog::project(
        request.project,
        request.project_ref.as_deref().ok_or(Error::INVALID)?,
    )?;
    let versions = catalog::versions(request.versions, &project, request.include_release_notes)?;
    // The current pin can predate the first 200 versions by years. Resolve
    // against the complete list before trimming choices for the interface.
    let reference = request.current_version.as_deref().filter(|s| !s.is_empty());
    let current = reference.and_then(|r| lookup(&versions, r).ok());
    let constraints = if reference.is_some() {
        filter.locked(current)
    } else {
        Ok(filter)
    };
    match request.op {
        Operation::Pin => pin(&project, &versions, &constraints?, &request),
        Operation::Detail => {
            let requested = request
                .requested_version
                .as_deref()
                .map(|r| lookup(&versions, r))
                .transpose()?;
            detail(
                &project,
                &versions,
                constraints.as_ref().ok(),
                current,
                requested,
            )
        }
        Operation::Updates => {
            updates::run(&project, &versions, request.checks.ok_or(Error::INVALID)?.0)
        }
        Operation::Search | Operation::ModVersions => Err(Error::INVALID),
    }
}
