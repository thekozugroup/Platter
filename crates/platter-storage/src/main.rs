//! Internal worker protocol, one UTF-8 JSON object on stdin per invocation.
//! The API supplies trusted absolute paths, claims the backup and holds the
//! server's lifecycle lock with the game stopped throughout a restore.
//!
//!   {"op":"usage","root":"/data/servers/srv_abc"}
//!   {"op":"restore","root":"/data/servers/srv_abc","archive":"/data/backups/srv_abc/b.tar.gz",
//!    "checksum":"<lowercase SHA-256>","truncate":false,"maxBytes":2147483648}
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
    Usage {
        root: PathBuf,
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

#[derive(Default, Serialize)]
struct Stats {
    bytes: u64,
    entries: u64,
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

fn run() -> Result<Stats> {
    let mut bytes = Vec::new();
    io::stdin()
        .lock()
        .take(16385)
        .read_to_end(&mut bytes)
        .map_err(|_| Error::REQUEST)?;
    if bytes.len() > 16384 {
        return Err(Error::REQUEST);
    }
    let request: Request = serde_json::from_slice(&bytes).map_err(|_| Error::REQUEST)?;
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
        data: Stats,
    }
    let mut output = io::stdout().lock();
    match run() {
        Ok(data) => serde_json::to_writer(&mut output, &Success { ok: true, data })?,
        Err(error) => serde_json::to_writer(&mut output, &error)?,
    }
    output.flush()
}
