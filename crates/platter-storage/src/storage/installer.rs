//! mc-image-helper writes this file after processing the Modrinth pack.
//! It is game-controlled, advisory metadata. Compare only the fetched release
//! ID, never the index author's version label. Never follow the listed files.
use super::observation::{self, Directory};
use super::{CHANGED, REGULAR, teardown};
use crate::Result;
use rustix::fs::{self, OFlags, Stat};
use serde::{Deserialize, Serialize};
use std::ffi::CString;
use std::fs::File;
use std::io::Read;
use std::os::fd::AsFd;
use std::path::Path;

const NAME: &str = ".modrinth-modpack-manifest.json";
const MAX_BYTES: u64 = 1024 * 1024;

#[derive(Clone, Copy, Debug, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub(super) enum Record {
    Same,
    Different,
    Missing,
    Unavailable,
}

pub(super) fn valid_id(id: &str) -> bool {
    id.len() == 8 && id.bytes().all(|b| b.is_ascii_alphanumeric())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Manifest {
    version_id: String,
}

pub(super) struct Snapshot {
    status: Record,
    stamp: Option<Stat>,
}

impl Snapshot {
    pub(super) fn read(root: &Directory, expected: &str) -> Result<Self> {
        let stamp = root.stat(NAME)?;
        let Some(info) = stamp else {
            return Ok(Self {
                status: Record::Missing,
                stamp,
            });
        };
        let size = u64::try_from(info.st_size).map_err(|_| CHANGED)?;
        if !(1..=MAX_BYTES).contains(&size) || !root.regular(NAME, &info)? {
            return Err(CHANGED);
        }
        let name = CString::new(NAME).map_err(|_| CHANGED)?;
        let fd = teardown::checked_open(root.file.as_fd(), &name, REGULAR | OFlags::NOCTTY)?;
        if !observation::same(&info, &fs::fstat(&fd)?) {
            return Err(CHANGED);
        }
        let mut file = File::from(fd);
        let mut data = vec![0; size as usize];
        file.read_exact(&mut data)?;
        // A derived struct can also deserialize a positional array.
        let json = std::str::from_utf8(&data).map_err(|_| CHANGED)?;
        if !json.trim_start().starts_with('{') {
            return Err(CHANGED);
        }
        let record: Manifest = serde_json::from_str(json).map_err(|_| CHANGED)?;
        if !valid_id(&record.version_id) || !observation::same(&info, &fs::fstat(&file)?) {
            return Err(CHANGED);
        }
        let status = if record.version_id == expected {
            Record::Same
        } else {
            Record::Different
        };
        Ok(Self { status, stamp })
    }

    // Do not discard an otherwise valid JAR report if the record was absent,
    // malformed, inaccessible, or changed while hashing the server files.
    pub(super) fn confirm(self, path: &Path, original: &Directory) -> Record {
        let Ok(root) = observation::server_dir(path) else {
            return Record::Unavailable;
        };
        if root.stamp.st_dev != original.stamp.st_dev || root.stamp.st_ino != original.stamp.st_ino
        {
            return Record::Unavailable;
        }
        match (self.stamp, root.stat(NAME)) {
            (None, Ok(None)) => Record::Missing,
            (Some(a), Ok(Some(b)))
                if observation::same(&a, &b) && matches!(root.regular(NAME, &b), Ok(true)) =>
            {
                self.status
            }
            _ => Record::Unavailable,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn changed_and_new_records_are_unavailable_after_the_scan() {
        let root = tempfile::tempdir().unwrap();
        let server =
            observation::server_dir(root.path()).unwrap_or_else(|e| panic!("{}", e.message));
        let path = root.path().join(NAME);
        let capture =
            || Snapshot::read(&server, "Pack1234").unwrap_or_else(|e| panic!("{}", e.message));
        let missing = capture();
        fs::write(&path, br#"{"versionId":"Pack1234"}"#).unwrap();
        assert_eq!(missing.confirm(root.path(), &server), Record::Unavailable);
        let old = capture();
        fs::write(&path, br#"{"versionId":"Other123"} "#).unwrap();
        assert_eq!(old.confirm(root.path(), &server), Record::Unavailable);
        let old = capture();
        fs::rename(&path, root.path().join("other")).unwrap();
        fs::write(&path, br#"{"versionId":"Other123"} "#).unwrap();
        assert_eq!(old.confirm(root.path(), &server), Record::Unavailable);
        let empty = tempfile::tempdir().unwrap();
        let record = capture();
        assert_eq!(record.confirm(empty.path(), &server), Record::Unavailable);
    }
}
