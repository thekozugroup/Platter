#![cfg(any(target_os = "linux", target_os = "macos"))]
use rustix::fs::{CWD, Mode, mkfifoat};
use serde_json::{Value, json};
use std::fs;
use std::io::Write;
use std::os::unix::fs::symlink;
use std::path::Path;
use std::process::{Command, Stdio};
use tempfile::TempDir;

fn plan(root: &Path, name: &str, latest: bool, generate: bool) -> Value {
    let mut child = Command::new(env!("CARGO_BIN_EXE_platter-storage"))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let input = json!({"op":"factorioSave","root":root,"saveName":name,
        "loadLatest":latest, "generateNew":generate});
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
    assert!(!text.contains("private"));
    serde_json::from_str(&text).unwrap()
}

fn root() -> TempDir {
    let root = TempDir::new().unwrap();
    fs::create_dir(root.path().join("saves")).unwrap();
    root
}

fn decision(generate: bool) -> Value {
    json!({"ok":true,"data":{"generate":generate}})
}

#[test]
fn creates_only_when_empty_and_allowed_and_does_not_mutate_the_tree() {
    for dir in [TempDir::new().unwrap(), root()] {
        let before = fs::read_dir(dir.path()).unwrap().count();
        for latest in [true, false] {
            assert_eq!(plan(dir.path(), "factory", latest, true), decision(true));
            assert_eq!(
                plan(dir.path(), "factory", latest, false)["code"],
                "conflict"
            );
        }
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), before);
    }
}

#[test]
fn keeps_uploads_ahead_of_new_autosaves_and_catches_named_typos() {
    let root = root();
    let world = root.path().join("saves/設計 private 2.0.zip");
    fs::write(&world, b"fixture").unwrap();
    for generate in [true, false] {
        assert_eq!(
            plan(root.path(), "_autosave1", true, generate),
            decision(false)
        );
        assert_eq!(
            plan(root.path(), "設計 private 2.0", false, generate),
            decision(false)
        );
        assert_eq!(
            plan(root.path(), "設計 private 2.1", false, generate)["code"],
            "conflict"
        );
    }
    assert_eq!(fs::read(world).unwrap(), b"fixture");
}

#[test]
fn stops_before_incomplete_or_ambiguous_saves_can_be_removed_or_hidden() {
    for (name, data) in [
        ("private.tmp.zip", "half"),
        ("private.TMP.ZIP", "half"),
        ("private.zip", ""),
        ("private.ZIP", "unrecognized"),
        ("private.zip.bak", "copy"),
        (".zip", "unnamed"),
    ] {
        let root = root();
        let path = root.path().join("saves").join(name);
        fs::write(&path, data).unwrap();
        assert_eq!(
            plan(root.path(), "_autosave1", true, true)["code"],
            "conflict"
        );
        assert_eq!(fs::read_to_string(path).unwrap(), data);
    }
    let root = root();
    fs::write(root.path().join("saves/valid.zip"), "fixture").unwrap();
    fs::write(root.path().join("saves/private.tmp.zip"), "half").unwrap();
    assert_eq!(plan(root.path(), "valid", false, true)["code"], "conflict");
}

#[test]
fn refuses_redirects_special_entries_and_nested_saves_without_opening_files() {
    let outside = TempDir::new().unwrap();
    let source = outside.path().join("private.zip");
    fs::write(&source, "retain me").unwrap();
    let linked = TempDir::new().unwrap();
    symlink(outside.path(), linked.path().join("saves")).unwrap();
    assert_eq!(plan(linked.path(), "_autosave1", true, true)["ok"], false);
    for kind in ["link", "hard", "fifo", "directory"] {
        let root = root();
        let path = root.path().join("saves/game.zip");
        match kind {
            "link" => symlink(&source, &path).unwrap(),
            "hard" => fs::hard_link(&source, &path).unwrap(),
            "fifo" => mkfifoat(CWD, &path, Mode::RUSR).unwrap(),
            _ => fs::create_dir(&path).unwrap(),
        }
        assert_eq!(plan(root.path(), "game", true, true)["code"], "conflict");
    }
    assert_eq!(fs::read_to_string(source).unwrap(), "retain me");
}

#[test]
fn validates_existing_names_even_when_latest_is_on() {
    let root = root();
    for name in [
        "",
        ".",
        "..",
        "../private",
        "/etc",
        "a/b",
        "a\\b",
        "--help",
        " private",
        "private ",
        "p\0x",
        "f\nx",
        "private.Tmp",
        "private.ZIP",
        &"a".repeat(65),
    ] {
        assert_eq!(plan(root.path(), name, true, true)["code"], "bad_request");
    }
    assert_eq!(
        plan(root.path(), &"a".repeat(64), false, true),
        decision(true)
    );
}
