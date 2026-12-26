//! Internal worker protocol. One UTF-8 JSON control object per invocation.
//! The API supplies trusted absolute paths, claims the backup and holds the
//! server's lifecycle lock with the game stopped throughout a restore.
//!
//!   {"op":"read","root":"/data/servers/srv_abc","path":"latest.log","maxBytes":8388608}
//!   {"op":"editor","root":"/data/servers/srv_abc","path":"latest.log","maxBytes":8388608}
//!   {"op":"write","root":"/data/servers/srv_abc","path":"server.properties",
//!    "maxBytes":2147483648,"createOnly":false,"blueprint":true}
//!   {"op":"mkdir","root":"/data/servers/srv_abc","path":"plugins"}
//!   {"op":"rename","root":"/data/servers/srv_abc","from":"a","to":"b"}
//!   {"op":"copy","root":"/data/servers/srv_abc","from":"a","to":"b","maxBytes":2147483648}
//!   {"op":"delete","root":"/data/servers/srv_abc","paths":["a","b"]}
//!   {"op":"copyjar","root":"/data/servers/srv_abc","journal":".platter-jar-X1y2Z3",
//!    "path":"mods/a.jar","restore":false,"expected":{"sizeBytes":123,"sha512":"<hex>"}}
//!   {"op":"removejar","root":"/data/servers/srv_abc","path":"mods/a.jar",
//!    "expected":{"sizeBytes":123,"sha512":"<hex>","sha1":null}}
//!   {"op":"checkpackjars","root":"/data/servers/srv_abc","entries":[
//!    {"path":"mods/a.jar","expected":{"sizeBytes":123,"sha512":"<hex>"}}]}
//!   {"op":"checkPackConfig","root":"/data/servers/srv_abc","plan":{"omitted":0,
//!    "entries":[{"path":"config/a.cfg","current":{"size":0,"sha256":"<hex>"}}]}}
//!   {"op":"verifyjar","root":"/data/servers/srv_abc","entries":[
//!    {"path":"mods/a.jar","expected":{"sizeBytes":123,"sha512":"<hex>","sha1":null}}]}
//!   {"op":"usage","root":"/data/servers/srv_abc"}
//!   {"op":"worldVersion","root":"/data/servers/srv_abc","level":"world","overrideProperties":true}
//!   {"op":"factorioSave","root":"/data/servers/srv_abc","saveName":"_autosave1",
//!    "loadLatest":true,"generateNew":true}
//!   {"op":"roster","root":"/data/servers/srv_abc","scope":"players"}
//!   {"op":"roster","root":"/data/servers/srv_abc","scope":"players","projection":"settings"}
//!   {"op":"roster","root":"/data/servers/srv_abc","scope":"properties","projection":"rcon"}
//!   Roster projection is private. settings selects max-players and white-list.
//!   rcon and all may return a password. Never log these worker responses.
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
//!   {"op":"finishbackup","root":"/data/backups/srv_abc","id":"bak_abc",
//!    "receipt":"<receipt from backup>","publish":true}
//!   {"op":"inventory","root":"/data/backups","serverId":"srv_abc",
//!    "records":[{"id":"bak_abc","completed":true,"sizeBytes":123}]}
//!   {"op":"removebackup","root":"/data/backups/srv_abc","id":"bak_abc"}
//!   {"op":"verifybackup","root":"/data/servers/srv_abc","archive":"/data/backups/srv_abc/b.tar.gz",
//!    "checksum":"<lowercase SHA-256>","sizeBytes":12345,"maxBytes":2147483648}
//!   {"op":"restore","root":"/data/servers/srv_abc","archive":"/data/backups/srv_abc/b.tar.gz",
//!    "checksum":"<lowercase SHA-256>","truncate":false,"maxBytes":2147483648}
//!
//! Read returns a JSON line with data {sizeBytes,bytes}, then raw bytes from
//! one pinned file. maxBytes=null requires an exact-length download. A numeric
//! cap requests a preview, which may end early if a log is truncated.
//! Readbackup takes {root,path,checksum,sizeBytes} with a recorded SHA-256
//! and optional expected size. Only this operation may emit progress lines
//! {"checking":N} before the final JSON header. N is the cumulative number
//! of bytes hashed so far, strictly increasing, every 64 MiB or after 10s
//! of reading. The final header includes the verified sha256. After
//! success, an in-place edit can still abort the stream before the last
//! 64 KiB. Check the exit status and the exact byte count.
//! Editor reads at most 8 MiB before acknowledging {sizeBytes,bytes,sha256?}.
//! bytes is the raw prefix read. Only complete UTF-8 without NUL gets a digest.
//! A single JSON string follows, replacing malformed UTF-8 for display only.
//! Write requires one compact JSON line followed by binary frames. Each is
//! a big-endian u32 length and 1..=1048576 bytes. Only a zero length followed
//! by EOF commits. Never send that marker on abort or a truncated multipart
//! upload. Only blueprint writes may create missing parent directories.
//! A write may include ifSha256 for the complete original file. The worker
//! streams the digest immediately before publication. The limit is 8 MiB,
//! 256 KiB for server.properties and 2 MiB for .platter/mods.json. Only
//! the manifest accepts blueprint=true with this field. A disappeared or
//! stale revision is a conflict, never permission to create a new file.
//! An optional write field jar:{expected,previous?} limits managed artifacts
//! to 256 MiB. Each fingerprint is {sizeBytes,sha512,sha1}. A zero size means
//! unknown. All supplied digests must match. A previous fingerprint is
//! mandatory for replacement and forbidden for createOnly. Verified writes
//! additionally return both computed digests. Removejar returns {removed,
//! warning?} and never removes a directory or follows a link.
//! Copyjar moves no bytes through stdin/stdout. The trusted API creates a
//! private journal beside the server. Only an initially absent live source
//! returns {copied:false}. Success returns {copied:true,sizeBytes,warning?}.
//! Restore reverses the copy and requires an empty
//! slot unless previous identifies the current live JAR. Both operations
//! enforce the same checks and 256 MiB ceiling as a managed JAR upload.
//! Checkpackjars checks 1..2048 required direct mods/*.jar entries,
//! at most 256 MiB each, 4 GiB total. The ordered results contain no paths
//! or hashes. Incomplete checks leave unverifiable items unchecked.
//! Optional versionId (8 alphanumeric bytes) also compares the fixed installer
//! record and permits an empty JAR plan, which always has complete=false.
//! knownOtherJars (0..4096 paths, 512 KiB serialized) opts into a separate
//! read-only scan of the first-level mods directory, even for an empty
//! required plan. extraJars is absent without opt-in, null if unavailable,
//! or a count plus at most 30 path examples. These are not removal advice.
//! checkPackConfig inspects only config/ and defaultconfigs/ from a private
//! comparison plan. At least one of current/target is required per entry.
//! Max 512 files and 256 MiB per side. Returns aggregate counts and bounded
//! issue samples only. No directory enumeration, hashes or local contents.
//! Verifyjar reads 1..64 existing artifacts, at most 2 GiB combined. Sizes
//! must be known. Check data.verified, not just ok: a missing or changed
//! entry returns {verified:false,index} with its zero-based request index.
//!
//! Mkdir, rename and copy require a new destination and return its metadata
//! {type,sizeBytes,mode,modifiedMs,text,warning?}. Copy rejects links. Rename
//! and delete act on a final link itself, never a linked parent. Delete
//! preflights all paths and returns {deleted,warning?}, skipping missing names.
//! A recursive delete is not atomic. A concurrent change or interruption
//! during its second pass may leave part of the requested tree in place.
//!
//! List accepts a normalized relative directory ("" for root), limits 1–200,
//! and the legacy first page of 4096. It returns {total,unavailable,entries}
//! with directory, file and symlink metadata, never file contents. Total counts
//! matching entries before paging. Unavailable counts unrepresentable names,
//! unsafe file types and entries lost to concurrent changes. The JSON page is
//! capped at 8 MiB. See storage/list.rs for the ordering and filters.
//!
//! Roster scopes are players (ops, whitelist, bans), whitelist (whitelist)
//! or bans (bans, ips). Each requested file returns {status:"ready",entries}
//! or {status:"missing"|"unavailable"}. Entries carry name and only the
//! level, source or reason relevant to that view. Cap each file at 2 MiB
//! and 10,000 records. Invalid data never becomes an empty list.
//!
//! Compress and extract are file manager operations. The API excludes other
//! edits and passes normalized server-relative paths ("" means the root).
//! Compress writes a new tar.gz and returns backup stats. Extract reads plain
//! tar or gzip, returns uncompressed stats, and never replaces existing leaves.
//! A new destination appears as a single rename. Existing directories merge
//! in batches after full validation. See browser.rs for the rollback policy.
//!
//! Backup writes a complete .part file outside the server tree, creating
//! missing private directories as needed. maxBytes limits uncompressed file
//! bytes. Backup returns compressed bytes, checksum (lowercase SHA-256) and
//! an opaque receipt identifying the staged file. Finishbackup promotes it
//! without overwriting, or discards it if publish is false. Both check the
//! receipt before touching the file. Check warning for a failed directory
//! sync after rename. All operations count entries excluding root.
//! Inventory checks one server's archive metadata. A partial report or
//! file size match cannot establish integrity or authorize removal.
//! Removebackup deletes one regular archive below a private per-server backup
//! directory. An absent directory or archive counts as an idempotent success.
//! Verifybackup checks the recorded compressed size (nullable for legacy
//! rows), SHA-256 and the full restore stream without creating a stage or
//! opening the server tree. It returns expanded bytes and entries, including
//! implicit parents. It cannot predict free space or conflicts in a merge.
//! Restore checks its own stream again, even after successful verification.
//! Removeserver accepts two configured parents and one srv_ id. Preflight both
//! trees, then unlink without following links. Missing roots allow safe retries.
//! Linux requires openat2(NO_XDEV) or statx mount IDs. macOS checks devices.
//! Recovery checks only the trusted servers parent at API startup. It counts
//! retained restore, upload and JAR directories without touching their contents.
//! Log data.warning for an admin on recovery or when a committed restore
//! could not confirm the exchange was durable or clean up the old world.
//!
//! worldVersion reads only the selected Java save while stopped. Only known
//! includes version (a stable numeric label) and dataVersion. Missing, ambiguous,
//! unsupported or unavailable must not be treated as evidence of compatibility.
//!
//! launchRoot checks a server or private mount-probe directory by descriptor.
//! Only first installation and the probe may request initialization. The
//! opaque identity is for one operation, never a persistent server identifier.
//!
//! stdout: {"ok":true,"data":{"bytes":123,"entries":2}} or
//! {"ok":false,"code":"conflict","message":"..."}. No paths or file contents
//! are included in errors. The caller must wait for process exit before releasing
//! the lock. A timeout or disconnected pipe does not prove a failed commit.
#[cfg(any(target_os = "linux", target_os = "macos"))]
mod storage;

use serde::{Deserialize, Serialize};
use std::io::{self, BufRead, Read, Write};
use std::path::PathBuf;

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "lowercase", deny_unknown_fields)]
enum Request {
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    Inventory(storage::inventory::Options),
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    List(storage::list::Options),
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    #[serde(rename = "factorioSave")]
    FactorioSave(storage::factorio::Options),
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    #[serde(rename = "worldVersion")]
    WorldVersion {
        root: PathBuf,
        level: String,
        #[serde(rename = "overrideProperties")]
        override_properties: bool,
    },
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    #[serde(rename = "launchRoot")]
    LaunchRoot {
        root: PathBuf,
        initialize: bool,
    },
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    Roster {
        root: PathBuf,
        scope: storage::roster::Scope,
        projection: Option<storage::roster::Projection>,
    },
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    Write(storage::stream::WriteOptions),
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    #[serde(rename = "checkPackConfig")]
    CheckPackConfig {
        root: PathBuf,
        #[serde(deserialize_with = "storage::packconfig::object")]
        plan: storage::packconfig::Plan,
    },
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    Checkpackjars {
        root: PathBuf,
        entries: Vec<storage::packjars::Entry>,
        #[serde(rename = "knownOtherJars", default)]
        known_other_jars: storage::packjars::Inventory,
        #[serde(rename = "versionId")]
        version_id: Option<String>,
    },
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    Verifyjar {
        root: PathBuf,
        entries: Vec<storage::jar::Entry>,
    },
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    Copyjar(storage::jar::CopyOptions),
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    Removejar {
        root: PathBuf,
        path: PathBuf,
        expected: storage::jar::Fingerprint,
    },
    Editor {
        root: PathBuf,
        path: PathBuf,
        #[serde(rename = "maxBytes")]
        max_bytes: u64,
    },
    Read {
        root: PathBuf,
        path: PathBuf,
        #[serde(rename = "maxBytes", deserialize_with = "Option::deserialize")]
        max_bytes: Option<u64>,
    },
    Readbackup {
        root: PathBuf,
        path: PathBuf,
        checksum: String,
        #[serde(rename = "sizeBytes", deserialize_with = "Option::deserialize")]
        size_bytes: Option<u64>,
    },
    Mkdir {
        root: PathBuf,
        path: PathBuf,
    },
    Rename {
        root: PathBuf,
        from: PathBuf,
        to: PathBuf,
    },
    Copy {
        root: PathBuf,
        from: PathBuf,
        to: PathBuf,
        #[serde(rename = "maxBytes")]
        max_bytes: u64,
    },
    Delete {
        root: PathBuf,
        paths: Vec<PathBuf>,
    },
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
    Finishbackup {
        root: PathBuf,
        id: String,
        receipt: String,
        publish: bool,
    },
    Removeserver {
        #[serde(rename = "serversRoot")]
        servers_root: PathBuf,
        #[serde(rename = "backupsRoot")]
        backups_root: PathBuf,
        #[serde(rename = "serverId")]
        server_id: String,
    },
    Removebackup {
        root: PathBuf,
        id: String,
    },
    Verifybackup {
        root: PathBuf,
        archive: PathBuf,
        checksum: String,
        #[serde(rename = "sizeBytes")]
        size_bytes: Option<u64>,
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
    Inventory(storage::inventory::Report),
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    List(storage::list::Page),
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    FactorioSave(storage::factorio::Plan),
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    WorldVersion(storage::world::Report),
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    LaunchRoot {
        identity: String,
    },
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    Roster(storage::roster::Roster),
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    Read(storage::stream::Download),
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    Editor(storage::stream::Editor),
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    Written(storage::stream::Written),
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    Edited(storage::list::Edited),
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    Deleted(storage::edit::Deleted),
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    Copied(storage::jar::Copied),
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    Removed(storage::jar::Removed),
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    PackConfig(storage::packconfig::Report),
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    PackJars(storage::packjars::Report),
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    Verification(storage::jar::Verification),
}

#[derive(Default, Serialize)]
struct Stats {
    bytes: u64,
    entries: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    checksum: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    receipt: Option<String>,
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
    // Compress and delete accept 500 paths of 1024 possibly JSON-escaped UTF-16 units.
    const MAX_INPUT: usize = 3 * 1024 * 1024;
    let mut bytes = Vec::new();
    let mut input = io::stdin().lock().take(MAX_INPUT as u64 + 1);
    input
        .read_until(b'\n', &mut bytes)
        .map_err(|_| Error::REQUEST)?;
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    if bytes.ends_with(b"\n")
        && bytes.len() <= 96 * 1024
        && let Ok(Request::Write(options)) = serde_json::from_slice(&bytes)
    {
        return storage::stream::write(options, input.into_inner()).map(Output::Written);
    }
    // Preserve support for ordinary JSON with whitespace and reject trailing frames.
    input.read_to_end(&mut bytes).map_err(|_| Error::REQUEST)?;
    if bytes.len() > MAX_INPUT {
        return Err(Error::REQUEST);
    }
    let request: Request = serde_json::from_slice(&bytes).map_err(|_| Error::REQUEST)?;
    let limit = match &request {
        Request::Compress { .. } | Request::Delete { .. } => MAX_INPUT,
        #[cfg(any(target_os = "linux", target_os = "macos"))]
        Request::CheckPackConfig { .. } => 576 * 1024,
        #[cfg(any(target_os = "linux", target_os = "macos"))]
        Request::Checkpackjars { .. } => 2 * 1024 * 1024,
        _ => 96 * 1024,
    };
    if bytes.len() > limit {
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
    struct Success<'a> {
        ok: bool,
        data: &'a Output,
    }
    let result = run();
    let mut output = io::stdout().lock();
    match &result {
        Ok(data) => serde_json::to_writer(&mut output, &Success { ok: true, data })?,
        Err(error) => serde_json::to_writer(&mut output, error)?,
    }
    writeln!(output)?;
    output.flush()?;
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    // After the header, an I/O error must never append JSON to file contents.
    match result {
        Ok(Output::Read(body)) => body.send(&mut output)?,
        Ok(Output::Editor(body)) => body.send(&mut output)?,
        _ => {}
    }
    Ok(())
}
