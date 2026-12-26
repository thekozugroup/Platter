//! One JSON request per process. The parent owns HTTP, authorization and server
//! mutations. This process never downloads a pack or handles server credentials.
mod catalog;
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
    project: Option<&'a RawValue>,
    #[serde(borrow)]
    versions: Option<&'a RawValue>,
    project_ref: Option<String>,
    game_version: Option<String>,
    loader: Option<String>,
    current_version: Option<String>,
    version_id: Option<String>,
    #[serde(default)]
    legacy: bool,
}

#[derive(Serialize)]
struct Error {
    ok: bool,
    code: &'static str,
    message: &'static str,
}

impl Error {
    const fn new(code: &'static str, message: &'static str) -> Self {
        Self {
            ok: false,
            code,
            message,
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
    let raw = data.ok_or(Error::INVALID)?.get();
    if !raw.starts_with('{') {
        return Err(Error::UPSTREAM);
    }
    serde_json::from_str(raw).map_err(|_| Error::UPSTREAM)
}

fn success(data: impl Serialize) -> Result<Vec<u8>> {
    #[derive(Serialize)]
    struct Success<T> {
        ok: bool,
        data: T,
    }
    let output = serde_json::to_vec(&Success { ok: true, data }).map_err(|_| Error::UPSTREAM)?;
    if output.len() > MAX_OUTPUT {
        return Err(Error::UPSTREAM);
    }
    Ok(output)
}

fn run(input: impl Read) -> Result<Vec<u8>> {
    let mut bytes = Vec::new();
    input
        .take(MAX_INPUT + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| Error::INVALID)?;
    if bytes.len() as u64 > MAX_INPUT {
        return Err(Error::UPSTREAM);
    }
    if bytes.iter().find(|b| !b.is_ascii_whitespace()) != Some(&b'{') {
        return Err(Error::INVALID);
    }
    let request: Request = serde_json::from_slice(&bytes).map_err(|_| Error::INVALID)?;
    match request.op {
        Operation::Search => success(catalog::search(request.response.ok_or(Error::INVALID)?)?),
        Operation::Detail | Operation::Pin => selection::resolve(request),
    }
}

fn main() -> io::Result<()> {
    let mut output = io::stdout().lock();
    match run(io::stdin().lock()) {
        Ok(bytes) => output.write_all(&bytes),
        Err(error) => Ok(serde_json::to_writer(&mut output, &error)?),
    }
}
