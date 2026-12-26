//! Resolve immutable pins and recommend only newer stable releases in the
//! current server's Minecraft and loader line.
use crate::catalog::{self, Channel, Pack, Version};
use crate::{Error, Operation, Request, Result, success};
use serde::Serialize;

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
    fn new(request: &'a Request) -> Result<Self> {
        let game = request
            .game_version
            .as_deref()
            .filter(|g| !matches!(*g, "" | "LATEST" | "SNAPSHOT"));
        let loader = request.loader.as_deref().filter(|l| !l.is_empty());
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
                game: Some(selected(self.game, &version.game_versions)?),
                loader: Some(selected(self.loader, &version.loaders)?),
            })
        } else if self.game.is_some() && self.loader.is_some() {
            Ok(self)
        } else {
            Err(AMBIGUOUS)
        }
    }

    fn matches(&self, version: &Version) -> bool {
        self.game
            .is_none_or(|g| version.game_versions.iter().any(|v| v == g))
            && self
                .loader
                .is_none_or(|l| version.loaders.iter().any(|v| v == l))
    }
}

// Never guess when a label has been reused by multiple publishers' builds.
// An exact ID always wins, even when another release uses that ID as a label.
fn lookup<'a>(versions: &'a [Version], reference: &str, allow_number: bool) -> Result<&'a Version> {
    if let Some(version) = versions.iter().find(|v| v.id == reference) {
        return Ok(version);
    }
    if !allow_number {
        return Err(NOT_FOUND);
    }
    let mut matching = versions.iter().filter(|v| v.version_number == reference);
    let found = matching.next().ok_or(NOT_FOUND)?;
    if matching.next().is_some() {
        return Err(AMBIGUOUS);
    }
    Ok(found)
}

#[derive(Serialize)]
struct Detail<'a> {
    project: &'a Pack,
    versions: Vec<&'a Version>,
    current: Option<&'a Version>,
    update: Option<&'a Version>,
}

fn detail(
    project: &Pack,
    versions: &[Version],
    filter: Option<&Filter>,
    current: Option<&Version>,
) -> Result<Vec<u8>> {
    let compatible = versions
        .iter()
        .filter(|v| filter.is_some_and(|f| f.matches(v)));
    let update = current.and_then(|installed| {
        compatible.clone().find(|candidate| {
            candidate.version_type == Channel::Release
                && candidate.date_published > installed.date_published
        })
    });
    success(Detail {
        project,
        versions: compatible.take(200).collect(),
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
    variables: Variables<'a>,
}

fn selected<'a>(requested: Option<&'a str>, available: &'a [String]) -> Result<&'a str> {
    match (requested, available) {
        (Some(value), _) => Ok(value),
        (None, [value]) => Ok(value),
        _ => Err(AMBIGUOUS),
    }
}

fn pin(
    project: &Pack,
    versions: &[Version],
    filter: &Filter,
    request: &Request,
) -> Result<Vec<u8>> {
    let reference = request.version_id.as_deref().unwrap_or_default();
    let version = if request.legacy && reference.is_empty() {
        versions
            .iter()
            .find(|v| v.version_type == Channel::Release && filter.matches(v))
            .ok_or(NOT_FOUND)?
    } else {
        if !request.legacy && !catalog::valid_id(reference) {
            return Err(Error::INVALID);
        }
        lookup(versions, reference, request.legacy)?
    };
    if !filter.matches(version) {
        return Err(INCOMPATIBLE);
    }

    // Only validated, canonical fields reach the container environment. A URL,
    // wildcard, file path or release label cannot stand in for a pinned ID.
    success(Pin {
        project,
        version,
        variables: Variables {
            server_type: "MODRINTH",
            modrinth_modpack: &project.id,
            modrinth_version: &version.id,
            modrinth_loader: selected(filter.loader, &version.loaders)?,
            version: selected(filter.game, &version.game_versions)?,
        },
    })
}

pub fn resolve(request: Request) -> Result<Vec<u8>> {
    let filter = Filter::new(&request)?;
    let project = catalog::project(
        request.project,
        request.project_ref.as_deref().ok_or(Error::INVALID)?,
    )?;
    let versions = catalog::versions(request.versions, &project)?;
    // The current pin can predate the first 200 versions by years. Resolve
    // against the complete list before trimming choices for the interface.
    let reference = request.current_version.as_deref().filter(|s| !s.is_empty());
    let current = reference.and_then(|r| lookup(&versions, r, true).ok());
    let constraints = if reference.is_some() {
        filter.locked(current)
    } else {
        Ok(filter)
    };
    match request.op {
        Operation::Pin => pin(&project, &versions, &constraints?, &request),
        Operation::Detail => detail(&project, &versions, constraints.as_ref().ok(), current),
        Operation::Search => Err(Error::INVALID),
    }
}
