//! GameSpy4 status payloads. Counts must be explicit, complete decimal
//! fields. Silence, truncated frames and absent counts never mean zero.
use super::{Failure::Malformed, Result};
use serde::Serialize;
use std::collections::BTreeMap;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Basic {
    motd: String,
    game_type: String,
    map: String,
    online_players: u32,
    max_players: u32,
    host_port: u16,
    host_ip: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Full {
    #[serde(flatten)]
    basic: Basic,
    version: String,
    plugins: String,
    game_id: String,
    players: Vec<String>,
    raw: BTreeMap<String, String>,
}

// Java sends a signed decimal integer followed by a single NUL, and
// expects exactly its four big-endian bytes in the next request.
pub(super) fn challenge(bytes: &[u8]) -> Result<i32> {
    let raw = bytes.strip_suffix(&[0]).ok_or(Malformed)?;
    if raw.len() > 11 || raw.starts_with(b"+") {
        return Err(Malformed);
    }
    std::str::from_utf8(raw)
        .map_err(|_| Malformed)?
        .parse()
        .map_err(|_| Malformed)
}

fn field(data: &mut &[u8], max: usize) -> Result<String> {
    let end = data.iter().position(|byte| *byte == 0).ok_or(Malformed)?;
    if end > max {
        return Err(Malformed);
    }
    let result = String::from_utf8_lossy(&data[..end]).into_owned();
    *data = &data[end + 1..];
    Ok(result)
}

fn count(text: &str) -> Result<u32> {
    if text.len() > 10 || !text.bytes().all(|b| b.is_ascii_digit()) {
        return Err(Malformed);
    }
    text.parse::<u32>()
        .ok()
        .filter(|n| *n <= i32::MAX as u32)
        .ok_or(Malformed)
}

pub(super) fn basic(mut data: &[u8]) -> Result<Basic> {
    let motd = field(&mut data, 8192)?;
    let game_type = field(&mut data, 256)?;
    let map = field(&mut data, 4096)?;
    let online_players = count(&field(&mut data, 10)?)?;
    let max_players = count(&field(&mut data, 10)?)?;
    // The port is the only little-endian value in this response.
    let (port, rest) = data.split_first_chunk::<2>().ok_or(Malformed)?;
    let host_port = u16::from_le_bytes(*port);
    data = rest;
    let host_ip = field(&mut data, 255)?;
    if !data.is_empty() {
        return Err(Malformed);
    }
    Ok(Basic {
        motd,
        game_type,
        map,
        online_players,
        max_players,
        host_port,
        host_ip,
    })
}

pub(super) fn full(data: &[u8]) -> Result<Full> {
    // Accept the single-packet Java layout only. Never combine unrelated fragments.
    let mut data = data.strip_prefix(b"splitnum\0\x80\0").ok_or(Malformed)?;
    let mut raw = BTreeMap::new();
    loop {
        let name = field(&mut data, 64)?;
        if name.is_empty() {
            break;
        }
        if raw.len() >= 256 || matches!(name.as_str(), "__proto__" | "prototype" | "constructor") {
            return Err(Malformed);
        }
        let value = field(&mut data, 16384)?;
        if raw.insert(name, value).is_some() {
            return Err(Malformed);
        }
    }
    let get = |name: &str| raw.get(name).map(String::as_str).unwrap_or_default();
    let online_players = count(get("numplayers"))?;
    let basic = Basic {
        motd: get("hostname").into(),
        game_type: get("gametype").into(),
        map: get("map").into(),
        online_players,
        max_players: count(get("maxplayers"))?,
        host_port: match raw.get("hostport") {
            Some(value) => count(value)?.try_into().map_err(|_| Malformed)?,
            None => 0,
        },
        host_ip: get("hostip").into(),
    };
    data = data.strip_prefix(b"\x01player_\0\0").ok_or(Malformed)?;
    let mut players = Vec::new();
    loop {
        let name = field(&mut data, 128)?;
        if name.is_empty() {
            break;
        }
        if players.len() >= 4096 || players.len() >= online_players as usize {
            return Err(Malformed);
        }
        players.push(name);
    }
    if !data.is_empty() {
        return Err(Malformed);
    }
    Ok(Full {
        basic,
        players,
        version: get("version").into(),
        plugins: get("plugins").into(),
        game_id: get("game_id").into(),
        raw,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    const BASIC: &[u8] = b"Meadow\0SMP\0world\x002\x00300\0\xdd\x63127.0.0.1\0";
    const FULL:&[u8]=b"splitnum\0\x80\0hostname\0Meadow\0numplayers\x002\0maxplayers\x00300\0\0\x01player_\0\0Alex\0\0";

    #[test]
    fn challenge_is_a_whole_signed_integer() {
        for v in [0, 42, -7, i32::MIN, i32::MAX] {
            assert_eq!(challenge(format!("{v}\0").as_bytes()), Ok(v));
        }
        for v in [
            "0",
            "0\0\0",
            "1.2\0",
            "7abc\0",
            "2147483648\0",
            "-2147483649\0",
            " 7\0",
            "+3\0",
            "\0",
        ] {
            assert_eq!(challenge(v.as_bytes()), Err(Malformed));
        }
    }

    #[test]
    fn reads_basic_fields_and_partial_full_player_lists() {
        let data = basic(BASIC).unwrap();
        assert_eq!(data.host_port, 25565);
        assert_eq!(data.host_ip, "127.0.0.1");
        assert_eq!((data.online_players, data.max_players), (2, 300));
        let stat = full(FULL).unwrap();
        assert_eq!(stat.players, ["Alex"]);
        assert_eq!(stat.basic.online_players, 2);
        assert_eq!(stat.basic.max_players, 300);
    }

    #[test]
    fn all_proper_prefixes_of_both_responses_fail() {
        for end in 0..BASIC.len() {
            assert!(basic(&BASIC[..end]).is_err());
        }
        for end in 0..FULL.len() {
            assert!(full(&FULL[..end]).is_err());
        }
        assert!(full(&[FULL, &[1]].concat()).is_err());
        assert!(basic(&[BASIC, &[1]].concat()).is_err());
    }

    #[test]
    fn invalid_counts_and_reserved_or_duplicate_keys_are_rejected() {
        assert_eq!(count("0"), Ok(0));
        for text in [
            "",
            "-1",
            "1 0",
            " 1",
            "1.1",
            "2x",
            "+2",
            "4294967296",
            "2147483648",
            "１２",
        ] {
            assert_eq!(count(text), Err(Malformed));
        }
        for key in ["__proto__", "constructor", "prototype", "maxplayers"] {
            let bytes = [&FULL[..11], format!("{key}\x001\0").as_bytes(), &FULL[11..]].concat();
            assert!(full(&bytes).is_err());
        }
    }

    #[test]
    fn requires_the_player_section_even_for_zero_players() {
        let mut data =
            b"splitnum\0\x80\0numplayers\x000\0maxplayers\x0020\0\0\x01player_\0\0".to_vec();
        assert!(full(&data).is_err());
        data.push(0);
        assert_eq!(full(&data).unwrap().players.len(), 0);
        data.pop();
        data.extend_from_slice(b"Alex\0\0");
        assert!(full(&data).is_err());
    }
}
