//! Read-only Factorio startup check. The image deletes *.tmp.zip, creates
//! a missing named world before --start-server-load-latest, and generates
//! _autosave1 even with generation off if its search finds no save.
use super::observation::{self, Directory};
use super::{CHANGED, caller_connected};
use crate::{Error, Result};
use rustix::fs::Dir;
use serde::{Deserialize, Serialize};
use std::path::PathBuf;

const MAX_ENTRIES: usize = 16_384;
const LAYOUT: Error = Error::new(
    "conflict",
    "Factorio needs regular save files directly in saves/. Check for links, subfolders or files on another volume.",
);
const TEMPORARY: Error = Error::new(
    "conflict",
    "Factorio removes .tmp.zip files on startup. Back up the interrupted save and move it out of saves/ before starting.",
);
const INVALID_NAME: Error = Error::new(
    "bad_request",
    "Enter the Factorio save name without a path, leading dash, .tmp or .zip extension.",
);

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Options {
    root: PathBuf,
    save_name: String,
    load_latest: bool,
    generate_new: bool,
}

#[derive(Serialize)]
pub(crate) struct Plan {
    generate: bool,
}

fn check_name(name: &str) -> Result<()> {
    let folded = name.to_ascii_lowercase();
    if name.is_empty()
        || name.encode_utf16().count() > 64
        || name.trim() != name
        || name.starts_with('-')
        || matches!(name, "." | "..")
        || name.contains(['/', '\\'])
        || name.chars().any(char::is_control)
        || folded.ends_with(".zip")
        || folded.ends_with(".tmp")
    {
        return Err(INVALID_NAME);
    }
    Ok(())
}

fn scan(saves: &Directory, expected: &str, latest: bool) -> Result<bool> {
    let mut count = 0;
    let mut found = false;
    let mut named = false;
    for entry in Dir::read_from(&saves.file)? {
        let entry = entry?;
        let name = entry.file_name().to_str().map_err(|_| LAYOUT)?;
        if matches!(name, "." | "..") {
            continue;
        }
        if count == MAX_ENTRIES {
            return Err(Error::new(
                "insufficient_resources",
                "Move older files out of saves/ to keep it under 16,384 entries.",
            ));
        }
        if count % 256 == 0 {
            caller_connected()?;
        }
        count += 1;
        let stat = saves.stat(name)?.ok_or(CHANGED)?;
        if !saves.regular(name, &stat)? {
            return Err(LAYOUT);
        }
        let folded = name.to_ascii_lowercase();
        if folded.ends_with(".tmp.zip") {
            return Err(TEMPORARY);
        }
        if !folded.ends_with(".zip") {
            continue;
        }
        if stat.st_size == 0 || name.len() == 4 || !name.ends_with(".zip") {
            return Err(Error::new(
                "conflict",
                "Check saves/ for empty or misnamed saves. Use a nonempty file with a lowercase .zip extension.",
            ));
        }
        found = true;
        named |= name == expected;
    }
    if !found && count != 0 {
        return Err(Error::new(
            "conflict",
            "No Factorio save found in saves/. Upload the world as a .zip file or move other files out before generating one.",
        ));
    }
    if found && !latest && !named {
        return Err(Error::new(
            "conflict",
            "The selected Factorio save is missing. Check the name and capitalization in saves/ or turn on Load the most recent save.",
        ));
    }
    Ok(found)
}

pub(super) fn plan(options: Options) -> Result<Plan> {
    check_name(&options.save_name)?;
    let root = observation::server_dir(&options.root)?;
    let original = observation::folder(&root.file, "saves")?;
    let found = match &original {
        Some(saves) => scan(
            saves,
            &format!("{}.zip", options.save_name),
            options.load_latest,
        )?,
        None => false,
    };

    // Confirm the directory through a fresh walk before accepting a decision
    // about a missing save. A read-only inspection cannot lock out host writes.
    let current = observation::server_dir(&options.root)?;
    if root.stamp.st_dev != current.stamp.st_dev || root.stamp.st_ino != current.stamp.st_ino {
        return Err(CHANGED);
    }
    match (original, observation::folder(&current.file, "saves")?) {
        (Some(a), Some(b)) if observation::same(&a.stamp, &b.stamp) => {}
        (None, None) => {}
        _ => return Err(CHANGED),
    }
    if !found && !options.generate_new {
        return Err(Error::new(
            "conflict",
            "Factorio has no save to load. Upload a .zip file to saves/ or turn on Generate a save if none exists.",
        ));
    }
    Ok(Plan { generate: !found })
}
