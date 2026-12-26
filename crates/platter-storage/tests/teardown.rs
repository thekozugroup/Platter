#![cfg(any(target_os = "linux", target_os = "macos"))]
use serde_json::{Value, json};
use std::fs;
use std::os::unix::{fs::symlink, net::UnixListener};
use std::path::Path;
use std::process::{Command, Stdio};

fn remove(servers: &Path, backups: &Path, id: &str) -> Value {
    let mut child = Command::new(env!("CARGO_BIN_EXE_platter-storage"))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    serde_json::to_writer(
        child.stdin.take().unwrap(),
        &json!({"op":"removeserver","serversRoot":servers,"backupsRoot":backups,"serverId":id}),
    )
    .unwrap();
    let result = child.wait_with_output().unwrap();
    assert!(result.status.success());
    serde_json::from_slice(&result.stdout).unwrap()
}

#[test]
fn retries_and_unlinked_names_are_confined_to_one_server() {
    let tmp = tempfile::tempdir().unwrap();
    let servers = tmp.path().join("servers");
    let backups = tmp.path().join("backups");
    let data = servers.join("srv_test");
    let history = backups.join("srv_test");
    let neighbor = servers.join("srv_other");
    let victim = neighbor.join("keep");
    assert_eq!(remove(&servers, &backups, "srv_test")["ok"], true);
    for dir in [&data, &history, &neighbor] {
        fs::create_dir_all(dir).unwrap();
    }
    fs::write(&victim, "keep").unwrap();
    fs::write(history.join("bak.tar.gz"), "archive").unwrap();
    fs::create_dir(data.join("world")).unwrap();
    fs::write(data.join("world/region-雪"), b"world").unwrap();
    #[cfg(target_os = "linux")]
    {
        use std::os::unix::ffi::OsStrExt;
        fs::write(
            data.join("world")
                .join(std::ffi::OsStr::from_bytes(b"region-\xff")),
            b"world",
        )
        .unwrap();
    }
    symlink(&neighbor, data.join("pointer")).unwrap();
    symlink(tmp.path().join("absent"), history.join("dangling")).unwrap();
    fs::hard_link(&victim, data.join("hard")).unwrap();
    let _socket = UnixListener::bind(data.join("socket")).unwrap();
    let result = remove(&servers, &backups, "srv_test");
    assert_eq!(result["ok"], true, "{result}");
    assert!(!data.exists() && !history.exists());
    assert_eq!(fs::read(&victim).unwrap(), b"keep");
    assert_eq!(remove(&servers, &backups, "srv_test")["ok"], true);
}

#[test]
fn unsafe_roots_and_identifiers_fail_before_mutation() {
    let tmp = tempfile::tempdir().unwrap();
    let servers = tmp.path().join("servers");
    let backups = tmp.path().join("backups");
    let data = servers.join("srv_test");
    let foreign = tmp.path().join("foreign");
    for dir in [&data, &backups, &foreign] {
        fs::create_dir_all(dir).unwrap();
    }
    fs::write(data.join("world"), "game").unwrap();
    fs::write(foreign.join("other"), "keep").unwrap();

    for bad in [
        "",
        "srv_",
        "x",
        "bak_test",
        "srv_../other",
        "../foreign",
        "srv_./",
        "srv_\\x",
        "srv_x\0",
    ] {
        assert_eq!(remove(&servers, &backups, bad)["ok"], false);
    }
    for bad in [&servers, &data, &tmp.path().join("missing/../foreign")] {
        assert_eq!(remove(&servers, bad, "srv_test")["ok"], false);
    }
    let link = tmp.path().join("link");
    symlink(&foreign, &link).unwrap();
    assert_eq!(
        remove(&servers, &link.join("nested"), "srv_test")["ok"],
        false
    );
    symlink(&foreign, backups.join("srv_test")).unwrap();
    assert_eq!(remove(&servers, &backups, "srv_test")["ok"], false);
    assert_eq!(fs::read(data.join("world")).unwrap(), b"game");
    assert_eq!(fs::read(foreign.join("other")).unwrap(), b"keep");
    fs::remove_file(backups.join("srv_test")).unwrap();
    assert_eq!(remove(&servers, &backups, "srv_test")["ok"], true);
}

#[test]
fn deep_backup_tree_refuses_before_removing_game_files() {
    let tmp = tempfile::tempdir().unwrap();
    let servers = tmp.path().join("servers");
    let backups = tmp.path().join("backups");
    let data = servers.join("srv_test");
    fs::create_dir_all(&data).unwrap();
    fs::write(data.join("world"), "keep").unwrap();
    let too_deep = backups.join("srv_test").join("d/".repeat(129));
    fs::create_dir_all(&too_deep).unwrap();

    assert_eq!(remove(&servers, &backups, "srv_test")["ok"], false);
    assert_eq!(fs::read(data.join("world")).unwrap(), b"keep");
    assert!(too_deep.is_dir());
    fs::remove_dir(too_deep).unwrap();
    assert_eq!(remove(&servers, &backups, "srv_test")["ok"], true);
}
