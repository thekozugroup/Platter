//! Recognize a small set of server, loader, Paper, Bedrock and itzg prefixes.
//! Never search for an error after an unknown prefix, player name or quote.

/// Only terminal SGR colors are transparent. Ignore multiline records, stray
/// escapes and cursor controls rather than joining separate messages.
pub fn clean(line: &str) -> Option<String> {
    let line = line.strip_suffix('\r').unwrap_or(line);
    let mut parts = line.split('\x1b');
    let mut text = parts.next()?.to_owned();
    for (i, suffix) in parts.enumerate() {
        let (params, rest) = suffix.strip_prefix('[')?.split_once('m')?;
        if i >= 64 || params.len() > 32 || !params.bytes().all(|b| b.is_ascii_digit() || b == b';')
        {
            return None;
        }
        text.push_str(rest);
    }
    if text.chars().any(|c| {
        (c != '\t' && c.is_control())
            || matches!(c, '\u{2028}'..='\u{202E}' | '\u{2066}'..='\u{2069}')
    }) {
        return None;
    }
    text.make_ascii_lowercase();
    Some(text)
}

fn digits(value: &str, n: usize) -> bool {
    value.len() == n && value.bytes().all(|b| b.is_ascii_digit())
}

fn date(value: &str) -> bool {
    let mut fields = value.split('-');
    [4, 2, 2]
        .into_iter()
        .all(|n| fields.next().is_some_and(|f| digits(f, n)))
        && fields.next().is_none()
}

fn clock(value: &str) -> bool {
    let value = value.strip_suffix('z').unwrap_or(value);
    let time = if let Some((time, zone)) = value.split_once(['+', '-']) {
        if !digits(zone, 4)
            && !zone
                .split_once(':')
                .is_some_and(|(h, m)| digits(h, 2) && digits(m, 2))
        {
            return false;
        }
        time
    } else {
        value
    };
    let time = if let Some((time, fraction)) = time.split_once(['.', ',']) {
        if !(1..=9).contains(&fraction.len()) || !fraction.bytes().all(|b| b.is_ascii_digit()) {
            return false;
        }
        time
    } else {
        time
    };
    let mut fields = time.split(':');
    (0..3).all(|_| fields.next().is_some_and(|f| digits(f, 2))) && fields.next().is_none()
}

fn timestamp(text: &str, bedrock: bool) -> Option<&str> {
    let mut input = text;
    if let Some((day, rest)) = text.split_once([' ', 't'])
        && date(day)
    {
        input = rest;
    }
    let (time, rest) = input.split_once(' ')?;
    // Bedrock uses its own HH:MM:SS:mmm spelling.
    let bds = bedrock
        && time
            .rsplit_once(':')
            .is_some_and(|(hms, ms)| digits(ms, 3) && hms.len() == 8 && clock(hms));
    (bds || clock(time)).then_some(rest.trim_start())
}

fn bracket(text: &str) -> Option<(&str, &str)> {
    text.strip_prefix('[')?.split_once(']')
}

fn logger(name: &str) -> bool {
    matches!(
        name,
        "minecraft/main"
            | "minecraft/dedicatedserver"
            | "minecraft/minecraftserver"
            | "net.minecraft.server.main"
            | "net.minecraft.server.dedicated.dedicatedserver"
            | "net.minecraft.server.minecraftserver"
            | "fabricloader"
            | "fabricloader/gameloader"
    ) || name.starts_with("net.minecraftforge.")
        || name.starts_with("net.neoforged.")
}

pub struct Message<'a> {
    pub body: &'a str,
    pub info: bool,
}

pub fn parse(text: &str, bedrock: bool) -> Option<Message<'_>> {
    let text = text.trim_ascii();
    let text = timestamp(text, bedrock).unwrap_or(text);
    let Some((mut tag, mut rest)) = bracket(text) else {
        return Some(Message {
            body: text,
            info: false,
        });
    };
    if clock(tag) {
        (tag, rest) = bracket(rest.trim_start())?;
    }
    if tag == "init" {
        rest = rest.trim_start();
        if let Some((level, message)) = bracket(rest) {
            tag = level;
            rest = message;
        } else {
            return Some(Message {
                body: rest.strip_prefix("error: ").unwrap_or(rest),
                info: false,
            });
        }
    }
    // Paper and Bedrock put the time inside the severity tag.
    let severity = if let Some((thread, level)) = tag.split_once('/') {
        if !matches!(
            thread,
            "server thread" | "main" | "server watchdog" | "modloading-worker-0"
        ) {
            return None;
        }
        level
    } else {
        timestamp(tag, bedrock).unwrap_or(tag)
    };
    if !matches!(
        severity,
        "info" | "warn" | "warning" | "error" | "fatal" | "severe"
    ) {
        return None;
    }
    if let Some((name, message)) = bracket(rest.trim_start()) {
        if !logger(name) {
            return None;
        }
        rest = message;
    }
    let body = rest
        .strip_prefix(':')
        .unwrap_or(rest)
        .strip_prefix(' ')?
        .trim_start();
    Some(Message {
        body,
        info: severity == "info",
    })
}
