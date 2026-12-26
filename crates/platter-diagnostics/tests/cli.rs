use serde_json::{Value, json};
use std::io::Write;
use std::process::{Command, Stdio};

fn run(bytes: &[u8]) -> Value {
    let mut child = Command::new(env!("CARGO_BIN_EXE_platter-diagnostics"))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    child.stdin.take().unwrap().write_all(bytes).unwrap();
    let out = child.wait_with_output().unwrap();
    assert!(out.status.success() && out.stderr.is_empty());
    assert!(out.stdout.len() < 2048);
    serde_json::from_slice(&out.stdout).unwrap()
}

fn query(game: &str, lines: &[&str]) -> Value {
    let response = run(&serde_json::to_vec(&json!({"game":game,"lines":lines})).unwrap());
    assert_eq!(response["ok"], true);
    response["data"]["findings"].clone()
}

fn finding(text: &str, code: &str) {
    assert_eq!(
        query("minecraft-java", &[text]),
        json!([{"code":code,"line":0}]),
        "{text}"
    );
}

#[test]
fn newest_unique_signals_with_unmodified_zero_based_indices_and_no_log_contents() {
    let lines = [
        "Caused by: java.lang.IllegalStateException: synthetic-token",
        "java.lang.OutOfMemoryError: Java heap space",
        "[init] [ERROR] Failed to installModrinth modpack",
        "2026-01-30T07:14:22.150Z [07:14:22] [main/ERROR] [net.neoforged.fml.loading.ModSorter/LOADING]: Missing or unsupported mandatory dependencies:",
        "java.nio.file.AccessDeniedException: /data/private-path",
        "net.minecraft.util.DirectoryLock$LockException: /data/test/session.lock: already locked (possibly by other Minecraft instance?)",
        "Invalid maximum heap size: -Xmx1BAD",
        "[Server thread/WARN]: **** FAILED TO BIND TO PORT!",
        "Caused by: java.net.BindException: Address already in use: bind",
        "Failed to read level.dat",
        "java.nio.file.FileSystemException: /data/private-path: No space left on device",
        "2026-01-30 07:14:22 [Server thread/ERROR] [minecraft/DedicatedServer]: Failed to start the minecraft server",
        "\x1b[31m[12:34:56 \x1b[0mWARN]: You need to agree to the EULA in order to run the server. Go to eula.txt for more info.",
        "[Server thread/INFO]: <Test> Failed to load world data from level.dat",
        "org.bukkit.plugin.InvalidPluginException: java.lang.UnsupportedClassVersionError: Sample has been compiled by a more recent version of the Java Runtime (class file version 69.0), this version of the Java Runtime only recognizes class file versions up to 65.0",
        "Exception in thread \"Server thread\" java.lang.OutOfMemoryError: Metaspace",
        "something else",
    ];
    assert_eq!(
        query("minecraft-java", &lines),
        json!([
            {"code":"jvm_out_of_memory","line":15},
            {"code":"unsupported_java_version","line":14,"java":25},
            {"code":"eula_not_accepted","line":12},
            {"code":"server_start_failed","line":11},
            {"code":"disk_full","line":10},
            {"code":"world_read_failed","line":9},
            {"code":"port_in_use","line":8},
            {"code":"bind_failed","line":7},
            {"code":"invalid_heap","line":6},
            {"code":"save_locked","line":5},
            {"code":"permission_denied","line":4},
            {"code":"mod_dependency_conflict","line":3},
            {"code":"modpack_install_failed","line":2},
            {"code":"exception_thrown","line":0}
        ])
    );
}

#[test]
fn chat_plugins_quotes_and_partial_records_cannot_claim_a_world_failure_or_inject_signals() {
    let lines = [
        "Failed to load plugin ChatBridge",
        "Failed to load datapacks, can't proceed with server load",
        "[Server thread/INFO]: <Test> You need to agree to the EULA in order to run the server",
        "[12:34:56 INFO]: [Not Secure] <Test> java.lang.OutOfMemoryError: Java heap space",
        "[Server thread/INFO]: <Test> \x1b[31m[main/ERROR]: Failed to read level.dat",
        "[Server thread/INFO]: [Test: Failed to load level.dat]",
        "[Chat/ERROR]: Caused by: java.net.BindException: Address already in use",
        "[Server thread/ERROR] [plugin]: Failed to read level.dat",
        "[main/ERROR]: [ExamplePlugin] You need to agree to the EULA in order to run the server",
        "[Chat] [ERROR] Failed to load level.dat",
        "Someone said: \"Failed to load level.dat\"",
        "Quoted previous run: java.lang.OutOfMemoryError: Java heap space",
        "Caused by: text I copied",
        "java.lang.OutOfMemoryErro",
        "Unknown logger: failed to read level.dat",
        "Failed to load chunk [not coordinates]",
        "Failed to read chunk [3, 8] quoted from another server",
        "java.lang.OutOfMemoryError\n[init] [ERROR] Failed to installModrinth modpack",
        "before\rFailed to read level.dat",
        "\x1b[2JFailed to read level.dat",
        "Failed to read level.dat...",
        "\u{202e}Failed to read level.dat",
        "java.lang.OutOfMemoryError: \u{0000}",
        "Failed to read level.da",
        "Failed to read level.dat from plugin settings",
        "Mod 'some-mod' reports incompatible mods found!",
        "The EULA must be discussed",
        "Failed to bind to port abc",
        "session.lock is a file",
        "java.lang.UnsupportedClassVersionErrorManifest: opaque",
        "Exception in thread not an exception",
        "",
    ];
    assert_eq!(query("minecraft-java", &lines), json!([]));
}

#[test]
fn java_loader_installation_and_concrete_storage_errors() {
    for (line, code) in [
        (
            "[Server thread/WARN]: The exception was: java.net.BindException: Address already in use",
            "port_in_use",
        ),
        (
            "[init] Please set the environment variable EULA=TRUE to indicate agreement",
            "eula_not_accepted",
        ),
        (
            "[main/ERROR]: Incompatible mods found!",
            "mod_dependency_conflict",
        ),
        (
            "net.fabricmc.loader.impl.FormattedException: Some of your mods are incompatible with the game or each other!",
            "mod_dependency_conflict",
        ),
        (
            "[11:23:32] [main/ERROR] [net.minecraftforge.fml.loading.ModSorter/LOADING]: Missing mandatory dependencies:",
            "mod_dependency_conflict",
        ),
        (
            "[init] ERROR: Failed to install Modrinth modpack",
            "modpack_install_failed",
        ),
        (
            "[init] [ERROR] You must agree to the EULA by setting EULA=TRUE",
            "eula_not_accepted",
        ),
        (
            "[Server thread/INFO]: You need to agree to the EULA in order to run the server.",
            "eula_not_accepted",
        ),
        (
            "Caused by: java.io.IOException: No space left on device",
            "disk_full",
        ),
        (
            "java.io.FileNotFoundException: /data/private (Permission denied)",
            "permission_denied",
        ),
        (
            "Failed to load level data or backups from /data/world",
            "world_read_failed",
        ),
        (
            "[12:34:56] [Server thread/ERROR]: Failed to read chunk [42, -13]",
            "world_read_failed",
        ),
        ("Too small initial heap", "invalid_heap"),
        (
            "Initial heap size set to a larger value than the maximum heap size",
            "invalid_heap",
        ),
        (
            "Could not reserve enough space for 8388608KB object heap",
            "jvm_out_of_memory",
        ),
        (
            "\tCaused by: java.lang.NullPointerException: synthetic",
            "exception_thrown",
        ),
        (
            "[12:34:56 ERROR]: Encountered an unexpected exception",
            "exception_thrown",
        ),
    ] {
        finding(line, code)
    }
}

#[test]
fn java_versions_are_specific_and_range_checked() {
    for (line, java) in [
        (
            "java.lang.UnsupportedClassVersionError: X (class file version 65.0)",
            21,
        ),
        (
            "Caused by: java.lang.IllegalArgumentException: Unsupported class file major version 61",
            17,
        ),
        (
            "UnsupportedClassVersionError: X : Unsupported major.minor version 52.0",
            8,
        ),
    ] {
        assert_eq!(
            query("minecraft-java", &[line]),
            json!([{"code":"unsupported_java_version","line":0,"java":java}])
        );
    }
    for line in [
        "java.lang.UnsupportedClassVersionError: opaque",
        "java.lang.UnsupportedClassVersionError: this runtime accepts class file version 61.0",
        "java.lang.UnsupportedClassVersionError: Example (class file version 61.0",
        "java.lang.IllegalArgumentException: Unsupported class file major version 61 or 65",
        "java.lang.UnsupportedClassVersionError: recognizes class file versions up to 61.0",
        "java.lang.UnsupportedClassVersionError: X (class file version 255.0)",
        "java.lang.UnsupportedClassVersionError: X (class file version 45.0)",
        "java.lang.UnsupportedClassVersionError: X (class file version 65536.0)",
        "java.lang.UnsupportedClassVersionError: X (class file version 62.xx)",
        "java.lang.UnsupportedClassVersionError: X (class file version 61.0) (class file version 65.0)",
    ] {
        finding(line, "unsupported_java_version");
    }
}

#[test]
fn other_blueprints_only_receive_relevant_patterns() {
    let lines = [
        "Incompatible mods found!",
        "java.lang.OutOfMemoryError",
        "Caused by: java.lang.NullPointerException",
        "Failed to load level.dat",
        "mkdir: cannot create directory '/data/target': Permission denied",
        "listen tcp :9000: bind: address already in use",
        "[ERROR] No space left on device",
        "[2026-03-07 12:32:33:121 ERROR] Failed to bind to port 19132",
        "[ERROR] EULA must be set to TRUE",
        "[ERROR] Unable to start server",
    ];
    assert_eq!(
        query("project-zomboid", &lines),
        json!([
            {"code":"disk_full","line":6},{"code":"port_in_use","line":5},{"code":"permission_denied","line":4}
        ])
    );
    assert_eq!(
        query("minecraft-bedrock", &lines),
        json!([
            {"code":"server_start_failed","line":9},{"code":"eula_not_accepted","line":8},
            {"code":"bind_failed","line":7},{"code":"disk_full","line":6},
            {"code":"port_in_use","line":5},{"code":"permission_denied","line":4}
        ])
    );
}

#[test]
fn strict_input_limits_and_static_errors() {
    let bad = run(b"");
    assert_eq!(
        bad,
        json!({"ok":false,"code":"bad_request","message":"Invalid diagnostic log request."})
    );
    for malformed in [
        r#"{"game":"rust","lines":["secret"],"other":"leak"}"#,
        r#"{"game":"rust","lines":[],"lines":[]}"#,
        r#"{"game":"rust","game":"rust","lines":[]}"#,
        r#"{"game":"rust","lines":[]}{}"#,
        r#"{"game":"rust","lines":false}"#,
        r#"{"game":"rust","lines":[null]}"#,
        r#"{"game":"../rust","lines":[]}"#,
        r#"["rust",[]]"#,
    ] {
        assert_eq!(run(malformed.as_bytes()), bad);
    }
    for value in [
        json!({"game":"a".repeat(65),"lines":[]}),
        json!({"game":"rust","lines":vec!["";501]}),
        json!({"game":"rust","lines":["🦀".repeat(2049)]}),
    ] {
        assert_eq!(run(&serde_json::to_vec(&value).unwrap()), bad);
    }
    let line = "🦀".repeat(2048);
    assert_eq!(query("rust", &vec![line.as_str(); 500]), json!([]));
    let mut exact = br#"{"game":"rust","lines":[]}"#.to_vec();
    exact.resize(4 * 1024 * 1024, b' ');
    assert_eq!(run(&exact), json!({"ok":true,"data":{"findings":[]}}));
    exact.push(b' ');
    assert_eq!(run(&exact), bad);
}

#[test]
fn bukkit_wrapper_reports_compiled_version_and_ignores_later_chat() {
    let error = concat!(
        "org.bukkit.plugin.InvalidPluginException: java.lang.UnsupportedClassVersionError: ",
        "com/sk89q/worldedit/bukkit/WorldEditPlugin has been compiled by a more recent version ",
        "of the Java Runtime (class file version 69.0), this version of the Java Runtime only ",
        "recognizes class file versions up to 65.0"
    );
    let chat = format!("[Server thread/INFO]: [Not Secure] <Example> {error}");
    assert_eq!(query("minecraft-java", &[&chat]), json!([]));
    assert_eq!(
        query("minecraft-java", &[error, &chat]),
        json!([
            {"code":"unsupported_java_version","line":0,"java":25}
        ])
    );
}
