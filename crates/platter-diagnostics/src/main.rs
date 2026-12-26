//! Read one bounded {game,lines} document in chronological order. This worker
//! reports a pattern at an input index, never the log text or a cause of exit.
//! The caller owns log access and any user-facing guidance.
mod classify;
mod prefix;

use classify::Code;
use serde::{Deserialize, Serialize, de};
use std::io::{self, Read, Write};

const MAX_BYTES: usize = 4 * 1024 * 1024;
const MAX_LINES: usize = 500;
const MAX_LINE: usize = 8192;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Request {
    game: String,
    #[serde(deserialize_with = "lines")]
    lines: Vec<String>,
}

// Reject dense arrays during parsing, not after allocating one String
// per entry. Lengths apply to decoded UTF-8, including escape sequences.
fn lines<'de, D: de::Deserializer<'de>>(d: D) -> Result<Vec<String>, D::Error> {
    struct Lines;
    impl<'de> de::Visitor<'de> for Lines {
        type Value = Vec<String>;
        fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
            f.write_str("bounded log lines")
        }
        fn visit_seq<A: de::SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
            let mut lines = Vec::new();
            while let Some(line) = seq.next_element::<String>()? {
                if lines.len() == MAX_LINES || line.len() > MAX_LINE {
                    return Err(de::Error::custom("invalid log size"));
                }
                lines.push(line);
            }
            Ok(lines)
        }
    }
    d.deserialize_seq(Lines)
}

#[derive(Serialize)]
struct Finding {
    code: Code,
    line: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    java: Option<u8>,
}

fn inspect(bytes: &[u8]) -> Option<Vec<Finding>> {
    // serde also accepts positional arrays for structs. Require an object.
    if bytes.len() > MAX_BYTES || !bytes.trim_ascii_start().starts_with(b"{") {
        return None;
    }
    let Request { game, lines } = serde_json::from_slice(bytes).ok()?;
    if !(2..=64).contains(&game.len())
        || !game.as_bytes()[0].is_ascii_lowercase()
        || !game
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
    {
        return None;
    }
    let mut findings = Vec::new();
    for (line, text) in lines.iter().enumerate().rev() {
        if let Some((code, java)) = classify::identify(&game, text)
            && !findings.iter().any(|f: &Finding| f.code == code)
        {
            findings.push(Finding { code, line, java });
            if findings.len() == 16 {
                break;
            }
        }
    }
    Some(findings)
}

fn main() {
    let mut bytes = Vec::new();
    let findings = io::stdin()
        .lock()
        .take(MAX_BYTES as u64 + 1)
        .read_to_end(&mut bytes)
        .ok()
        .and_then(|_| inspect(&bytes));
    let reply = match findings {
        Some(items) => serde_json::json!({"ok":true,"data":{"findings":items}}),
        None => {
            serde_json::json!({"ok":false,"code":"bad_request","message":"Invalid diagnostic log request."})
        }
    };
    let _ = io::stdout().lock().write_all(reply.to_string().as_bytes());
}
