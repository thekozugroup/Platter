//! Optional, untrusted changelog previews. Render as plain text only. The
//! author can put anything in a changelog. This is not a Markdown renderer,
//! URL validator, HTML sanitizer or automated migration recommendation.
use crate::catalog::{Channel, Version};
use serde::{Deserialize, Serialize};
use serde_json::value::RawValue;
use std::collections::HashMap;

const MAX_RAW: usize = 128 * 1024;
const MAX_NOTE: usize = 4096;
const MAX_TOTAL: usize = 192 * 1024;

#[derive(Serialize)]
pub(super) struct Note<'a> {
    id: &'a str,
    // Null without truncation means the provider gave no usable text.
    text: Option<String>,
    truncated: bool,
    intervening: Option<usize>,
}

pub(super) fn history<'a>(
    choices: &[&'a Version],
    compatible: impl DoubleEndedIterator<Item = &'a Version>,
    current: Option<&Version>,
    update: Option<&Version>,
    sources: &HashMap<String, &RawValue>,
) -> Vec<Note<'a>> {
    // Catalogue order is newest-first. Count the whole eligible interval
    // before the 200-row display limit, comparing exact publication instants.
    // A tied timestamp cannot establish an upgrade order.
    let stable: Vec<_> = compatible
        .rev()
        .filter(|v| {
            v.version_type == Channel::Release
                && current.is_some_and(|old| old.date_published < v.date_published)
        })
        .map(|v| v.date_published)
        .collect();
    let mut notes: Vec<_> = choices
        .iter()
        .map(|v| Note {
            id: &v.id,
            text: None,
            truncated: false,
            intervening: current
                .filter(|old| old.date_published < v.date_published)
                .map(|_| stable.partition_point(|instant| *instant < v.date_published)),
        })
        .collect();

    // Keep the exact requested build (first) and stable recommendation even
    // if hundreds of newer prereleases exhaust the preview budget.
    let mut order: Vec<_> = (0..notes.len()).collect();
    order.sort_by_key(|&i| i != 0 && update.is_none_or(|v| v.id != notes[i].id));
    let mut left = MAX_TOTAL;
    for i in order {
        let note = &mut notes[i];
        if let Some(row) = sources.get(note.id) {
            (note.text, note.truncated) = preview(row, MAX_NOTE.min(left));
            left -= note.text.as_ref().map_or(0, String::len);
        }
    }
    notes
}

fn preview(row: &RawValue, limit: usize) -> (Option<String>, bool) {
    #[derive(Deserialize)]
    struct Source<'a> {
        #[serde(borrow)]
        changelog: Option<&'a RawValue>,
    }
    let Some(raw) = serde_json::from_str::<Source>(row.get())
        .ok()
        .and_then(|s| s.changelog)
    else {
        return (None, false);
    };
    let raw = raw.get();
    if !raw.starts_with('"') || raw == "\"\"" {
        return (None, false);
    }
    // Escaped JSON strings can allocate on decode. Bound that work to
    // one small note at a time. Never materialize an entire project's notes.
    if limit == 0 || raw.len() > MAX_RAW {
        return (None, true);
    }
    let Ok(source) = serde_json::from_str::<String>(raw) else {
        return (None, false);
    };
    let mut output = String::new();
    let mut clipped = false;
    let mut rest = source.trim();
    while let Some(c) = rest.chars().next() {
        // Remove ordinary HTML tags, Markdown destinations and obvious
        // inline URLs. Preserve surrounding instructions and link labels.
        // Consume each segment once, including pathological unclosed input.
        if c == '<'
            && rest
                .as_bytes()
                .get(1)
                .is_some_and(|b| b.is_ascii_alphabetic() || matches!(b, b'!' | b'/'))
        {
            let after = &rest[1..];
            let n = after.find(['<', '>', '\n', '\r']).unwrap_or(after.len());
            // An unfinished tag cannot eat the next tag, let alone a whole
            // instruction. Drop its opening bracket and keep reading text.
            if let Some(tail) = after[n..].strip_prefix('>') {
                let tag = after[..n].split([' ', '\t', '/']).next().unwrap_or("");
                if tag.eq_ignore_ascii_case("br") && output.len() < limit {
                    output.push('\n');
                }
                rest = tail;
            } else {
                rest = after;
            }
            clipped = true;
            continue;
        }
        if rest.starts_with("![") {
            rest = &rest[1..];
            clipped = true;
            continue;
        }
        if web_link(rest) {
            rest = rest.trim_start_matches(|v: char| !v.is_whitespace());
            clipped = true;
            continue;
        }
        rest = &rest[c.len_utf8()..];
        if c == ']'
            && rest.starts_with('(')
            && (web_link(&rest[1..]) || rest[1..].starts_with(['/', '#']))
        {
            rest = skip_destination(&rest[1..]);
            clipped = true;
        }
        let c = match c {
            '\r' => {
                rest = rest.strip_prefix('\n').unwrap_or(rest);
                '\n'
            }
            '\t' => ' ',
            '\n' => '\n',
            '\u{061c}'
            | '\u{200b}'
            | '\u{200e}'
            | '\u{200f}'
            | '\u{202a}'..='\u{202e}'
            | '\u{2066}'..='\u{206f}'
            | '\u{feff}' => {
                clipped = true;
                continue;
            }
            c if c.is_control() => {
                clipped = true;
                continue;
            }
            c => c,
        };
        if output.len() + c.len_utf8() > limit {
            clipped = true;
            break;
        }
        output.push(c);
    }
    output.truncate(output.trim_end().len());
    ((!output.is_empty()).then_some(output), clipped)
}

fn web_link(s: &str) -> bool {
    [
        "http://",
        "https://",
        "www.",
        "mailto:",
        "javascript:",
        "data:image/",
    ]
    .iter()
    .any(|prefix| {
        s.get(..prefix.len())
            .is_some_and(|v| v.eq_ignore_ascii_case(prefix))
    })
}

// Preserve the prose after incomplete Markdown links. A destination
// without angle brackets ends at whitespace or the matching parenthesis.
fn skip_destination(mut rest: &str) -> &str {
    let mut depth = 0;
    while let Some(c) = rest.chars().next() {
        if c.is_whitespace() {
            break;
        }
        rest = &rest[c.len_utf8()..];
        match c {
            '(' => depth += 1,
            ')' if depth == 0 => break,
            ')' => depth -= 1,
            '\\' if rest.starts_with(['(', ')', '\\']) => rest = &rest[1..],
            _ => {}
        }
    }
    rest
}
