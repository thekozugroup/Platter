#![cfg(any(target_os = "linux", target_os = "macos"))]
use serde_json::{Value, json};
use std::fs;
use std::os::unix::fs::symlink;
use std::path::Path;
use std::process::{Command, Stdio};
use tempfile::TempDir;

fn inspect(root: &Path, server: &str, records: Value) -> Value {
    let mut child = Command::new(env!("CARGO_BIN_EXE_platter-storage"))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    serde_json::to_writer(
        child.stdin.take().unwrap(),
        &json!({"op":"inventory","root":root,"serverId":server,"records":records}),
    )
    .unwrap();
    let result = child.wait_with_output().unwrap();
    assert!(result.status.success());
    assert!(result.stdout.len() < 64 * 1024);
    let output: Value = serde_json::from_slice(&result.stdout).unwrap();
    assert!(!output.to_string().contains(root.to_str().unwrap()));
    output
}

fn record(id: &str, size: Option<u64>) -> Value {
    json!({"id":id,"completed":true,"sizeBytes":size})
}

#[test]
fn missing_root_never_created_or_confused_with_a_link() {
    let root = TempDir::new().unwrap();
    let backups = root.path().join("backups");
    let input = json!([record("bak_legacy", None)]);
    let absent = inspect(&backups, "srv_1", input.clone());
    assert_eq!(
        absent["data"],
        json!({"complete":true,"checkedBackups":1,"recognizedFiles":0,
        "issues":[{"backupId":"bak_legacy","file":"archive","reason":"missing","sizeBytes":null,"expectedSizeBytes":null}]})
    );
    assert!(!backups.exists());
    fs::create_dir(&backups).unwrap();
    assert_eq!(inspect(&backups, "srv_1", input.clone()), absent);
    assert!(!backups.join("srv_1").exists());
    let other = backups.join("srv_2");
    fs::create_dir(&other).unwrap();
    fs::write(other.join("bak_private.tar.gz"), "private").unwrap();
    symlink(&other, backups.join("srv_1")).unwrap();
    symlink(&backups, root.path().join("link")).unwrap();
    for blocked in [
        inspect(&backups, "srv_1", input.clone()),
        inspect(&root.path().join("link"), "srv_2", input.clone()),
    ] {
        assert_eq!(blocked["ok"], false);
        assert!(!blocked.to_string().contains("private"));
    }
    for invalid in ["svc_2", "srv_", "srv_../srv_2", "srv_2/", "srv_2\0"] {
        assert_eq!(inspect(&backups, invalid, input.clone())["ok"], false);
    }
    for invalid in [
        json!([record("bak_../srv_2", None)]),
        json!([record("bak_x", None), record("bak_x", None)]),
        json!(vec![record("bak_x", None); 257]),
    ] {
        assert_eq!(inspect(&backups, "srv_2", invalid)["ok"], false);
    }
}

#[test]
fn checks_exact_names_in_one_directory_and_never_reads_or_repairs_files() {
    let root = TempDir::new().unwrap();
    let server = root.path().join("srv_1");
    fs::create_dir(&server).unwrap();
    let other = root.path().join("srv_2");
    fs::create_dir(&other).unwrap();
    fs::write(other.join("bak_private.tar.gz"), "private").unwrap();
    for name in [
        "bak_ok.tar.gz",
        "bak_legacy.tar.gz",
        "bak_size.tar.gz",
        "bak_failed.tar.gz",
        "bak_lost-1_X.tar.gz",
        "bak_failed.tar.gz.part",
        "bak_staged.tar.gz.part",
        "bak_old.tar.gz.part.more",
        "bak_.tar.gz",
        "private.tar.gz",
        "bak_*.tar.gz",
        "bak_世界.tar.gz",
    ] {
        fs::write(server.join(name), "test").unwrap();
    }
    // APFS requires well-formed UTF-8. Linux also accepts arbitrary name bytes.
    #[cfg(target_os = "linux")]
    {
        use std::os::unix::ffi::OsStrExt;
        fs::write(
            server.join(std::ffi::OsStr::from_bytes(b"bak_\xff.tar.gz")),
            "ignored",
        )
        .unwrap();
    }
    fs::create_dir(server.join("nested")).unwrap();
    fs::write(server.join("nested/bak_private.tar.gz"), "private").unwrap();
    let records = json!([record("bak_ok",Some(4)),record("bak_size",Some(7)),record("bak_legacy",None),
        record("bak_missing",Some(42)),{"id":"bak_failed","completed":false,"sizeBytes":null}]);
    let result = inspect(root.path(), "srv_1", records);
    let data = &result["data"];
    assert_eq!(data["complete"], true);
    assert_eq!(data["checkedBackups"], 4);
    assert_eq!(data["recognizedFiles"], 7);
    let issues = data["issues"].as_array().unwrap();
    assert_eq!(issues.len(), 6);
    assert!(issues.contains(&json!({"backupId":"bak_size","file":"archive","reason":"size_mismatch","sizeBytes":4,"expectedSizeBytes":7})));
    assert!(issues.contains(&json!({"backupId":"bak_missing","file":"archive","reason":"missing","sizeBytes":null,"expectedSizeBytes":42})));
    for (id, reason, file) in [
        ("bak_failed", "unconfirmed", "archive"),
        ("bak_failed", "partial", "partial"),
        ("bak_lost-1_X", "untracked", "archive"),
        ("bak_staged", "partial", "partial"),
    ] {
        assert!(issues.contains(&json!({"backupId":id,"file":file,"reason":reason,"sizeBytes":4,"expectedSizeBytes":null})));
    }
    assert!(!result.to_string().contains("private"));
    assert_eq!(fs::read(server.join("bak_failed.tar.gz")).unwrap(), b"test");
    assert_eq!(
        fs::read(server.join("bak_failed.tar.gz.part")).unwrap(),
        b"test"
    );
}

#[test]
fn links_directories_and_fifos_have_no_size_and_cannot_mask_an_unsafe_path() {
    let root = TempDir::new().unwrap();
    let server = root.path().join("srv_A");
    fs::create_dir(&server).unwrap();
    let foreign = root.path().join("private");
    fs::write(&foreign, "private").unwrap();
    fs::hard_link(&foreign, server.join("bak_hard.tar.gz")).unwrap();
    symlink(&foreign, server.join("bak_link.tar.gz")).unwrap();
    symlink("nowhere", server.join("bak_dangling.tar.gz.part")).unwrap();
    fs::create_dir(server.join("bak_dir.tar.gz")).unwrap();
    rustix::fs::mkfifoat(
        rustix::fs::CWD,
        server.join("bak_fifo.tar.gz"),
        rustix::fs::Mode::RWXU,
    )
    .unwrap();
    let result = inspect(root.path(), "srv_A", json!([record("bak_link", Some(7))]));
    let data = &result["data"];
    assert_eq!(data["complete"], true);
    assert_eq!(data["recognizedFiles"], 0);
    let issues = data["issues"].as_array().unwrap();
    assert_eq!(issues.len(), 5);
    assert!(
        issues
            .iter()
            .all(|i| i["reason"] == "unsafe" && i["sizeBytes"].is_null())
    );
    assert_eq!(fs::read(&foreign).unwrap(), b"private");
}

#[test]
fn clipping_known_issues_and_untracked_files_is_explicit_and_still_checks_completed_records() {
    let root = TempDir::new().unwrap();
    let server = root.path().join("srv_A");
    fs::create_dir(&server).unwrap();
    let rows: Vec<_> = (0..129)
        .map(|n| record(&format!("bak_{n}"), None))
        .collect();
    let result = inspect(root.path(), "srv_A", json!(rows));
    assert_eq!(result["data"]["complete"], false);
    assert_eq!(result["data"]["checkedBackups"], 129);
    assert_eq!(result["data"]["issues"].as_array().unwrap().len(), 128);
    for i in 0..513 {
        fs::write(server.join(format!("bak_{i}.tar.gz")), b"").unwrap();
    }
    fs::write(server.join("bak_expected.tar.gz"), b"ok").unwrap();
    let result = inspect(
        root.path(),
        "srv_A",
        json!([record("bak_expected", Some(2)), record("bak_gone", None)]),
    );
    assert_eq!(result["data"]["checkedBackups"], 2);
    assert_eq!(result["data"]["recognizedFiles"], 513);
    assert_eq!(result["data"]["complete"], false);
    assert_eq!(result["data"]["issues"][0]["backupId"], "bak_gone");
    assert_eq!(result["data"]["issues"][0]["reason"], "missing");
}
