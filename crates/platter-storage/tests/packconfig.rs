#![cfg(any(target_os = "linux", target_os = "macos"))]
use rustix::fs::{CWD, Mode, mkfifoat};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::fs;
use std::io::Write;
use std::os::unix::fs::symlink;
use std::path::Path;
use std::process::{Command, Stdio};
use tempfile::TempDir;

fn invoke(input: &[u8]) -> Value {
    let mut child = Command::new(env!("CARGO_BIN_EXE_platter-storage"))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    child.stdin.take().unwrap().write_all(input).unwrap();
    let result = child.wait_with_output().unwrap();
    assert!(result.status.success());
    assert!(result.stdout.len() < 128 * 1024);
    serde_json::from_slice(&result.stdout).unwrap()
}
fn expected(bytes: &[u8]) -> Value {
    json!({"size":bytes.len(),"sha256":format!("{:x}",Sha256::digest(bytes))})
}

fn row(path: &str) -> Value {
    json!({"path":path,"current":expected(b"private")})
}

fn check(root: &Path, entries: Value, omitted: usize) -> Value {
    let request =
        json!({"op":"checkPackConfig","root":root,"plan":{"entries":entries,"omitted":omitted}});
    let response = invoke(&serde_json::to_vec(&request).unwrap());
    let text = response.to_string();
    assert!(!text.contains(root.to_str().unwrap()));
    assert!(!text.contains("private"));
    assert!(!text.contains("sha256"));
    assert!(!text.contains(expected(b"private")["sha256"].as_str().unwrap()));
    response
}

#[test]
fn classifies_additions_removals_drift_and_identical_versions_without_exposing_digests() {
    let root = TempDir::new().unwrap();
    let configs = root.path().join("config");
    fs::create_dir_all(configs.join("nested")).unwrap();
    fs::create_dir(root.path().join("defaultconfigs")).unwrap();
    let mut entries = Vec::new();
    for (path, local, current, target) in [
        (
            "config/private",
            Some("private"),
            Some("private"),
            Some("private"),
        ),
        ("config/nested/☀", Some("old"), Some("old"), Some("new")),
        ("config/removal", Some("old"), Some("old"), None),
        ("config/changed", Some("own"), Some("old"), Some("new")),
        ("config/drift", Some("own"), Some("old"), Some("old")),
        ("config/long", Some("different size"), Some("old"), None),
        ("config/new", Some("own"), None, Some("new")),
        ("defaultconfigs/empty.cfg", Some(""), None, Some("")),
        ("config/pending/value", None, None, Some("new")),
        ("config/absent", None, Some("old"), Some("new")),
        ("config/missing/value", None, Some("old"), None),
        ("config/updated", Some("new"), Some("old"), Some("new")),
    ] {
        if let Some(content) = local {
            fs::write(root.path().join(path), content).unwrap();
        }
        let mut entry = json!({"path":path});
        if let Some(v) = current {
            entry["current"] = expected(v.as_bytes());
        }
        if let Some(v) = target {
            entry["target"] = expected(v.as_bytes());
        }
        entries.push(entry);
    }
    let result = check(root.path(), json!(entries), 0);
    assert_eq!(
        result,
        json!({"ok":true,"data":{
            "complete":true,"hashedBytes":25,"omitted":0,
            "matchedTarget":3,"matchedCurrent":2,"pending":1,
            "missing":{"count":2,"paths":["config/absent","config/missing/value"]},
            "modified":{"count":2,"paths":["config/changed","config/drift"]},
            "conflicts":{"count":1,"paths":["config/new"]},
            "removedModified":{"count":1,"paths":["config/long"]},
            "unsafe":{"count":0,"paths":[]},"unchecked":{"count":0,"paths":[]}
        }})
    );
}

#[test]
fn links_and_special_files_are_never_read_or_treated_as_missing() {
    let root = TempDir::new().unwrap();
    let outside = TempDir::new().unwrap();
    let secret = outside.path().join("value");
    fs::write(&secret, b"private").unwrap();
    let dir = root.path().join("config");
    fs::create_dir_all(dir.join("directory")).unwrap();
    symlink(outside.path(), dir.join("nested")).unwrap();
    symlink(&secret, dir.join("link")).unwrap();
    symlink(&dir, root.path().join("defaultconfigs")).unwrap();
    fs::hard_link(&secret, dir.join("hard")).unwrap();
    mkfifoat(CWD, dir.join("fifo"), Mode::RUSR).unwrap();
    let paths = [
        "config/directory",
        "config/fifo",
        "config/hard",
        "config/link",
        "config/nested/value",
        "defaultconfigs/link",
    ];
    let entries = json!(paths.map(row));
    let result = check(root.path(), entries.clone(), 0);
    let data = &result["data"];
    assert_eq!(data["complete"], false, "{result}");
    assert_eq!(data["hashedBytes"], 0);
    assert_eq!(data["unsafe"], json!({"count":6,"paths":paths}));
    assert_eq!(data["missing"]["count"], 0);
    let alias = outside.path().join("server");
    symlink(root.path(), &alias).unwrap();
    assert_eq!(check(&alias, entries, 0)["code"], "bad_request");
    assert_eq!(fs::read(&secret).unwrap(), b"private");
}

#[test]
fn storage_revalidates_every_scope_component_digest_and_budget() {
    let root = TempDir::new().unwrap();
    let invalid = |entries| {
        let result = check(root.path(), entries, 0);
        assert_eq!(result["code"], "bad_request", "{result}");
        assert!(result.get("data").is_none());
    };
    for name in [
        "config",
        "config/",
        "config//a",
        "config/../x",
        "config/.cache/a",
        "config/foo/.hidden",
        "defaultconfigs/.",
        "config/a.",
        "config/ b",
        "config/a /b",
        "config/a:b",
        "config/a\\b",
        "config/\u{202e}txt",
        "config/\u{0}a",
        "config/\n",
        "config2/x",
        "mods/example.jar",
        "Config/x",
        "server.properties",
        "/config/a",
        &format!("config/{}", "a/".repeat(15) + "x"),
        &format!("config/{}", "☀".repeat(86)),
        &format!("config/{}/{}", "a".repeat(200), "b".repeat(146)),
    ] {
        invalid(json!([row(name)]));
    }
    for collision in ["config/a", "config/A", "config/A/b"] {
        invalid(json!([row("config/a"), row(collision)]));
    }
    for entry in [
        json!({"path":"config/a"}),
        json!({"path":"config/a","target":expected(b""),"current":null}),
        json!({"path":"config/a","target":{"size":0,"sha256":"G".repeat(64)}}),
        json!({"path":"config/a","current":{"size":0,"sha256":"f".repeat(63)}}),
        json!({"path":"config/a","current":expected(b"x"),"other":true}),
        json!({"path":"config/a","target":{"size":268435457,"sha256":"0".repeat(64)}}),
    ] {
        invalid(json!([entry]));
    }
    invalid(
        json!([row("config/a"),{"path":"config/b","current":{"size":268435456,"sha256":"0".repeat(64)}}]),
    );
    invalid(json!(
        (0..513)
            .map(|n| row(&format!("config/{n}")))
            .collect::<Vec<_>>()
    ));
    assert_eq!(
        check(root.path(), json!([row("config/a")]), 8192)["code"],
        "bad_request"
    );
    let positional = json!(["config/a", expected(b"x"), expected(b"y")]);
    invalid(json!([positional]));
    invalid(json!([{"path":"config/a","target":[1,"0".repeat(64)]}]));
    let invalid_plan =
        json!({"op":"checkPackConfig","root":root.path(),"plan":[[row("config/a")],0]});
    assert_eq!(
        invoke(&serde_json::to_vec(&invalid_plan).unwrap())["code"],
        "bad_request"
    );
    let request =
        json!({"op":"checkPackConfig","root":root.path(),"plan":{"entries":[],"omitted":0}});
    let mut padded = serde_json::to_vec(&request).unwrap();
    padded.resize(576 * 1024, b' ');
    assert_eq!(invoke(&padded)["data"]["complete"], true);
    padded.push(b' ');
    assert_eq!(invoke(&padded)["code"], "bad_request");
}

#[test]
fn bounded_sorted_issue_samples_report_full_counts_and_omissions() {
    let root = TempDir::new().unwrap();
    let path = |i| format!("defaultconfigs/mod/{i:03}.toml");
    let entries = (0..512).rev().map(|i| row(&path(i))).collect::<Vec<_>>();
    let result = check(root.path(), json!(entries), 7680);
    let data = &result["data"];
    assert_eq!(data["complete"], false, "{result}");
    assert_eq!(data["omitted"], 7680);
    assert_eq!(data["hashedBytes"], 0);
    assert_eq!(
        data["missing"],
        json!({"count":512,"paths":(0..30).map(path).collect::<Vec<_>>()})
    );
}
