//! Internal worker protocol, one UTF-8 JSON object on stdin per invocation.
//! The API supplies trusted absolute paths, claims the backup and holds the
//! server's lifecycle lock with the game stopped throughout a restore.
//!
//!   {"op":"usage","root":"/data/servers/srv_abc"}
//!   {"op":"list","root":"/data/servers/srv_abc","directory":"world","search":"",
//!    "sort":"name","direction":"asc","offset":0,"limit":100,
//!    "maxEditBytes":5242880,"binaryExtensions":[".jar",".dat"]}
//!   {"op":"compress","root":"/data/servers/srv_abc","paths":["world","config/settings.ini"],
//!    "destination":"manual.tar.gz","maxBytes":2147483648}
//!   {"op":"extract","root":"/data/servers/srv_abc","archive":"manual.tar.gz",
//!    "destination":"restored","maxBytes":2147483648}
//!   {"op":"recovery","root":"/data/servers"}
//!   {"op":"backup","root":"/data/servers/srv_abc","archive":"/data/backups/srv_abc/b.tar.gz.part",
//!    "ignore":["*.log","cache/**"],"maxBytes":2147483648}
//!   {"op":"restore","root":"/data/servers/srv_abc","archive":"/data/backups/srv_abc/b.tar.gz",
//!    "checksum":"<lowercase SHA-256>","truncate":false,"maxBytes":2147483648}
//!
//! List accepts a normalized relative directory ("" for root), limits 1–200,
//! and the legacy first page of 4096. It returns {total,unavailable,entries}
//! with directory, file and symlink metadata, never file contents. Total counts
//! matching entries before paging. Unavailable counts unrepresentable names,
//! unsafe file types and entries lost to concurrent changes. Only list permits
//! up to 8 MiB of stdout. See storage/list.rs for the ordering and filters.
//!
//! Compress and extract are file manager operations. The API excludes other
//! edits and passes normalized server-relative paths ("" means the root).
//! Compress writes a new tar.gz and returns backup stats. Extract reads plain
//! tar or gzip, returns uncompressed stats, and never replaces existing leaves.
//! A new destination appears as a single rename. Existing directories merge
//! in batches after full validation. See browser.rs for the rollback policy.
//!
//! Backup requires a private existing destination directory outside the
//! server tree. Only a complete archive is published, without overwriting.
//! On success the API promotes the .part file. maxBytes limits uncompressed
//! file bytes. Backup returns compressed bytes and an additional checksum
//! field (lowercase SHA-256). All operations count entries excluding root.
//! Recovery checks only the trusted servers parent at API startup. It counts
//! retained restore directories without reading or changing their contents.
//! Log data.warning for an admin on recovery or when a committed restore
//! could not confirm the exchange was durable or clean up the old world.
//!
//! stdout: {"ok":true,"data":{"bytes":123,"entries":2}} or
//! {"ok":false,"code":"conflict","message":"..."}. No paths or file contents
//! are included in errors. The caller must wait for process exit before releasing
//! the lock. A timeout or disconnected pipe does not prove a failed commit.
#[cfg(any(target_os = "linux", target_os = "macos"))]
mod storage;

use serde::{Deserialize, Serialize};
use std::io::{self, Read, Write};
use std::path::PathBuf;

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "lowercase", deny_unknown_fields)]
enum Request {
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    List(storage::list::Options),
    Compress {
        root: PathBuf,
        paths: Vec<PathBuf>,
        destination: PathBuf,
        #[serde(rename = "maxBytes")]
        max_bytes: u64,
    },
    Extract {
        root: PathBuf,
        archive: PathBuf,
        destination: PathBuf,
        #[serde(rename = "maxBytes")]
        max_bytes: u64,
    },
    Usage {
        root: PathBuf,
    },
    Recovery {
        root: PathBuf,
    },
    Backup {
        root: PathBuf,
        archive: PathBuf,
        #[serde(default)]
        ignore: Vec<String>,
        #[serde(rename = "maxBytes")]
        max_bytes: u64,
    },
    Restore {
        root: PathBuf,
        archive: PathBuf,
        checksum: String,
        truncate: bool,
        #[serde(rename = "maxBytes")]
        max_bytes: u64,
    },
}

#[derive(Serialize)]
#[serde(untagged)]
enum Output {
    Stats(Stats),
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    List(storage::list::Page),
}

#[derive(Default, Serialize)]
struct Stats {
    bytes: u64,
    entries: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    checksum: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    warning: Option<&'static str>,
}

#[derive(Serialize)]
struct Error {
    ok: bool,
    code: &'static str,
    message: &'static str,
}

type Result<T> = std::result::Result<T, Error>;

impl Error {
    const fn new(code: &'static str, message: &'static str) -> Self {
        Self {
            ok: false,
            code,
            message,
        }
    }
    const REQUEST: Self = Self::new("bad_request", "Invalid storage request.");
    const UNSUPPORTED: Self = Self::new(
        "service_unavailable",
        "This platform cannot safely exchange server directories.",
    );
}

fn run() -> Result<Output> {
    // Compress accepts 500 paths of 1024 possibly JSON-escaped UTF-16 units.
    const MAX_INPUT: usize = 3 * 1024 * 1024;
    let mut bytes = Vec::new();
    io::stdin()
        .lock()
        .take(MAX_INPUT as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| Error::REQUEST)?;
    if bytes.len() > MAX_INPUT {
        return Err(Error::REQUEST);
    }
    let request: Request = serde_json::from_slice(&bytes).map_err(|_| Error::REQUEST)?;
    if bytes.len() > 96 * 1024 && !matches!(request, Request::Compress { .. }) {
        return Err(Error::REQUEST);
    }
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    return storage::run(request);
    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    {
        let _ = request;
        Err(Error::UNSUPPORTED)
    }
}

fn main() -> io::Result<()> {
    #[derive(Serialize)]
    struct Success {
        ok: bool,
        data: Output,
    }
    let mut output = io::stdout().lock();
    match run() {
        Ok(data) => serde_json::to_writer(&mut output, &Success { ok: true, data })?,
        Err(error) => serde_json::to_writer(&mut output, &error)?,
    }
    output.flush()
}
