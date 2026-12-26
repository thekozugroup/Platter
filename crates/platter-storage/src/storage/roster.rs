//! One fixed group of Minecraft roster files per API view. A missing file
//! before first boot differs from a malformed, inaccessible or changing file.
//! Never report a partial list as a complete membership answer.
use super::{browser, stream};

use rustix::fs::{self, AtFlags};
use rustix::io::Errno;
use serde::de::{self, Deserializer, SeqAccess, Visitor};
use serde::{Deserialize, Serialize};
use std::fmt;
use std::fs::File;
use std::io::Read;
use std::path::Path;

const LIMIT: u64 = 2 * 1024 * 1024;
const MAX_ROWS: usize = 10_000;

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Scope {
    Players,
    Whitelist,
    Bans,
}

#[derive(Default, Serialize)]
pub(crate) struct Roster {
    #[serde(skip_serializing_if = "Option::is_none")]
    ops: Option<Report>,
    #[serde(skip_serializing_if = "Option::is_none")]
    whitelist: Option<Report>,
    #[serde(skip_serializing_if = "Option::is_none")]
    bans: Option<Report>,
    #[serde(skip_serializing_if = "Option::is_none")]
    ips: Option<Report>,
}

#[derive(Serialize)]
#[serde(tag = "status", rename_all = "lowercase")]
enum Report {
    Ready { entries: Vec<Entry> },
    Missing,
    Unavailable,
}

#[derive(Serialize)]
struct Entry {
    name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    level: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    source: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    reason: Option<String>,
}

// Unknown fields, e.g. UUIDs, are never copied to the response.
#[derive(Deserialize)]
struct Row {
    name: Option<String>,
    ip: Option<String>,
    level: Option<f64>,
    source: Option<String>,
    reason: Option<String>,
}

// Derived structs can also deserialize from positional arrays. Minecraft
// requires named JSON objects. Keep unknown keys ignorable without first
// materializing them as a generic JSON tree.
struct ObjectOnly;
impl<'de> de::DeserializeSeed<'de> for ObjectOnly {
    type Value = Row;
    fn deserialize<D: Deserializer<'de>>(self, decoder: D) -> Result<Self::Value, D::Error> {
        decoder.deserialize_map(self)
    }
}

impl<'de> Visitor<'de> for ObjectOnly {
    type Value = Row;
    fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("a roster object")
    }
    fn visit_map<A: de::MapAccess<'de>>(self, map: A) -> Result<Row, A::Error> {
        Row::deserialize(de::value::MapAccessDeserializer::new(map))
    }
}

#[derive(Clone, Copy)]
enum Role {
    Operator,
    Whitelist,
    PlayerFlag,
    PlayerBan,
    IpBan,
}

impl Role {
    fn filename(self) -> &'static str {
        match self {
            Self::Operator => "ops.json",
            Self::Whitelist => "whitelist.json",
            Self::PlayerFlag | Self::PlayerBan => "banned-players.json",
            Self::IpBan => "banned-ips.json",
        }
    }

    fn project(self, row: Row) -> Option<Entry> {
        let name = if matches!(self, Self::IpBan) {
            row.ip
        } else {
            row.name
        }?;
        if name.is_empty()
            || name.encode_utf16().count() > 128
            || name.chars().any(char::is_control)
        {
            return None;
        }
        let mut entry = Entry {
            name,
            level: None,
            source: None,
            reason: None,
        };
        if matches!(self, Self::Operator) {
            entry.level = row
                .level
                .filter(|n| n.fract() == 0.0 && n.abs() < 9_007_199_254_740_992.0)
                .map(|n| n as i64);
        }
        if matches!(self, Self::PlayerBan | Self::IpBan) {
            entry.source = row.source.filter(|s| !s.is_empty());
        }
        if matches!(self, Self::PlayerFlag | Self::PlayerBan | Self::IpBan) {
            entry.reason = row.reason.filter(|s| !s.is_empty());
        }
        if entry
            .source
            .as_ref()
            .is_some_and(|s| s.encode_utf16().count() > 256)
            || entry
                .reason
                .as_ref()
                .is_some_and(|s| s.encode_utf16().count() > 4096)
        {
            return None;
        }
        Some(entry)
    }
}

impl<'de> Visitor<'de> for Role {
    type Value = Vec<Entry>;
    fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("an array of Minecraft roster entries")
    }
    fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
        // A byte cap alone would permit hundreds of thousands of short,
        // empty objects. Stop at the row limit as the array is decoded.
        let mut entries = Vec::new();
        while let Some(row) = seq.next_element_seed(ObjectOnly)? {
            if entries.len() == MAX_ROWS {
                return Err(de::Error::custom("roster limit"));
            }
            entries.push(
                self.project(row)
                    .ok_or_else(|| de::Error::custom("invalid roster entry"))?,
            );
        }
        Ok(entries)
    }
}

fn parse(bytes: &[u8], role: Role) -> Option<Report> {
    std::str::from_utf8(bytes).ok()?;
    let mut json = serde_json::Deserializer::from_slice(bytes);
    let entries = (&mut json).deserialize_seq(role).ok()?;
    json.end().ok()?;
    let result = Report::Ready { entries };
    (serde_json::to_vec(&result).ok()?.len() as u64 <= LIMIT).then_some(result)
}

fn report(live: Option<&File>, role: Role) -> Report {
    let Some(live) = live else {
        return Report::Missing;
    };
    let name = role.filename();
    let first = match fs::statat(live, name, AtFlags::SYMLINK_NOFOLLOW) {
        Err(Errno::NOENT) => return Report::Missing,
        Err(_) => return Report::Unavailable,
        Ok(info) => info,
    };
    let Ok((file, meta)) = browser::source(live, Path::new(name)) else {
        return Report::Unavailable;
    };
    if !meta.is_file()
        || meta.len() > LIMIT
        || !fs::fstat(&file).is_ok_and(|now| stream::unchanged(&first, &now))
    {
        return Report::Unavailable;
    }
    let mut bytes = Vec::with_capacity(meta.len() as usize);
    if file.take(meta.len() + 1).read_to_end(&mut bytes).is_err()
        || bytes.len() as u64 != meta.len()
        || !fs::statat(live, name, AtFlags::SYMLINK_NOFOLLOW)
            .is_ok_and(|now| stream::unchanged(&first, &now))
    {
        return Report::Unavailable;
    }
    parse(&bytes, role).unwrap_or(Report::Unavailable)
}

pub(super) fn read(root: &Path, scope: Scope) -> crate::Result<Roster> {
    let server = match browser::server(root) {
        Ok(root) => Some(root),
        Err(error) if error.code == "not_found" => None,
        Err(error) => return Err(error),
    };
    let get = |role| Some(report(server.as_ref(), role));
    Ok(match scope {
        Scope::Players => Roster {
            ops: get(Role::Operator),
            whitelist: get(Role::Whitelist),
            bans: get(Role::PlayerFlag),
            ips: None,
        },
        Scope::Whitelist => Roster {
            whitelist: get(Role::Whitelist),
            ..Roster::default()
        },
        Scope::Bans => Roster {
            bans: get(Role::PlayerBan),
            ips: get(Role::IpBan),
            ..Roster::default()
        },
    })
}
