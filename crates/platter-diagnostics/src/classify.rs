use crate::prefix;
use serde::Serialize;

#[derive(Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Code {
    EulaNotAccepted,
    PortInUse,
    BindFailed,
    JvmOutOfMemory,
    InvalidHeap,
    UnsupportedJavaVersion,
    ModDependencyConflict,
    ModpackInstallFailed,
    DiskFull,
    PermissionDenied,
    SaveLocked,
    WorldReadFailed,
    ServerStartFailed,
    ExceptionThrown,
}
use Code::*;

fn eula(text: &str) -> bool {
    matches!(
        text,
        "you need to agree to the eula in order to run the server"
            | "you need to agree to the eula in order to run the server. go to eula.txt for more info"
            | "you must agree to the eula by setting eula=true"
            | "the environment variable eula must be set to true"
            | "eula must be set to true"
            | "please set the environment variable eula=true to indicate agreement"
            | "you must agree to the eula in order to run the server"
    )
}

fn valid_port(port: &str) -> bool {
    port.parse::<u16>().is_ok_and(|number| number != 0)
}

// Distinguish an occupied port from a bind failure with no known cause.
fn socket(text: &str) -> Option<Code> {
    let text = text.strip_prefix("the exception was: ").unwrap_or(text);
    let cause = text
        .strip_prefix("java.net.bindexception: ")
        .unwrap_or(text);
    if matches!(
        cause,
        "address already in use" | "address already in use: bind" | "bind: address already in use"
    ) || cause
        .strip_prefix("port ")
        .and_then(|s| s.strip_suffix(" is already in use"))
        .is_some_and(valid_port)
        || text
            .strip_prefix("listen tcp ")
            .is_some_and(|s| s.ends_with(": bind: address already in use"))
    {
        return Some(PortInUse);
    }
    let failure = text
        .trim_start_matches('*')
        .trim_start()
        .trim_end_matches('!');
    if failure == "failed to bind to port"
        || failure
            .strip_prefix("failed to bind to port ")
            .is_some_and(valid_port)
        || (text.starts_with("java.net.bindexception: ")
            && matches!(
                cause,
                "cannot assign requested address"
                    | "cannot assign requested address: bind"
                    | "permission denied"
            ))
    {
        return Some(BindFailed);
    }
    None
}

fn storage(text: &str) -> Option<Code> {
    if text.starts_with("java.nio.file.accessdeniedexception: ") {
        return Some(PermissionDenied);
    }
    let error = [
        "java.io.ioexception: ",
        "java.io.filenotfoundexception: ",
        "java.nio.file.filesystemexception: ",
        "mkdir: ",
        "cp: ",
        "touch: ",
        "chmod: ",
        "chown: ",
        "write /",
        "open /",
        "failed to write ",
    ]
    .iter()
    .find_map(|&prefix| text.strip_prefix(prefix))
    .unwrap_or(text);
    let contextual = error != text;
    let cause = |message: &str| {
        error == message
            || contextual
                && (error
                    .rsplit_once(": ")
                    .is_some_and(|(_, cause)| cause == message)
                    || error
                        .strip_suffix(')')
                        .and_then(|s| s.rsplit_once(" ("))
                        .is_some_and(|(_, cause)| cause == message))
    };
    if cause("no space left on device") || cause("disk quota exceeded") {
        return Some(DiskFull);
    }
    if cause("permission denied") || cause("read-only file system") || cause("access is denied") {
        return Some(PermissionDenied);
    }
    None
}

fn java_major(raw: &str) -> Option<u8> {
    // Only the required version, never the JVM's "recognizes ... up to".
    let major = raw.strip_suffix(".0").unwrap_or(raw);
    if major.len() != 2 || !major.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let java = major.parse::<u8>().ok()?.checked_sub(44)?;
    (5..=50).contains(&java).then_some(java)
}

fn required_java(cause: &str) -> Option<u8> {
    if let Some((_, version)) = cause.split_once("unsupported major.minor version ") {
        return java_major(version);
    }
    let major = |s: &str| {
        java_major(
            s.strip_prefix("class file version ")
                .or_else(|| s.strip_prefix("class file major version "))?,
        )
    };
    if let Some((_, details)) = cause.split_once('(') {
        let (version, suffix) = details.split_once(')')?;
        if !suffix.is_empty() {
            // Check the standard suffix, but never derive a recommendation
            // from the older maximum class version the runtime can read.
            let max = suffix.strip_prefix(
                ", this version of the java runtime only recognizes class file versions up to ",
            )?;
            max.strip_suffix(".0").unwrap_or(max).parse::<u8>().ok()?;
        }
        major(version)
    } else {
        major(cause)
    }
}

fn java_version(text: &str) -> Option<Option<u8>> {
    if let Some(version) = text
        .strip_prefix("java.lang.illegalargumentexception: unsupported class file major version ")
    {
        return Some(java_major(version));
    }
    let error = text.strip_prefix("java.lang.").unwrap_or(text);
    if error == "unsupportedclassversionerror" {
        return Some(None);
    }
    let cause = error.strip_prefix("unsupportedclassversionerror: ")?;
    Some(required_java(cause))
}

fn dependencies(text: &str) -> bool {
    let text = text
        .strip_prefix("net.fabricmc.loader.impl.formattedexception: ")
        .unwrap_or(text);
    matches!(
        text.trim_end_matches(['!', ':']),
        "incompatible mods found"
            | "incompatible mod set"
            | "some of your mods are incompatible with the game or each other"
            | "missing or unsupported mandatory dependencies"
            | "missing mandatory dependencies"
            | "unsupported or missing modloader in dependencies"
    )
}

// Require concrete world-file or chunk evidence. Failure to load a plugin,
// datapack, resource or config does not imply a world read failure.
fn world(text: &str) -> Option<Code> {
    if text.starts_with("net.minecraft.util.directorylock$lockexception: ")
        || text.starts_with("net.minecraft.world.level.storage.sessionlockexception: ")
        || text == "failed to check session lock, aborting"
    {
        return Some(SaveLocked);
    }
    if matches!(
        text,
        "failed to read level.dat"
            | "failed to load level.dat"
            | "failed to load world data from level.dat"
            | "failed to load level data or backups"
            | "level.dat is corrupt"
            | "level.dat is missing"
    ) || text.starts_with("failed to load level data or backups from ")
        || text.starts_with("failed to read level.dat: ")
        || ["failed to read chunk [", "failed to load chunk ["]
            .iter()
            .any(|start| {
                text.strip_prefix(start)
                    .and_then(|s| s.strip_suffix(']'))
                    .is_some_and(|coords| {
                        coords.split_once(',').is_some_and(|(x, z)| {
                            x.trim().parse::<i32>().is_ok() && z.trim().parse::<i32>().is_ok()
                        })
                    })
            })
    {
        return Some(WorldReadFailed);
    }
    None
}

fn java(text: &str) -> Option<Code> {
    if text == "java.lang.outofmemoryerror"
        || text.starts_with("java.lang.outofmemoryerror: ")
        || text.starts_with("could not reserve enough space for ") && text.ends_with("object heap")
        || text == "# there is insufficient memory for the java runtime environment to continue"
    {
        return Some(JvmOutOfMemory);
    }
    if text.starts_with("invalid maximum heap size: -xmx")
        || text.starts_with("invalid initial heap size: -xms")
        || matches!(
            text,
            "too small initial heap"
                | "too small maximum heap"
                | "initial heap size set to a larger value than the maximum heap size"
        )
    {
        return Some(InvalidHeap);
    }
    if dependencies(text) {
        return Some(ModDependencyConflict);
    }
    if matches!(
        text,
        "failed to installmodrinth modpack"
            | "failed to install modrinth modpack"
            | "failed to install curseforge modpack"
            | "failed to installcurseforge modpack"
    ) {
        return Some(ModpackInstallFailed);
    }
    if let Some(finding) = world(text) {
        return Some(finding);
    }
    if matches!(
        text,
        "failed to start the minecraft server" | "failed to start minecraft server"
    ) {
        return Some(ServerStartFailed);
    }
    let class = text.split_once(": ").map_or(text, |(name, _)| name);
    if (class.starts_with("java.") || class.starts_with("javax."))
        && class.ends_with("exception")
        && class
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'$' | b'_'))
        || matches!(
            text,
            "encountered an unexpected exception" | "exception in server tick loop"
        )
    {
        return Some(ExceptionThrown);
    }
    None
}

fn unwrap_error(text: &str) -> &str {
    let text = text
        .strip_prefix("caused by: ")
        .or_else(|| text.strip_prefix("exception in thread \"main\" "))
        .or_else(|| text.strip_prefix("exception in thread \"server thread\" "))
        .unwrap_or(text);
    text.strip_prefix("org.bukkit.plugin.invalidpluginexception: ")
        .unwrap_or(text)
}

pub fn identify(game: &str, line: &str) -> Option<(Code, Option<u8>)> {
    let clean = prefix::clean(line)?;
    let bedrock = game == "minecraft-bedrock";
    let message = prefix::parse(&clean, bedrock)?;
    // A suffix intentionally elided by the collector is not a full message.
    if message.body.ends_with("...") || message.body.ends_with('…') {
        return None;
    }
    let text = message.body.strip_suffix('.').unwrap_or(message.body);
    let is_java = game == "minecraft-java";
    if (is_java || bedrock) && eula(text) {
        return Some((EulaNotAccepted, None));
    }
    if message.info {
        return None;
    }
    let text = if is_java { unwrap_error(text) } else { text };
    if is_java && let Some(version) = java_version(text) {
        return Some((UnsupportedJavaVersion, version));
    }
    let code = socket(text).or_else(|| storage(text)).or_else(|| {
        if is_java {
            java(text)
        } else if bedrock && text == "unable to start server" {
            Some(ServerStartFailed)
        } else {
            None
        }
    })?;
    Some((code, None))
}
