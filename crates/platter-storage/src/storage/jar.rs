//! Single provider artifacts only. Network policy and project ownership stay
//! in the API. A write verifies every supplied digest, including SHA-1 for
//! providers which publish only that legacy checksum. The same checks protect
//! a tracked file from replacement or removal after an operator changes it.
use super::{CHANGED, browser, caller_connected, stream};
use crate::{Error, Result};
use rustix::fs::{self, AtFlags, RenameFlags, Stat};
use serde::{Deserialize, Serialize};
use sha1::Sha1;
use sha2::{Digest, Sha512};
use std::fs::{File, Permissions};
use std::io::Read;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};

pub(super) const MAX_BYTES: u64 = 256 * 1024 * 1024;
const INVALID: Error = Error::new(
    "bad_request",
    "Choose a plain .jar file in mods or plugins.",
);
const TOO_LARGE: Error = Error::new(
    "payload_too_large",
    "The JAR exceeds the 256 MiB download limit.",
);
const SIZE: Error = Error::new(
    "conflict",
    "The JAR size does not match the file published with this checksum.",
);
const CHANGED_FILE: Error = Error::new(
    "conflict",
    "This JAR no longer matches its installation record. Check the file before retrying.",
);
const UNVERIFIED: Error = Error::new(
    "service_unavailable",
    "A valid published JAR checksum is required.",
);

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Fingerprint {
    // Both adapters use zero when the provider omits the file size.
    size_bytes: u64,
    sha512: Option<String>,
    sha1: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Install {
    pub expected: Fingerprint,
    pub previous: Option<Fingerprint>,
}

pub(super) fn validate(path: &Path) -> Result<()> {
    browser::validate(path)?;
    let (parent, leaf) = browser::split(path)?;
    let name = leaf.to_str().ok_or(INVALID)?;
    if !matches!(parent.to_str(), Some("mods" | "plugins"))
        || name.starts_with('.')
        || name.trim() != name
        || name.encode_utf16().count() > 200
        || name.bytes().any(|byte| byte.is_ascii_control())
        || !name
            .rsplit_once('.')
            .is_some_and(|(_, ext)| ext.eq_ignore_ascii_case("jar"))
    {
        return Err(INVALID);
    }
    Ok(())
}

impl Install {
    pub fn check(&self, path: &Path, create_only: bool, blueprint: bool) -> Result<()> {
        validate(path)?;
        if blueprint || create_only != self.previous.is_none() {
            return Err(Error::REQUEST);
        }
        self.expected.check()?;
        if let Some(previous) = &self.previous {
            previous.check().map_err(|_| CHANGED_FILE)?;
        }
        Ok(())
    }
}

impl Fingerprint {
    fn check(&self) -> Result<()> {
        if self.size_bytes > MAX_BYTES {
            return Err(TOO_LARGE);
        }
        let invalid =
            |hash: &str, n| hash.len() != n || !hash.bytes().all(|b| b.is_ascii_hexdigit());
        if self.sha512.is_none() && self.sha1.is_none()
            || self.sha512.as_ref().is_some_and(|h| invalid(h, 128))
            || self.sha1.as_ref().is_some_and(|h| invalid(h, 40))
        {
            return Err(UNVERIFIED);
        }
        Ok(())
    }

    pub fn check_length(&self, bytes: u64) -> Result<()> {
        if bytes > MAX_BYTES {
            return Err(TOO_LARGE);
        }
        if self.size_bytes != 0 && bytes > self.size_bytes {
            return Err(SIZE);
        }
        Ok(())
    }
}

#[derive(Default)]
pub(super) struct Hashes {
    sha512: Sha512,
    sha1: Sha1,
}

#[derive(Serialize)]
pub(super) struct Verified {
    sha512: String,
    sha1: String,
}

impl Hashes {
    pub fn update(&mut self, bytes: &[u8]) {
        self.sha512.update(bytes);
        self.sha1.update(bytes);
    }

    pub fn finish(self, expected: &Fingerprint, bytes: u64) -> Result<Verified> {
        if bytes == 0 || expected.size_bytes != 0 && bytes != expected.size_bytes {
            return Err(SIZE);
        }
        let sha512 = format!("{:x}", self.sha512.finalize());
        let sha1 = format!("{:x}", self.sha1.finalize());
        if expected
            .sha512
            .as_ref()
            .is_some_and(|s| !s.eq_ignore_ascii_case(&sha512))
        {
            return Err(Error::new(
                "conflict",
                "The JAR does not match its SHA-512 checksum.",
            ));
        }
        if expected
            .sha1
            .as_ref()
            .is_some_and(|s| !s.eq_ignore_ascii_case(&sha1))
        {
            return Err(Error::new(
                "conflict",
                "The JAR does not match its SHA-1 checksum.",
            ));
        }
        Ok(Verified { sha512, sha1 })
    }
}

// Hash through a pinned descriptor and recheck its metadata. The caller also
// checks that the displaced file is this inode, not a racing replacement.
pub(super) fn verify_file(mut file: File, expected: &Fingerprint) -> Result<Stat> {
    let initial = fs::fstat(&file)?;
    let size = initial.st_size as u64;
    if size > MAX_BYTES || size == 0 || expected.size_bytes != 0 && expected.size_bytes != size {
        return Err(CHANGED_FILE);
    }
    let mut hashes = Hashes::default();
    let mut buffer = [0; 64 * 1024];
    let mut remaining = size;
    while remaining > 0 {
        if (size - remaining).is_multiple_of(16 * 1024 * 1024) {
            caller_connected()?;
        }
        let len = buffer.len().min(remaining as usize);
        file.read_exact(&mut buffer[..len])
            .map_err(|_| CHANGED_FILE)?;
        hashes.update(&buffer[..len]);
        remaining -= len as u64;
    }
    hashes.finish(expected, size).map_err(|_| CHANGED_FILE)?;
    if !stream::unchanged(&initial, &fs::fstat(file)?) {
        return Err(CHANGED_FILE);
    }
    Ok(initial)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Entry {
    path: PathBuf,
    expected: Fingerprint,
}

#[derive(Serialize)]
pub(crate) struct Verification {
    verified: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    index: Option<usize>,
}

impl Verification {
    fn failed(index: usize, error: Error) -> Result<Self> {
        match error.code {
            "not_found" | "bad_request" | "conflict" => Ok(Self {
                verified: false,
                index: Some(index),
            }),
            _ => Err(error),
        }
    }
}

/// A retry may skip a dependency only if the exact file is still present.
/// Validate the whole request before hashing, then revisit each name so a
/// file swapped out while checking later entries cannot pass on its old hash.
pub(super) fn verify(root: &Path, entries: &[Entry]) -> Result<Verification> {
    if !(1..=64).contains(&entries.len()) {
        return Err(Error::REQUEST);
    }
    let mut paths = std::collections::HashSet::new();
    let mut bytes = 0;
    for entry in entries {
        validate(&entry.path)?;
        entry.expected.check().map_err(|_| Error::REQUEST)?;
        if entry.expected.size_bytes == 0 || !paths.insert(&entry.path) {
            return Err(Error::REQUEST);
        }
        bytes += entry.expected.size_bytes;
    }
    if bytes > 2 * 1024 * 1024 * 1024 {
        return Err(Error::new(
            "payload_too_large",
            "Verify at most 2 GiB of JARs at a time.",
        ));
    }
    let live = match browser::server(root) {
        Ok(dir) => dir,
        Err(error) => return Verification::failed(0, error),
    };
    let mut checked = Vec::with_capacity(entries.len());
    for (index, entry) in entries.iter().enumerate() {
        let check = browser::source(&live, &entry.path).and_then(|(file, info)| {
            if !info.is_file() {
                return Err(INVALID);
            }
            verify_file(file, &entry.expected)
        });
        match check {
            Ok(info) => checked.push(info),
            Err(error) => return Verification::failed(index, error),
        }
    }
    let current = match browser::server(root) {
        Ok(dir) => dir,
        Err(error) => return Verification::failed(0, error),
    };
    for (index, (entry, old)) in entries.iter().zip(checked).enumerate() {
        match browser::source(&current, &entry.path) {
            Ok((file, _)) if stream::unchanged(&old, &fs::fstat(&file)?) => (),
            Ok(_) => return Verification::failed(index, CHANGED),
            Err(error) => return Verification::failed(index, error),
        }
    }
    Ok(Verification {
        verified: true,
        index: None,
    })
}

#[derive(Default, Serialize)]
pub(crate) struct Removed {
    removed: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    warning: Option<&'static str>,
}

pub(super) fn remove(root: &Path, path: &Path, expected: Fingerprint) -> Result<Removed> {
    validate(path)?;
    let live = browser::server(root)?;
    let file = match browser::source(&live, path) {
        Ok((file, info)) if info.is_file() => file,
        Ok(_) => return Err(INVALID),
        Err(e) if e.code == "not_found" => return Ok(Removed::default()),
        Err(e) => return Err(e),
    };
    expected.check().map_err(|_| CHANGED_FILE)?;
    let original = verify_file(file, &expected)?;
    let (parent, name) = browser::split(path)?;
    let dir = browser::folder(&live, parent)?;
    let stage = tempfile::Builder::new()
        .prefix(".platter-jar-")
        .permissions(Permissions::from_mode(0o700))
        .tempdir_in(root.parent().ok_or(Error::REQUEST)?)?;
    let held = stage.path().join("file");
    caller_connected()?;
    let current = fs::statat(&dir, name, AtFlags::SYMLINK_NOFOLLOW)?;
    if !stream::unchanged(&original, &current) {
        return Err(CHANGED);
    }
    // unlinkat can't check an inode condition. Move first so a racing
    // replacement can be put back without deleting it or following a link.
    fs::renameat_with(&dir, name, fs::CWD, &held, RenameFlags::NOREPLACE)?;
    if !fs::statat(fs::CWD, &held, AtFlags::SYMLINK_NOFOLLOW)
        .is_ok_and(|info| stream::same(&original, &info))
    {
        if browser::publish(&held, &dir, name, CHANGED).is_err() {
            let _ = stage.keep();
            return Err(Error::new(
                "conflict",
                "The JAR changed during removal. Check the retained .platter-jar-* folder before retrying.",
            ));
        }
        return Err(CHANGED);
    }
    let warning = if dir.sync_all().is_err() || std::fs::remove_file(&held).is_err() {
        let _ = stage.keep();
        Some("JAR removed. Check disk health and the retained .platter-jar-* folder.")
    } else {
        None
    };
    Ok(Removed {
        removed: true,
        warning,
    })
}
