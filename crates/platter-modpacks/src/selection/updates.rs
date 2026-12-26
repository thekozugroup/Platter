//! One bounded project snapshot, no per-server detail lists or changelogs.
//! A stale or ambiguous pin affects only its own row. Malformed controls
//! and inconsistent project metadata fail the whole request.
use super::{Filter, lookup, recommendation};
use crate::catalog::{Pack, Version, Versions};
use crate::{Error, Result, success_limited};
use serde::{Deserialize, Serialize};
use serde_json::value::RawValue;

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Check {
    current_version: Option<String>,
    game_version: Option<String>,
    loader: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Label<'a> {
    id: &'a str,
    version_number: &'a str,
}

fn label(version: &Version) -> Label<'_> {
    Label {
        id: &version.id,
        version_number: &version.version_number,
    }
}

#[derive(Serialize)]
#[serde(rename_all = "lowercase")]
enum Status {
    Ok,
    Unknown,
    Incompatible,
}

#[derive(Serialize)]
struct Summary<'a> {
    status: Status,
    current: Option<Label<'a>>,
    update: Option<Label<'a>>,
}

fn check<'a>(versions: &'a Versions, input: Check) -> Summary<'a> {
    let current = input
        .current_version
        .as_deref()
        .and_then(|r| lookup(versions, r).ok());
    let Some(pin) = current else {
        return Summary {
            status: Status::Unknown,
            current: None,
            update: None,
        };
    };
    let filter = Filter::new(input.game_version.as_deref(), input.loader.as_deref())
        .and_then(|filter| filter.locked(current));
    let (status, update) = match filter {
        Err(_) => (Status::Incompatible, None),
        Ok(filter) => {
            let compatible = versions.eligible.iter().filter(|v| filter.matches(v));
            let (_, update) = recommendation(compatible, current);
            (Status::Ok, update.map(label))
        }
    };
    Summary {
        status,
        current: Some(label(pin)),
        update,
    }
}

pub(super) fn run(project: &Pack, versions: &Versions, checks: Vec<&RawValue>) -> Result<Vec<u8>> {
    if checks.is_empty() {
        return Err(Error::INVALID);
    }
    let mut results = Vec::with_capacity(checks.len());
    for raw in checks {
        // Serde also accepts a positional array for a named struct.
        if !raw.get().starts_with('{') {
            return Err(Error::INVALID);
        }
        let input = serde_json::from_str(raw.get()).map_err(|_| Error::INVALID)?;
        results.push(check(versions, input));
    }
    success_limited(
        serde_json::json!({
            "project":{"id":project.id,"title":project.title},
            "results":results
        }),
        64 * 1024,
    )
}
