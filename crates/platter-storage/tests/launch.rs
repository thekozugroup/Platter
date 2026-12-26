#![cfg(any(target_os = "linux", target_os = "macos"))]

use serde_json::{Value, json};
use std::fs;
use std::io::Write;
use std::os::unix::fs::symlink;
use std::path::Path;
use std::process::{Command, Stdio};
use tempfile::TempDir;

fn check(root: &Path, initialize: bool) -> Value {
    let mut child = Command::new(env!("CARGO_BIN_EXE_platter-storage"))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let input = json!({"op":"launchRoot","root":root,"initialize":initialize});
    child
        .stdin
        .take()
        .unwrap()
        .write_all(input.to_string().as_bytes())
        .unwrap();
    let result = child.wait_with_output().unwrap();
    assert!(result.status.success());
    let text = String::from_utf8(result.stdout).unwrap();
    assert!(!text.contains(root.to_str().unwrap()));
    serde_json::from_str(&text).unwrap()
}

#[test]
fn a_launch_cannot_recreate_storage_and_the_identity_ignores_game_writes() {
    let data = TempDir::new().unwrap();
    let parent = data.path().join("servers");
    let root = parent.join("srv_first");
    assert_eq!(check(&root, false)["ok"], false);
    assert!(!parent.exists());
    let first = check(&root, true);
    assert!(first["data"]["identity"].is_string());
    assert_eq!(fs::read_dir(&root).unwrap().count(), 0);
    fs::write(root.join("world"), "save").unwrap();
    assert_eq!(check(&root, false), first);
    fs::rename(&root, parent.join("previous")).unwrap();
    assert_eq!(check(&root, false)["ok"], false);
    assert!(!root.exists());
    fs::create_dir(&root).unwrap();
    let restored = check(&root, false);
    assert_eq!(restored["ok"], true);
    assert_ne!(restored, first);
    // Preserve the leaf inode while exchanging its parent.
    let previous = data.path().join("previous");
    fs::rename(&parent, &previous).unwrap();
    fs::create_dir(&parent).unwrap();
    fs::rename(previous.join("srv_first"), &root).unwrap();
    let swapped = check(&root, false);
    assert_eq!(swapped["ok"], true);
    assert_ne!(swapped, restored);
}

#[test]
fn no_linked_ancestor_or_game_leaf_including_during_provisioning() {
    let data = TempDir::new().unwrap();
    let base = data.path().join("base");
    let real = data.path().join("elsewhere");
    fs::create_dir(&real).unwrap();
    let server = base.join("servers/srv_world");
    assert_eq!(check(&server, true)["ok"], false);
    assert!(!base.exists());
    for name in [&base, &base.join("servers"), &server] {
        symlink(&real, name).unwrap();
        for init in [false, true] {
            assert_eq!(check(&server, init)["ok"], false);
            assert_eq!(fs::read_dir(&real).unwrap().count(), 0);
        }
        fs::remove_file(name).unwrap();
        fs::create_dir(name).unwrap();
    }
    let probe = base.join("servers/.platter-mount-probe");
    symlink(&real, &probe).unwrap();
    assert_eq!(check(&probe, true)["ok"], false);
    assert_eq!(fs::read_dir(&real).unwrap().count(), 0);
}

#[test]
fn rejects_malformed_targets_before_creating_the_servers_directory() {
    let data = TempDir::new().unwrap();
    for name in [
        "other/srv_world",
        "servers/srv_",
        "servers/other",
        "servers/srv_world/.",
        "servers/srv_new/../srv_second",
    ] {
        assert_eq!(check(&data.path().join(name), true)["ok"], false);
        assert_eq!(fs::read_dir(data.path()).unwrap().count(), 0);
    }
}
