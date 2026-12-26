#![cfg(any(target_os = "linux", target_os = "macos"))]

use flate2::Compression;
use flate2::write::GzEncoder;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::fs;
use std::io::Write;
use std::os::unix::fs::{MetadataExt, symlink};
use std::path::PathBuf;
use std::process::{Command, Stdio};
use tar::{Builder, EntryType, Header};
use tempfile::TempDir;

fn run(request: Value) -> Value {
    let mut child = Command::new(env!("CARGO_BIN_EXE_platter-storage"))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    serde_json::to_writer(child.stdin.take().unwrap(), &request).unwrap();
    let output = child.wait_with_output().unwrap();
    assert!(output.status.success());
    let result: Value = serde_json::from_slice(&output.stdout).unwrap();
    assert!(result["ok"].is_boolean());
    result
}

#[test]
fn only_publish_or_discard_the_staged_backup_under_its_original_name() {
    let fixture = Fixture::new();
    let dir = fixture.tmp.path().join("private").join("backups");
    let archive = dir.join("bak_trial.tar.gz");
    let staged = archive.with_extension("gz.part");
    let mut request = fixture.backup(&[]);
    request["archive"] = json!(staged);
    let write = || {
        let out = run(request.clone());
        assert_eq!(out["ok"], true, "{out}");
        out["data"]["receipt"].as_str().unwrap().to_string()
    };
    let finish = |receipt: &str, publish| {
        run(json!({
            "op": "finishbackup", "root": dir, "id": "bak_trial", "receipt": receipt, "publish": publish
        }))
    };

    let receipt = write();
    assert_eq!(finish("unknown", false)["ok"], false);
    assert!(staged.exists());
    let moved = dir.with_file_name("moved");
    fs::rename(&dir, &moved).unwrap();
    symlink(&moved, &dir).unwrap();
    assert_eq!(finish(&receipt, true)["ok"], false);
    assert_eq!(finish(&receipt, false)["ok"], false);
    fs::remove_file(&dir).unwrap();
    fs::rename(&moved, &dir).unwrap();
    let copy = fs::read(&staged).unwrap();
    assert_eq!(finish(&receipt, true)["ok"], true);
    assert_eq!(fs::read(&archive).unwrap(), copy);
    assert!(!staged.exists());
    // Collision cleanup may remove only the acknowledged stage.
    assert_eq!(finish(&write(), true)["ok"], false);
    assert!(!staged.exists());
    assert_eq!(fs::read(&archive).unwrap(), copy);
    fs::remove_file(&archive).unwrap();
    assert_eq!(finish(&write(), false)["ok"], true);
    assert!(!staged.exists());
    assert!(!archive.exists());

    let receipt = write();
    let original = dir.join("original");
    fs::rename(&staged, &original).unwrap();
    fs::write(&staged, &copy).unwrap();
    assert_eq!(finish(&receipt, true)["ok"], false);
    assert_eq!(finish(&receipt, false)["ok"], false);
    assert_eq!(fs::read(&staged).unwrap(), copy);
    fs::remove_file(&staged).unwrap();
    symlink(&original, &staged).unwrap();
    assert_eq!(finish(&receipt, true)["ok"], false);
    assert_eq!(finish(&receipt, false)["ok"], false);
    assert_eq!(fs::read(&original).unwrap(), copy);
    assert!(staged.is_symlink());
    assert!(!archive.exists());
}

#[test]
fn rotation_only_removes_regular_archives_inside_the_opened_directory() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().join("backups");
    let archive = root.join("bak_abc.tar.gz");
    let outside = tmp.path().join("other");
    let remove = |id: &str| run(json!({"op": "removebackup", "root": root, "id": id}));
    for id in [
        "",
        "bak_",
        "bak_.",
        "bak_a/../b",
        "../other",
        "srv_abc",
        &"bak_a".repeat(16),
    ] {
        assert_eq!(remove(id)["ok"], false);
    }
    assert_eq!(remove("bak_abc")["ok"], true);
    fs::create_dir(&root).unwrap();
    fs::create_dir(&archive).unwrap();
    assert_eq!(remove("bak_abc")["ok"], false);
    fs::remove_dir(&archive).unwrap();
    fs::write(&outside, "keep").unwrap();
    symlink(&outside, &archive).unwrap();
    assert_eq!(remove("bak_abc")["ok"], false);
    fs::remove_file(&archive).unwrap();
    fs::hard_link(&outside, &archive).unwrap();
    assert_eq!(remove("bak_abc")["ok"], false);
    fs::remove_file(&archive).unwrap();
    assert_eq!(fs::read(&outside).unwrap(), b"keep");
    fs::write(&archive, "original").unwrap();
    let moved = tmp.path().join("moved");
    fs::rename(&root, &moved).unwrap();
    symlink(&moved, &root).unwrap();
    assert_eq!(remove("bak_abc")["ok"], false);
    fs::remove_file(&root).unwrap();
    fs::rename(moved, &root).unwrap();
    assert_eq!(fs::read(&archive).unwrap(), b"original");
    assert_eq!(remove("bak_abc")["ok"], true);
    assert!(!archive.exists());
    assert_eq!(remove("bak_abc")["ok"], true);
}

struct Fixture {
    tmp: TempDir,
    root: PathBuf,
    archive: PathBuf,
}

impl Fixture {
    fn new() -> Self {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("server");
        let archive = tmp.path().join("backup.tar.gz");
        fs::create_dir_all(root.join("world")).unwrap();
        fs::write(root.join("extra"), b"keep").unwrap();
        fs::write(root.join("world/level.dat"), b"old").unwrap();
        Self { tmp, root, archive }
    }

    fn request(&self, bytes: &[u8], truncate: bool) -> Value {
        fs::write(&self.archive, bytes).unwrap();
        json!({
            "op":"restore","root":self.root,"archive":self.archive,
            "checksum":format!("{:x}", Sha256::digest(bytes)),
            "truncate":truncate,"maxBytes":1024
        })
    }

    fn verify(&self, bytes: &[u8]) -> Value {
        fs::write(&self.archive, bytes).unwrap();
        json!({
            "op":"verifybackup","root":self.root,"archive":self.archive,
            "checksum":format!("{:x}", Sha256::digest(bytes)),
            "sizeBytes":bytes.len(),"maxBytes":1024
        })
    }

    fn expect_failure(&self, request: Value) -> Value {
        let original = fs::metadata(&self.root).unwrap();
        let result = run(request);
        assert_eq!(result["ok"], false, "{result}");
        assert_eq!(original.ino(), fs::metadata(&self.root).unwrap().ino());
        assert_eq!(fs::read(self.root.join("world/level.dat")).unwrap(), b"old");
        assert_eq!(fs::read(self.root.join("extra")).unwrap(), b"keep");
        self.no_staging();
        result
    }

    fn no_staging(&self) {
        assert!(fs::read_dir(self.tmp.path()).unwrap().all(|item| {
            !item
                .unwrap()
                .file_name()
                .to_string_lossy()
                .contains(".platter-")
        }));
    }
}

fn compress(raw: &[u8]) -> Vec<u8> {
    let mut encoder = GzEncoder::new(Vec::new(), Compression::default());
    encoder.write_all(raw).unwrap();
    encoder.finish().unwrap()
}

fn append(builder: &mut Builder<Vec<u8>>, path: &str, kind: EntryType, bytes: &[u8]) {
    let mut header = Header::new_ustar();
    // Deliberately bypass the tar writer's path restrictions for negative tests.
    header.as_mut_bytes()[..path.len()].copy_from_slice(path.as_bytes());
    header.set_mode(0o6751);
    header.set_entry_type(kind);
    if kind == EntryType::Symlink || kind == EntryType::Link {
        header.set_link_name("../outside").unwrap();
    }
    header.set_size(bytes.len() as u64);
    header.set_cksum();
    builder.append(&header, bytes).unwrap();
}

fn tree() -> Builder<Vec<u8>> {
    let mut builder = Builder::new(Vec::new());
    append(&mut builder, "./", EntryType::Directory, &[]);
    append(&mut builder, "./world/", EntryType::Directory, &[]);
    append(
        &mut builder,
        "./world/level.dat",
        EntryType::Regular,
        b"restored",
    );
    builder
}

fn archive() -> Vec<u8> {
    compress(&tree().into_inner().unwrap())
}

#[test]
fn merge_or_truncate_swaps_only_a_complete_tree_and_masks_special_modes() {
    for truncate in [false, true] {
        let f = Fixture::new();
        let original = fs::metadata(&f.root).unwrap();
        let response = run(f.request(&archive(), truncate));
        assert_eq!(response["ok"], true, "{response}");
        assert_ne!(fs::metadata(&f.root).unwrap().ino(), original.ino());
        assert_eq!(f.root.join("extra").exists(), !truncate);
        assert_eq!(
            fs::read(f.root.join("world/level.dat")).unwrap(),
            b"restored"
        );
        assert_eq!(
            fs::metadata(f.root.join("world/level.dat")).unwrap().mode() & 0o7777,
            0o751
        );
        assert_eq!(response["data"]["bytes"], if truncate { 8 } else { 12 });
        assert_eq!(response, run(json!({"op":"usage","root":f.root})));
        f.no_staging();
    }
}

#[test]
fn valid_checksum_does_not_authorize_corrupt_or_incomplete_archives() {
    let f = Fixture::new();
    let tar = tree().into_inner().unwrap();
    let valid = compress(&tar);
    let mut bad_crc = valid.clone();
    let i = bad_crc.len() - 8;
    bad_crc[i] ^= 1;
    let mut bad_header = tar.clone();
    bad_header[1024] ^= 1;
    for damaged in [
        b"not a gzip file".to_vec(),
        bad_crc,
        compress(&bad_header),
        valid[..valid.len() - 2].to_vec(),
        compress(&tar[..tar.len() - 512]),
        compress(&tar[..tar.len() - 1024]),
        compress(&tar[..1539]),
        compress(&[0; 1024]),
        [valid.clone(), valid.clone()].concat(),
        [valid.clone(), vec![0]].concat(),
    ] {
        assert_eq!(f.expect_failure(f.verify(&damaged))["code"], "bad_request");
        for truncate in [true, false] {
            f.expect_failure(f.request(&damaged, truncate));
        }
    }
}

#[test]
fn verify_backup_checks_all_members_without_a_server_or_staging_directory() {
    let f = Fixture::new();
    let mut tar = Builder::new(Vec::new());
    append(
        &mut tar,
        "./world/region/r.0.0.mca",
        EntryType::Regular,
        b"data",
    );
    append(&mut tar, "world/", EntryType::Directory, &[]);
    append(&mut tar, ".", EntryType::Directory, &[]);
    let mut request = f.verify(&compress(&tar.into_inner().unwrap()));
    let parent = f.tmp.path().join("absent");
    request["root"] = json!(parent.join("world"));
    request["maxBytes"] = json!(4);
    for legacy in [false, true] {
        if legacy {
            request["sizeBytes"] = Value::Null;
        }
        assert_eq!(
            run(request.clone()),
            json!({"ok":true,"data":{"bytes":4,"entries":3}})
        );
        assert!(!parent.exists());
        f.no_staging();
    }
}

#[test]
fn verify_backup_enforces_compressed_size_checksum_and_expanded_bounds() {
    let f = Fixture::new();
    let bytes = archive();
    let request = f.verify(&bytes);
    for (field, value, code) in [
        ("checksum", json!("0".repeat(64)), "conflict"),
        ("sizeBytes", json!(bytes.len() + 1), "conflict"),
        ("maxBytes", json!(7), "insufficient_resources"),
        ("checksum", json!("g".repeat(64)), "bad_request"),
        ("maxBytes", json!(0), "bad_request"),
        ("root", json!("relative"), "bad_request"),
        ("truncate", json!(false), "bad_request"),
    ] {
        let mut invalid = request.clone();
        invalid[field] = value;
        assert_eq!(f.expect_failure(invalid)["code"], code);
    }
    let mut corrupt = bytes;
    corrupt[0] ^= 1;
    fs::write(&f.archive, &corrupt).unwrap();
    assert_eq!(f.expect_failure(request.clone())["code"], "conflict");
    fs::remove_file(&f.archive).unwrap();
    assert_eq!(f.expect_failure(request.clone())["code"], "not_found");
    // A sparse file exercises the compressed-input limit without reading
    // or writing its contents, including on legacy rows without a size.
    fs::File::create(&f.archive)
        .unwrap()
        .set_len(257 * 1024 * 1024)
        .unwrap();
    let mut legacy = request;
    legacy.as_object_mut().unwrap().remove("sizeBytes");
    assert_eq!(f.expect_failure(legacy)["code"], "insufficient_resources");
}

#[test]
fn verify_backup_counts_implicit_parents_and_conflicts_in_either_order() {
    let f = Fixture::new();
    for paths in [
        ["world", "world/file"],
        ["world/file", "world"],
        ["world/file", "./world/file"],
    ] {
        let mut tar = Builder::new(Vec::new());
        for path in paths {
            append(&mut tar, path, EntryType::Regular, &[]);
        }
        assert_eq!(
            f.expect_failure(f.verify(&compress(&tar.into_inner().unwrap())))["code"],
            "conflict"
        );
    }
    let mut tar = Builder::new(Vec::new());
    for n in 0..2049 {
        append(&mut tar, &format!("{n}/empty"), EntryType::Regular, &[]);
    }
    let request = f.verify(&compress(&tar.into_inner().unwrap()));
    assert_eq!(f.expect_failure(request)["code"], "insufficient_resources");
}

#[test]
fn verify_backup_rejects_archive_links_and_does_not_follow_parent_aliases() {
    let f = Fixture::new();
    let mut request = f.verify(&archive());
    let alias = f.tmp.path().join("alias");
    symlink(&f.archive, &alias).unwrap();
    request["archive"] = json!(alias);
    assert_eq!(f.expect_failure(request.clone())["code"], "bad_request");
    fs::remove_file(&alias).unwrap();
    symlink(f.tmp.path(), &alias).unwrap();
    request["archive"] = json!(alias.join("backup.tar.gz"));
    assert_eq!(f.expect_failure(request.clone())["code"], "bad_request");
    fs::hard_link(&f.archive, f.tmp.path().join("second")).unwrap();
    request["archive"] = json!(f.archive);
    assert_eq!(f.expect_failure(request)["code"], "bad_request");
}

#[test]
fn checksum_is_rechecked_on_the_exact_bytes_consumed() {
    let f = Fixture::new();
    let mut request = f.request(&archive(), true);
    request["checksum"] = json!("0".repeat(64));
    assert_eq!(f.expect_failure(request)["code"], "conflict");
}

#[test]
fn refuse_conflicts_traversal_links_and_special_files_even_after_a_valid_member() {
    let f = Fixture::new();
    let outside = f.tmp.path().join("outside");
    fs::write(&outside, b"safe").unwrap();
    for (path, kind) in [
        ("../outside", EntryType::Regular),
        ("world/../../outside", EntryType::Regular),
        ("/absolute", EntryType::Regular),
        ("C:\\world", EntryType::Regular),
        ("a/../world/level.dat", EntryType::Regular),
        ("world/level.dat", EntryType::Regular),
        ("world/level.dat/file", EntryType::Regular),
        ("world/", EntryType::Directory),
        ("world/link", EntryType::Symlink),
        ("world/link", EntryType::Link),
        ("world/pipe", EntryType::Fifo),
        ("world/dev", EntryType::Char),
        ("world/dev", EntryType::GNUSparse),
    ] {
        let mut builder = tree();
        append(&mut builder, path, kind, &[]);
        let bytes = compress(&builder.into_inner().unwrap());
        f.expect_failure(f.verify(&bytes));
        f.expect_failure(f.request(&bytes, true));
        assert_eq!(fs::read(&outside).unwrap(), b"safe");
    }
}

#[test]
fn respects_file_and_merge_budgets_before_committing() {
    let f = Fixture::new();
    for (truncate, limit) in [(true, 7), (false, 11)] {
        let mut request = f.request(&archive(), truncate);
        request["maxBytes"] = json!(limit);
        assert_eq!(f.expect_failure(request)["code"], "insufficient_resources");
    }
    let mut builder = tree();
    append(
        &mut builder,
        "PaxHeader",
        EntryType::XHeader,
        &vec![0; 65537],
    );
    let oversized = compress(&builder.into_inner().unwrap());
    assert_eq!(
        f.expect_failure(f.verify(&oversized))["code"],
        "insufficient_resources"
    );
    assert_eq!(
        f.expect_failure(f.request(&oversized, true))["code"],
        "insufficient_resources"
    );
}

#[test]
fn long_pax_paths_are_validated_before_creation() {
    let f = Fixture::new();
    let path = format!("./world/{}", "é".repeat(75));
    for (value, valid) in [
        (path.as_str(), true),
        ("../escape", false),
        (&"a/".repeat(129), false),
    ] {
        let mut builder = tree();
        builder
            .append_pax_extensions([("path", value.as_bytes())])
            .unwrap();
        append(&mut builder, "placeholder", EntryType::Regular, b"ok");
        let request = f.request(&compress(&builder.into_inner().unwrap()), true);
        if valid {
            let result = run(request);
            assert_eq!(result["ok"], true, "{result}");
            assert_eq!(fs::read(f.root.join(value)).unwrap(), b"ok");
        } else {
            assert_eq!(run(request)["ok"], false);
            assert!(!f.tmp.path().join("escape").exists());
        }
    }
}

#[test]
fn local_usage_skips_symlinks_and_never_opens_a_linked_root() {
    let f = Fixture::new();
    let outside = f.tmp.path().join("outside");
    fs::create_dir(&outside).unwrap();
    fs::write(outside.join("secret"), b"outside file").unwrap();
    symlink(&outside, f.root.join("link")).unwrap();
    symlink(&f.root, f.root.join("cycle")).unwrap();
    let usage = run(json!({"op":"usage","root":f.root}));
    assert_eq!(usage["data"]["bytes"], 7);
    let linked = run(json!({"op":"usage","root":f.root.join("link")}));
    assert_eq!(linked["ok"], false);
    f.expect_failure(f.request(&archive(), false));
    assert_eq!(fs::read(outside.join("secret")).unwrap(), b"outside file");
}

#[test]
fn live_file_directory_collisions_are_never_merged_destructively() {
    let f = Fixture::new();
    let mut builder = tree();
    append(
        &mut builder,
        "extra/subdir",
        EntryType::Regular,
        b"contents",
    );
    let backup = compress(&builder.into_inner().unwrap());
    assert_eq!(
        f.expect_failure(f.request(&backup, false))["code"],
        "conflict"
    );
}

#[test]
fn a_disconnected_caller_does_not_publish_a_restore() {
    let f = Fixture::new();
    for request in [f.request(&archive(), true), f.verify(&archive())] {
        let mut child = Command::new(env!("CARGO_BIN_EXE_platter-storage"))
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        // Close the API side before sending the request. The worker must see the
        // broken reply channel before its commit, even with a valid archive.
        drop(child.stdout.take());
        serde_json::to_writer(child.stdin.take().unwrap(), &request).unwrap();
        assert!(!child.wait().unwrap().success());
    }
    assert_eq!(fs::read(f.root.join("world/level.dat")).unwrap(), b"old");
    assert_eq!(fs::read(f.root.join("extra")).unwrap(), b"keep");
    f.no_staging();
}

#[test]
fn merge_preserves_existing_file_times_and_refuses_hard_links() {
    let f = Fixture::new();
    let extra = f.root.join("extra");
    let time = std::time::UNIX_EPOCH + std::time::Duration::from_secs(1_650_000_000);
    fs::File::open(&extra).unwrap().set_modified(time).unwrap();
    let outside = f.tmp.path().join("outside");
    fs::hard_link(&extra, &outside).unwrap();
    f.expect_failure(f.request(&archive(), false));
    assert_eq!(fs::read(&outside).unwrap(), b"keep");
    fs::remove_file(&outside).unwrap();
    let result = run(f.request(&archive(), false));
    assert_eq!(result["ok"], true, "{result}");
    assert_eq!(fs::metadata(extra).unwrap().modified().unwrap(), time);
}

#[test]
fn recovery_without_a_game_directory_publishes_once_after_complete_verification() {
    for truncate in [true, false] {
        let f = Fixture::new();
        let saved = f.tmp.path().join("saved");
        fs::rename(&f.root, &saved).unwrap();
        let mut invalid = f.request(&archive(), truncate);
        invalid["checksum"] = json!("0".repeat(64));
        assert_eq!(run(invalid)["ok"], false);
        assert!(!f.root.exists());
        f.no_staging();
        let result = run(f.request(&archive(), truncate));
        assert_eq!(result["ok"], true, "{result}");
        assert_eq!(
            fs::read(f.root.join("world/level.dat")).unwrap(),
            b"restored"
        );
        assert_eq!(fs::read(saved.join("world/level.dat")).unwrap(), b"old");
        assert_eq!(fs::metadata(&f.root).unwrap().mode() & 0o7777, 0o700);
        f.no_staging();
    }
}

#[test]
fn recovery_never_creates_a_missing_or_linked_storage_parent() {
    let f = Fixture::new();
    let parent = f.tmp.path().join("empty");
    let alias = f.tmp.path().join("alias");
    fs::create_dir(&parent).unwrap();
    for linked in [false, true] {
        if linked {
            symlink(&parent, &alias).unwrap();
        }
        let mut request = f.request(&archive(), false);
        request["root"] = json!(alias.join("game"));
        f.expect_failure(request);
        assert!(fs::read_dir(&parent).unwrap().next().is_none());
        assert_eq!(alias.is_symlink(), linked);
    }
}

#[test]
fn linked_archive_or_root_is_never_opened_for_restore() {
    let f = Fixture::new();
    let mut request = f.request(&archive(), true);
    let alias = f.tmp.path().join("archive-alias");
    symlink(&f.archive, &alias).unwrap();
    request["archive"] = json!(alias);
    f.expect_failure(request);
    let mut request = f.request(&archive(), true);
    let alias = f.tmp.path().join("directory-alias");
    symlink(&f.root, &alias).unwrap();
    request["root"] = json!(alias);
    f.expect_failure(request);
}

impl Fixture {
    fn backup(&self, ignore: &[&str]) -> Value {
        json!({
            "op":"backup","root":self.root,"archive":self.archive.with_extension("gz.part"),
            "ignore":ignore,"maxBytes":1024
        })
    }

    fn create_and_check(&self, request: &Value) -> Value {
        let result = run(request.clone());
        assert_eq!(result["ok"], true, "{result}");
        let archive = request["archive"].as_str().unwrap();
        let data = fs::read(archive).unwrap();
        assert_eq!(result["data"]["bytes"], data.len());
        assert_eq!(
            result["data"]["checksum"],
            format!("{:x}", Sha256::digest(&data))
        );
        assert_eq!(fs::metadata(archive).unwrap().mode() & 0o777, 0o600);
        result["data"].clone()
    }
}

#[test]
fn native_backup_round_trips_long_unicode_paths_modes_and_times_in_both_modes() {
    use std::os::unix::fs::PermissionsExt;
    let f = Fixture::new();
    let dir = f.root.join("world");
    let path = dir.join(format!("{}.mca", "🐈".repeat(45)));
    let modified = std::time::UNIX_EPOCH + std::time::Duration::from_secs(1_650_000_000);
    fs::write(&path, b"region").unwrap();
    fs::set_permissions(&path, fs::Permissions::from_mode(0o6751)).unwrap();
    fs::set_permissions(&dir, fs::Permissions::from_mode(0o751)).unwrap();
    for item in [&path, &dir] {
        fs::File::open(item)
            .unwrap()
            .set_modified(modified)
            .unwrap();
    }
    let mut request = f.backup(&[]);
    request["maxBytes"] = json!(13);
    let saved = f.create_and_check(&request);
    assert_eq!(saved["entries"], 4);
    assert_eq!(
        run(json!({
            "op":"verifybackup","root":f.root,"archive":request["archive"],
            "sizeBytes":saved["bytes"],"maxBytes":13,"checksum":saved["checksum"]
        })),
        json!({"ok":true,"data":{"entries":4,"bytes":13}})
    );
    for truncate in [false, true] {
        fs::write(&path, b"new").unwrap();
        fs::create_dir_all(f.root.join("unrelated")).unwrap();
        let result = run(json!({
            "op":"restore","root":f.root,"archive":request["archive"],
            "truncate":truncate,"maxBytes":13,"checksum":saved["checksum"]
        }));
        assert_eq!(result["ok"], true, "{result}");
        assert!(result["data"]["warning"].is_null());
        assert_eq!(fs::read(&path).unwrap(), b"region");
        assert_eq!(f.root.join("unrelated").exists(), !truncate);
        for item in [&path, &dir] {
            let metadata = fs::metadata(item).unwrap();
            assert_eq!(metadata.mode() & 0o7777, 0o751);
            assert_eq!(metadata.modified().unwrap(), modified);
        }
        f.no_staging();
    }
}

#[test]
fn only_explicitly_ignored_links_and_special_files_are_skipped_and_failure_allows_retry() {
    let f = Fixture::new();
    let external = f.tmp.path().join("outside");
    fs::write(&external, b"secret").unwrap();
    symlink(&external, f.root.join("world/alias")).unwrap();
    fs::hard_link(&external, f.root.join("world/hard")).unwrap();
    let socket = std::os::unix::net::UnixListener::bind(f.root.join("socket")).unwrap();
    for missing in ["alias", "hard", "socket"] {
        let ignored = ["alias", "hard", "socket"]
            .into_iter()
            .filter(|s| *s != missing)
            .collect::<Vec<_>>();
        let request = f.backup(&ignored);
        let result = f.expect_failure(request.clone());
        assert_eq!(result["code"], "bad_request");
        assert!(result["message"].as_str().unwrap().contains("Exclude"));
        assert!(!std::path::Path::new(request["archive"].as_str().unwrap()).exists());
    }
    let saved = f.create_and_check(&f.backup(&["world/a?ias", "**/hard", "socket"]));
    assert_eq!(saved["entries"], 3);
    assert_eq!(fs::read(&external).unwrap(), b"secret");
    drop(socket);
}

#[test]
fn backup_budget_and_destinations_fail_closed_without_clobbering_existing_archives() {
    let f = Fixture::new();
    let mut request = f.backup(&[]);
    request["maxBytes"] = json!(6);
    assert_eq!(f.expect_failure(request)["code"], "insufficient_resources");
    f.expect_failure(f.backup(&["x"; 51]));
    f.expect_failure(f.backup(&[&"🌘".repeat(101)]));
    let alias = f.tmp.path().join("alias");
    symlink(f.tmp.path(), &alias).unwrap();
    for path in [
        f.root.join("world/test.part"),
        f.archive.clone(),
        alias.join("test.part"),
    ] {
        let mut request = f.backup(&[]);
        request["archive"] = json!(path);
        f.expect_failure(request);
        assert!(!path.exists());
    }
    let request = f.backup(&[]);
    let first = f.create_and_check(&request);
    let archive = request["archive"].as_str().unwrap();
    assert_eq!(f.expect_failure(request.clone())["code"], "conflict");
    assert_eq!(
        first["checksum"],
        format!("{:x}", Sha256::digest(fs::read(archive).unwrap()))
    );
}

#[test]
fn root_only_archives_are_valid_when_empty_or_filtered() {
    for empty in [false, true] {
        let f = Fixture::new();
        if empty {
            fs::remove_dir_all(f.root.join("world")).unwrap();
            fs::remove_file(f.root.join("extra")).unwrap();
        }
        let request = f.backup(if empty { &[] } else { &["*"] });
        let saved = f.create_and_check(&request);
        assert_eq!(saved["entries"], 0);
        for truncate in [false, true] {
            let result = run(json!({
                "op":"restore","root":f.root,"archive":request["archive"],
                "truncate":truncate,"maxBytes":1024,"checksum":saved["checksum"]
            }));
            assert_eq!(result["ok"], true, "{result}");
            assert_eq!(
                fs::read_dir(&f.root).unwrap().count(),
                if empty || truncate { 0 } else { 2 }
            );
        }
    }
}

#[test]
fn native_backup_handles_many_entries_with_hierarchical_ignores() {
    let f = Fixture::new();
    fs::create_dir(f.root.join("cache")).unwrap();
    fs::write(f.root.join("cache/never"), [0; 2048]).unwrap();
    for n in 0..512 {
        fs::write(f.root.join(format!("world/{n}.dat")), b"x").unwrap();
        fs::write(f.root.join(format!("world/{n}.log")), b"x").unwrap();
    }
    let request = f.backup(&["cache/**", "*.log"]);
    let saved = f.create_and_check(&request);
    assert_eq!(saved["entries"], 516);
    let result = run(json!({
        "op":"restore","root":f.root,"archive":request["archive"],
        "truncate":true,"maxBytes":1024,"checksum":saved["checksum"]
    }));
    assert_eq!(result["ok"], true, "{result}");
    assert_eq!(result["data"]["entries"], 516);
    assert_eq!(result["data"]["bytes"], 519);
    assert_eq!(fs::read_dir(f.root.join("cache")).unwrap().count(), 0);
    assert!(!f.root.join("world/201.log").exists());
}

#[test]
fn cleanup_of_read_only_displaced_directories_never_changes_external_permissions() {
    use std::os::unix::fs::PermissionsExt;
    let f = Fixture::new();
    let nested = f.root.join("world/readonly");
    fs::create_dir(&nested).unwrap();
    fs::write(nested.join("old"), b"old world").unwrap();
    let external = f.tmp.path().join("outside");
    fs::create_dir(&external).unwrap();
    fs::set_permissions(&external, fs::Permissions::from_mode(0o755)).unwrap();
    symlink(&external, nested.join("external")).unwrap();
    for dir in [&nested, &f.root.join("world"), &f.root] {
        fs::set_permissions(dir, fs::Permissions::from_mode(0o555)).unwrap();
    }
    let result = run(f.request(&archive(), true));
    assert_eq!(result["ok"], true, "{result}");
    assert!(result["data"]["warning"].is_null(), "{result}");
    assert_eq!(fs::metadata(&external).unwrap().mode() & 0o777, 0o755);
    assert_eq!(fs::metadata(&f.root).unwrap().mode() & 0o777, 0o555);
    fs::set_permissions(&f.root, fs::Permissions::from_mode(0o700)).unwrap();
    f.no_staging();
}

#[test]
fn caller_disconnect_before_commit_cleans_up_even_unreadable_staged_directories() {
    let f = Fixture::new();
    fs::remove_dir_all(f.root.join("world")).unwrap();
    fs::remove_file(f.root.join("extra")).unwrap();
    let mut builder = Builder::new(Vec::new());
    for name in ["dir", "dir/nested"] {
        let mut header = Header::new_gnu();
        header.set_entry_type(EntryType::Directory);
        header.set_mode(0);
        header.set_size(0);
        builder
            .append_data(&mut header, name, std::io::empty())
            .unwrap();
    }
    append(&mut builder, "dir/nested/file", EntryType::Regular, b"data");
    let restore = f.request(&compress(&builder.into_inner().unwrap()), true);
    for request in [restore, f.backup(&[])] {
        let mut child = Command::new(env!("CARGO_BIN_EXE_platter-storage"))
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        drop(child.stdout.take());
        serde_json::to_writer(child.stdin.take().unwrap(), &request).unwrap();
        assert!(!child.wait().unwrap().success());
        assert_eq!(fs::read_dir(&f.root).unwrap().count(), 0);
        assert!(!f.archive.with_extension("gz.part").exists());
        f.no_staging();
    }
}

#[cfg(target_os = "linux")]
#[test]
fn raw_non_utf8_names_survive_round_trip_including_gnu_longname() {
    use std::ffi::OsStr;
    use std::os::unix::ffi::OsStrExt;
    let f = Fixture::new();
    let names = [vec![0xff; 150], vec![0x99; 8], vec![0x98; 8]];
    for (n, bytes) in names.iter().enumerate() {
        fs::write(f.root.join(OsStr::from_bytes(bytes)), [n as u8]).unwrap();
    }
    let request = f.backup(&[]);
    let saved = f.create_and_check(&request);
    let result = run(json!({
        "op":"restore","root":f.root,"archive":request["archive"],
        "truncate":true,"maxBytes":1024,"checksum":saved["checksum"]
    }));
    assert_eq!(result["ok"], true, "{result}");
    for (n, bytes) in names.iter().enumerate() {
        assert_eq!(
            fs::read(f.root.join(OsStr::from_bytes(bytes))).unwrap(),
            [n as u8]
        );
    }
}

#[test]
fn startup_reports_only_retained_directories_and_never_reads_or_removes_their_contents() {
    let f = Fixture::new();
    let root = f.tmp.path();
    let recovery = json!({"op":"recovery", "root":root});
    let empty = json!({"ok":true,"data":{"bytes":0,"entries":0}});
    assert_eq!(
        run(json!({"op":"recovery","root":root.join("not-created")})),
        empty
    );
    assert_eq!(run(recovery.clone()), empty);
    let alias = root.join(".platter-restore-link");
    symlink(&f.root, &alias).unwrap();
    fs::write(root.join(".platter-restore-file"), "file").unwrap();
    assert_eq!(run(recovery.clone()), empty);
    assert_eq!(run(json!({"op":"recovery","root":alias}))["ok"], false);

    let old = root.join(".platter-restore-abcd1234");
    let partial = root.join(".platter-restore-efgh5678");
    fs::create_dir_all(old.join("world")).unwrap();
    fs::create_dir_all(partial.join(".platter-restore-nested")).unwrap();
    fs::write(old.join("world/level.dat"), "previous world").unwrap();
    fs::write(partial.join("unfinished"), "partial").unwrap();
    let previous = root.join(".platter-jar-wxyz9876/mods");
    fs::create_dir_all(&previous).unwrap();
    fs::write(previous.join("old.jar"), "old").unwrap();
    fs::create_dir(root.join(".platter-write-jklm3456")).unwrap();
    symlink(&f.root, root.join(".platter-jar-link")).unwrap();
    fs::create_dir(root.join(".platter-unrelated")).unwrap();
    for _ in 0..2 {
        let answer = run(recovery.clone());
        assert_eq!(answer["ok"], true);
        assert_eq!(answer["data"]["entries"], 4);
        let message = answer["data"]["warning"].as_str().unwrap();
        assert!(message.contains(".platter-restore-*") && message.len() < 512);
        assert!(message.contains(".platter-jar-*") && message.contains(".platter-write-*"));
        assert!(!message.contains("abcd1234") && !message.contains("wxyz9876"));
        assert_eq!(fs::read(previous.join("old.jar")).unwrap(), b"old");
        assert_eq!(
            fs::read(old.join("world/level.dat")).unwrap(),
            b"previous world"
        );
        assert_eq!(fs::read(partial.join("unfinished")).unwrap(), b"partial");
    }
}

fn listing(tmp: &TempDir) -> Value {
    json!({
        "op":"list", "root":tmp.path(), "directory":"", "search":"",
        "sort":"name", "direction":"asc", "offset":0, "limit":100,
        "maxEditBytes":5 * 1024 * 1024, "binaryExtensions":[".jar", ".dat"]
    })
}

fn names(request: &Value) -> Vec<String> {
    let response = run(request.clone());
    assert_eq!(response["ok"], true, "{response}");
    response["data"]["entries"]
        .as_array()
        .unwrap()
        .iter()
        .map(|e| e["name"].as_str().unwrap().into())
        .collect()
}

#[test]
fn list_filters_before_paging_and_keeps_directories_first_in_both_directions() {
    let tmp = tempfile::tempdir().unwrap();
    let mut request = listing(&tmp);
    for folder in ["World10", "WORLD2"] {
        fs::create_dir(tmp.path().join(folder)).unwrap();
    }
    for (name, size, seconds) in [
        ("world10.txt", 3, 30),
        ("world2.txt", 3, 5),
        ("World02.txt", 1, 20),
        ("x🌍", 4, 1),
    ] {
        let mut file = fs::File::create(tmp.path().join(name)).unwrap();
        file.write_all(&vec![b'x'; size]).unwrap();
        file.set_modified(std::time::UNIX_EPOCH + std::time::Duration::from_secs(seconds))
            .unwrap();
    }
    let order = [
        "WORLD2",
        "World10",
        "World02.txt",
        "world2.txt",
        "world10.txt",
        "x🌍",
    ];
    assert_eq!(names(&request), order);
    request["direction"] = json!("desc");
    assert_eq!(
        names(&request),
        [
            "World10",
            "WORLD2",
            "x🌍",
            "world10.txt",
            "world2.txt",
            "World02.txt"
        ]
    );
    request["sort"] = json!("size");
    assert_eq!(
        &names(&request)[2..],
        ["x🌍", "world2.txt", "world10.txt", "World02.txt"]
    );
    request["sort"] = json!("modified");
    assert_eq!(
        &names(&request)[2..],
        ["world10.txt", "World02.txt", "world2.txt", "x🌍"]
    );
    request["sort"] = json!("name");
    request["search"] = json!("WoRlD");
    request["offset"] = json!(1);
    request["limit"] = json!(2);
    assert_eq!(names(&request), ["WORLD2", "world10.txt"]);
    assert_eq!(run(request.clone())["data"]["total"], 5);
    request["offset"] = json!(1_000_000);
    assert_eq!(
        run(request)["data"],
        json!({"entries":[], "total":5, "unavailable":0})
    );
}

#[test]
fn list_returns_lstat_metadata_and_editor_sniff_compatible_with_the_api() {
    use std::os::unix::fs::PermissionsExt;
    use std::time::{Duration, UNIX_EPOCH};
    let tmp = tempfile::tempdir().unwrap();
    let mut request = listing(&tmp);
    let folder = tmp.path().join("配置");
    fs::create_dir(&folder).unwrap();
    request["directory"] = json!("配置");
    let file = folder.join("🌍.txt");
    fs::write(&file, b"text").unwrap();
    fs::set_permissions(&file, fs::Permissions::from_mode(0o751)).unwrap();
    let ms = 1_700_000_000_123u64;
    fs::File::open(&file)
        .unwrap()
        .set_modified(UNIX_EPOCH + Duration::from_millis(ms))
        .unwrap();
    assert_eq!(
        run(request.clone())["data"],
        json!({
            "total":1, "unavailable":0,
            "entries":[{"name":"🌍.txt","type":"file","sizeBytes":4,"mode":"0751","modifiedMs":ms,"editable":true}]
        })
    );
    let mut prefix = vec![b'a'; 512];
    prefix.push(0);
    fs::write(folder.join("prefix"), prefix).unwrap();
    fs::write(folder.join("empty"), []).unwrap();
    fs::write(folder.join("null"), b"a\0b").unwrap();
    fs::write(folder.join("threshold"), b"\x01\x02\x03abcdefg").unwrap();
    fs::write(folder.join("control"), b"\x01\x02\x03\x04abcdef").unwrap();
    fs::write(folder.join("a.JAR"), b"text").unwrap();
    fs::write(folder.join("large"), [b'a'; 514]).unwrap();
    request["maxEditBytes"] = json!(513);
    let response = run(request);
    let rows = response["data"]["entries"].as_array().unwrap();
    assert_eq!(rows.len(), 8);
    for row in rows {
        let name = row["name"].as_str().unwrap();
        assert_eq!(
            row["editable"],
            matches!(name, "threshold" | "prefix" | "empty" | "🌍.txt"),
            "{name}"
        );
    }
}

#[test]
fn list_skips_unusable_names_special_files_and_hard_links_without_opening_targets() {
    use rustix::fs::{CWD, Mode, mkfifoat};
    let tmp = tempfile::tempdir().unwrap();
    let folder = tmp.path().join("world");
    fs::create_dir(&folder).unwrap();
    fs::write(tmp.path().join("other"), b"sensitive").unwrap();
    fs::hard_link(tmp.path().join("other"), folder.join("linked")).unwrap();
    fs::write(folder.join("ambiguous\\file"), []).unwrap();
    mkfifoat(CWD, folder.join("pipe"), Mode::RWXU).unwrap();
    symlink("../other", folder.join("shortcut")).unwrap();
    let _socket = std::os::unix::net::UnixListener::bind(folder.join("socket")).unwrap();
    #[cfg(target_os = "linux")]
    {
        use std::os::unix::ffi::OsStrExt;
        fs::write(folder.join(std::ffi::OsStr::from_bytes(b"bad\xff")), []).unwrap();
    }
    let mut request = listing(&tmp);
    request["directory"] = json!("world");
    let response = run(request);
    let page = &response["data"];
    assert_eq!(page["total"], 1, "{response}");
    assert_eq!(
        page["unavailable"],
        if cfg!(target_os = "linux") { 5 } else { 4 }
    );
    let link = &page["entries"][0];
    assert_eq!(link["type"], "symlink");
    assert_eq!(link["editable"], false);
    assert_eq!(link["sizeBytes"], "../other".len());
}

#[test]
fn list_rejects_unsafe_folders_invalid_controls_and_noncanonical_requests() {
    let tmp = tempfile::tempdir().unwrap();
    fs::create_dir(tmp.path().join("actual")).unwrap();
    fs::write(tmp.path().join("ordinary"), []).unwrap();
    symlink("actual", tmp.path().join("shortcut")).unwrap();
    for (field, value) in [
        ("root", json!("relative")),
        ("root", json!(tmp.path().join("shortcut"))),
        ("directory", json!("missing/../other")),
        ("directory", json!("a/".repeat(128) + "b")),
        ("directory", json!(".")),
        ("directory", json!("../other")),
        ("directory", json!("/actual")),
        ("directory", json!("actual/")),
        ("directory", json!("actual//x")),
        ("directory", json!("actual\\x")),
        ("directory", json!("ordinary")),
        ("directory", json!("shortcut")),
        ("directory", json!("shortcut/x")),
        ("limit", json!(0)),
        ("limit", json!(201)),
        ("limit", json!(4097)),
        ("offset", json!(-1)),
        ("offset", json!(1_000_001)),
        ("maxEditBytes", json!(8_388_609)),
        ("search", json!("🌍".repeat(65))),
        ("sort", json!("other")),
        ("direction", json!("ascending")),
        ("binaryExtensions", json!(["S"])),
        ("binaryExtensions", json!([".JAR"])),
        ("binaryExtensions", json!(vec![".bin"; 129])),
        ("extra", json!(true)),
    ] {
        let mut request = listing(&tmp);
        request[field] = value;
        assert_eq!(run(request.clone())["code"], "bad_request", "{request}");
    }
    let mut request = listing(&tmp);
    request["directory"] = json!("missing");
    assert_eq!(run(request)["code"], "not_found");
    let mut legacy = listing(&tmp);
    legacy["limit"] = json!(4096);
    legacy["offset"] = json!(1);
    assert_eq!(run(legacy)["code"], "bad_request");
}

#[test]
fn list_retains_the_page_across_batches_and_reports_the_full_legacy_count() {
    let tmp = tempfile::tempdir().unwrap();
    let mut request = listing(&tmp);
    for index in (0..4200).rev() {
        fs::File::create(tmp.path().join(format!("world{index}.dat"))).unwrap();
    }
    // More than 4096 + limit entries exercises intermediate partitioning.
    request["limit"] = json!(100);
    let page = names(&request);
    for (index, name) in page.iter().enumerate() {
        assert_eq!(*name, format!("world{index}.dat"));
    }
    assert_eq!(page.len(), 100);
    request["offset"] = json!(4198);
    assert_eq!(names(&request), ["world4198.dat", "world4199.dat"]);
    request["offset"] = json!(0);
    request["limit"] = json!(4096);
    let response = run(request);
    let page = &response["data"];
    assert_eq!(page["total"], 4200);
    assert_eq!(page["entries"].as_array().unwrap().len(), 4096);
    assert_eq!(page["entries"][4095]["name"], "world4095.dat");
}

impl Fixture {
    fn pack(&self, paths: &[&str], destination: &str, max_bytes: u64) -> Value {
        run(json!({"op":"compress", "root":self.root, "paths":paths,
            "destination":destination, "maxBytes":max_bytes}))
    }

    fn unpack(&self, archive: &str, destination: &str, max_bytes: u64) -> Value {
        run(json!({"op":"extract", "root":self.root, "archive":archive,
            "destination":destination, "maxBytes":max_bytes}))
    }
}

#[test]
fn browser_round_trips_nested_selections_and_whole_root_without_including_the_output() {
    use std::os::unix::fs::PermissionsExt;
    for paths in [
        &[""][..],
        &["world", "extra"],
        &["world/level.dat", "extra"],
    ] {
        let f = Fixture::new();
        let root_ino = f.root.metadata().unwrap().ino();
        let source = f.root.join("world/level.dat");
        fs::set_permissions(&source, fs::Permissions::from_mode(0o751)).unwrap();
        let name = "world/manual.tar.gz";
        let saved = f.pack(paths, name, 7);
        assert_eq!(saved["ok"], true, "{saved}");
        let bytes = fs::read(f.root.join(name)).unwrap();
        assert_eq!(saved["data"]["bytes"], bytes.len());
        assert_eq!(
            saved["data"]["checksum"],
            format!("{:x}", Sha256::digest(&bytes))
        );
        let extracted = f.unpack(name, "restored", 7);
        assert_eq!(extracted["ok"], true, "{extracted}");
        let file = f.root.join("restored/world/level.dat");
        assert_eq!(fs::read(&file).unwrap(), b"old");
        assert_eq!(file.metadata().unwrap().mode() & 0o777, 0o751);
        assert_eq!(
            file.metadata().unwrap().mtime(),
            source.metadata().unwrap().mtime()
        );
        assert_eq!(fs::read(f.root.join("restored/extra")).unwrap(), b"keep");
        assert!(!f.root.join("restored").join(name).exists());
        assert_eq!(f.root.metadata().unwrap().ino(), root_ino);
        f.no_staging();
    }
}

#[test]
fn browser_plain_tar_and_gzip_merge_only_missing_subtrees_and_preserve_shared_modes() {
    use std::os::unix::fs::PermissionsExt;
    let mut tar = tree();
    append(&mut tar, "world/new", EntryType::Regular, b"new");
    append(&mut tar, "logs/info", EntryType::Regular, b"data");
    let raw = tar.into_inner().unwrap();
    for bytes in [&raw, &compress(&raw)] {
        let f = Fixture::new();
        let shared = f.root.join("world");
        fs::set_permissions(&shared, fs::Permissions::from_mode(0o750)).unwrap();
        fs::remove_file(shared.join("level.dat")).unwrap();
        let old = shared.metadata().unwrap();
        fs::write(f.root.join("manual"), bytes).unwrap();
        let result = f.unpack("manual", "", 32);
        assert_eq!(result["ok"], true, "{result}");
        assert_eq!(fs::read(shared.join("level.dat")).unwrap(), b"restored");
        assert_eq!(fs::read(shared.join("new")).unwrap(), b"new");
        assert_eq!(fs::read(f.root.join("logs/info")).unwrap(), b"data");
        assert_eq!(fs::read(f.root.join("extra")).unwrap(), b"keep");
        assert_eq!(shared.metadata().unwrap().ino(), old.ino());
        assert_eq!(shared.metadata().unwrap().mode(), old.mode());
        f.no_staging();
    }
}

#[test]
fn browser_preflights_late_collisions_and_never_clobbers_an_archive_or_its_parent() {
    for collision in [
        "world/level.dat",
        "extra/file",
        "world",
        "manual",
        "link/surprise",
    ] {
        let f = Fixture::new();
        symlink(f.tmp.path(), f.root.join("link")).unwrap();
        let mut tar = Builder::new(Vec::new());
        append(&mut tar, "new/good", EntryType::Regular, b"ok");
        append(&mut tar, collision, EntryType::Regular, b"bad");
        let raw = tar.into_inner().unwrap();
        fs::write(f.root.join("manual"), &raw).unwrap();
        let error = f.unpack("manual", "", 100);
        assert_eq!(error["code"], "conflict", "{error}");
        assert!(error["message"].as_str().unwrap().contains("empty folder"));
        assert!(!f.root.join("new").exists());
        assert!(!f.tmp.path().join("surprise").exists());
        assert_eq!(fs::read(f.root.join("manual")).unwrap(), raw);
        assert_eq!(fs::read(f.root.join("world/level.dat")).unwrap(), b"old");
        assert_eq!(fs::read(f.root.join("extra")).unwrap(), b"keep");
        f.no_staging();
    }
}

#[test]
fn browser_refuses_unsafe_sources_destination_parents_and_duplicate_selections() {
    use rustix::fs::{CWD, Mode, mkfifoat};
    let f = Fixture::new();
    symlink("world", f.root.join("shortcut")).unwrap();
    symlink("../", f.root.join("outside")).unwrap();
    fs::hard_link(f.root.join("extra"), f.root.join("alias")).unwrap();
    mkfifoat(CWD, f.root.join("pipe"), Mode::RWXU).unwrap();
    for source in [
        "shortcut",
        "shortcut/level.dat",
        "pipe",
        "extra",
        "../file",
        "outside/file",
        "",
    ] {
        assert_eq!(
            f.pack(&[source], "result", 200)["code"],
            "bad_request",
            "{source}"
        );
        if !source.is_empty() {
            assert_eq!(
                f.unpack(source, "out", 200)["code"],
                "bad_request",
                "{source}"
            );
        }
    }
    for paths in [
        &["world", "world/level.dat"][..],
        &["world", "world"],
        &["", "world"],
        &[],
    ] {
        assert_eq!(f.pack(paths, "result", 200)["code"], "bad_request");
    }
    for path in ["shortcut/archive", "outside/archive", "../archive", ""] {
        assert_eq!(f.pack(&["world"], path, 200)["code"], "bad_request");
    }
    assert_eq!(f.pack(&["world"], "extra", 200)["code"], "conflict");
    assert_eq!(f.pack(&["world"], "missing/out", 200)["code"], "not_found");
    assert_eq!(
        f.pack(&["world"], "result", 2)["code"],
        "insufficient_resources"
    );
    assert!(!f.root.join("result").exists());
    assert!(!f.tmp.path().join("archive").exists());
    assert!(!f.root.join("out").exists());
    f.no_staging();
}

#[test]
fn browser_does_not_create_the_destination_when_any_preflight_check_fails() {
    let f = Fixture::new();
    let valid = archive();
    let mut bad_crc = valid.clone();
    *bad_crc.last_mut().unwrap() ^= 1;
    let mut trailing = valid.clone();
    trailing.push(1);
    let raw = tree().into_inner().unwrap();
    for data in [bad_crc, trailing, raw[..raw.len() - 512].to_vec()] {
        fs::write(f.root.join("pack"), data).unwrap();
        assert_eq!(f.unpack("pack", "out", 10)["code"], "bad_request");
        assert!(!f.root.join("out").exists());
    }
    for kind in [
        EntryType::Symlink,
        EntryType::Link,
        EntryType::Fifo,
        EntryType::Char,
    ] {
        let mut archive = tree();
        append(&mut archive, "world/unsafe", kind, b"");
        fs::write(f.root.join("pack"), archive.into_inner().unwrap()).unwrap();
        assert_eq!(f.unpack("pack", "out", 10)["code"], "bad_request");
        assert!(!f.root.join("out").exists());
    }
    fs::write(f.root.join("pack"), valid).unwrap();
    assert_eq!(f.unpack("pack", "out", 7)["code"], "insufficient_resources");
    assert_eq!(f.unpack("pack", "missing/out", 10)["code"], "not_found");
    assert!(!f.root.join("out").exists());
    f.no_staging();
}

#[test]
fn browser_restores_read_only_subtree_permissions_as_an_unprivileged_owner() {
    use std::os::unix::fs::PermissionsExt;
    let f = Fixture::new();
    let dir = f.root.join("world");
    let out = f.root.join("existing");
    fs::create_dir(&out).unwrap();
    fs::set_permissions(&dir, fs::Permissions::from_mode(0o555)).unwrap();
    let saved = f.pack(&["world"], "pack", 8);
    fs::set_permissions(&dir, fs::Permissions::from_mode(0o755)).unwrap();
    assert_eq!(saved["ok"], true, "{saved}");
    let result = f.unpack("pack", "existing", 8);
    assert_eq!(result["ok"], true, "{result}");
    let restored = out.join("world");
    let mode = restored.metadata().unwrap().mode();
    fs::set_permissions(&restored, fs::Permissions::from_mode(0o755)).unwrap();
    assert_eq!(mode & 0o777, 0o555);
    assert_eq!(fs::read(restored.join("level.dat")).unwrap(), b"old");
    f.no_staging();
}

#[test]
fn mkdir_rename_and_copy_report_metadata_and_never_replace_an_existing_name() {
    let f = Fixture::new();
    let root = &f.root;
    let mkdir = |path: &str| run(json!({"op":"mkdir","root":root,"path":path}));
    assert_eq!(mkdir("missing/sub")["code"], "not_found");
    let directory = mkdir("plugins");
    assert_eq!(directory["data"]["type"], "directory");
    assert_eq!(directory["data"]["text"], false);
    assert_eq!(mkdir("plugins")["code"], "already_exists");
    let rename = |from: &str, to: &str| run(json!({"op":"rename","root":root,"from":from,"to":to}));
    let copy = |from: &str, to: &str| {
        run(json!({"op":"copy","root":root,"from":from,"to":to,"maxBytes":4}))
    };
    symlink("missing", root.join("broken")).unwrap();
    for name in ["plugins", "world/level.dat", "extra", "broken"] {
        assert_eq!(rename("extra", name)["code"], "already_exists");
        assert_eq!(copy("extra", name)["code"], "already_exists");
        assert_eq!(fs::read(root.join("extra")).unwrap(), b"keep");
    }
    assert_eq!(rename("world", "world/inner")["code"], "bad_request");
    assert_eq!(copy("world", "world/inner")["code"], "bad_request");
    assert_eq!(rename("missing", "new")["code"], "not_found");
    assert_eq!(copy("extra", "missing/new")["code"], "not_found");
    assert!(
        fs::symlink_metadata(root.join("broken"))
            .unwrap()
            .is_symlink()
    );
    let result = copy("extra", "plugins/config.ini");
    assert_eq!(result["data"]["type"], "file", "{result}");
    assert_eq!(result["data"]["sizeBytes"], 4);
    assert_eq!(result["data"]["text"], true);
    assert!(result["data"]["modifiedMs"].is_i64());
    let moved = rename("plugins/config.ini", "world/🌍");
    assert_eq!(moved["data"], result["data"]);
    assert_eq!(fs::read(root.join("world/🌍")).unwrap(), b"keep");
    assert!(!root.join("plugins/config.ini").exists());
    f.no_staging();
}

#[test]
fn copy_nested_readonly_tree_preserves_modes_and_times_under_the_combined_cap() {
    use std::os::unix::fs::PermissionsExt;
    let f = Fixture::new();
    let root = &f.root;
    fs::create_dir_all(root.join("world/nested/empty")).unwrap();
    fs::create_dir(root.join("parent")).unwrap();
    let file = root.join("world/nested/bin");
    fs::write(&file, b"h\0i").unwrap();
    fs::set_permissions(&file, fs::Permissions::from_mode(0o6751)).unwrap();
    fs::set_permissions(root.join("world"), fs::Permissions::from_mode(0o555)).unwrap();
    let copy = |limit: u64| {
        run(json!({"op":"copy","root":root,"from":"world","to":"parent/new","maxBytes":limit}))
    };
    for (limit, code) in [
        (0, "bad_request"),
        (5, "insufficient_resources"),
        (u64::MAX, "bad_request"),
    ] {
        assert_eq!(copy(limit)["code"], code);
        assert!(!root.join("parent/new").exists());
        f.no_staging();
    }
    let result = copy(6);
    assert_eq!(result["data"]["type"], "directory", "{result}");
    assert_eq!(result["data"]["mode"], "0555");
    assert_eq!(
        root.join("parent/new").metadata().unwrap().mode() & 0o777,
        0o555
    );
    let cloned = root.join("parent/new/nested/bin");
    assert_eq!(fs::read(&cloned).unwrap(), b"h\0i");
    assert!(root.join("parent/new/nested/empty").is_dir());
    assert_eq!(cloned.metadata().unwrap().mode() & 0o7777, 0o751);
    assert_eq!(
        cloned.metadata().unwrap().modified().unwrap(),
        file.metadata().unwrap().modified().unwrap()
    );
    for path in ["world", "parent/new"] {
        fs::set_permissions(root.join(path), fs::Permissions::from_mode(0o755)).unwrap();
    }
    f.no_staging();
}

#[test]
fn copy_rejects_unsupported_children_and_link_parents_cannot_redirect_mutations() {
    use rustix::fs::{CWD, Mode, mkfifoat};
    let f = Fixture::new();
    let root = &f.root;
    let other = f.tmp.path().join("other");
    fs::create_dir(&other).unwrap();
    fs::write(other.join("file"), "keep outside").unwrap();
    symlink(&other, root.join("link")).unwrap();
    symlink(root.join("world"), root.join("alias")).unwrap();
    for parent in ["link", "alias"] {
        let target = format!("{parent}/new");
        for request in [
            json!({"op":"mkdir","root":root,"path":target}),
            json!({"op":"rename","root":root,"from":"extra","to":target}),
            json!({"op":"copy","root":root,"from":"extra","to":target,"maxBytes":1024}),
            json!({"op":"copy","root":root,"from":parent,"to":"new","maxBytes":1024}),
        ] {
            assert_eq!(f.expect_failure(request)["code"], "bad_request");
        }
    }
    for kind in ["fifo", "hard", "symlink"] {
        let file = root.join("world/unsupported");
        match kind {
            "fifo" => mkfifoat(CWD, &file, Mode::RWXU).unwrap(),
            "hard" => fs::hard_link(other.join("file"), &file).unwrap(),
            _ => symlink(&other, &file).unwrap(),
        }
        for source in ["world", "world/unsupported"] {
            let request = json!({"op":"copy","root":root,"from":source,"to":"new","maxBytes":1024});
            assert_eq!(f.expect_failure(request)["code"], "bad_request");
            assert!(!root.join("new").exists());
        }
        fs::remove_file(file).unwrap();
    }
    assert!(!root.join("world/new").exists());
    assert!(!other.join("new").exists());
    assert_eq!(fs::read(other.join("file")).unwrap(), b"keep outside");
}

#[test]
fn delete_validates_the_whole_batch_before_removing_anything_and_unlinks_only_links() {
    let f = Fixture::new();
    let root = &f.root;
    let other = f.tmp.path().join("outside");
    fs::create_dir(&other).unwrap();
    fs::write(other.join("important"), "safe").unwrap();
    symlink(&other, root.join("link")).unwrap();
    symlink(&other, root.join("world/link")).unwrap();
    for unsafe_name in [
        "",
        "..",
        "other/../file",
        "/absolute",
        "link/important",
        "./relative",
    ] {
        let request = json!({"op":"delete","root":root,"paths":["extra","world",unsafe_name]});
        assert_eq!(f.expect_failure(request)["code"], "bad_request");
    }
    let renamed = run(json!({"op":"rename","root":root,"from":"link","to":"moved"}));
    assert_eq!(renamed["data"]["type"], "symlink");
    assert_eq!(renamed["data"]["text"], false);
    assert_eq!(fs::read_link(root.join("moved")).unwrap(), other);
    let request = json!({"op":"delete","root":root,"paths":["missing/file","world","moved","world/level.dat","extra","extra"]});
    let result = run(request.clone());
    assert_eq!(
        result,
        json!({"ok":true,"data":{"deleted":["world","moved","extra"]}})
    );
    assert_eq!(run(request)["data"]["deleted"], json!([]));
    assert_eq!(fs::read_dir(root).unwrap().count(), 0);
    assert_eq!(fs::read(other.join("important")).unwrap(), b"safe");
}

#[test]
fn delete_honours_the_maximum_batch_and_escaped_control_budget() {
    let f = Fixture::new();
    let many = vec!["x".repeat(210); 500];
    let remove = |paths: Vec<String>| run(json!({"op":"delete","root":f.root,"paths":paths}));
    let mut overflow = many.clone();
    overflow.push("world".to_owned());
    assert_eq!(remove(overflow)["code"], "bad_request");
    assert_eq!(remove(vec![])["code"], "bad_request");
    let result = remove(many);
    assert_eq!(result["data"]["deleted"], json!([]), "{result}");
    assert!(f.root.join("world/level.dat").is_file());
}

#[test]
fn roster_projects_only_requested_fields_and_distinguishes_missing_from_empty() {
    let f = Fixture::new();
    let root = &f.root;
    let roster = |scope: &str| run(json!({"op":"roster","root":root,"scope":scope}));
    assert_eq!(
        roster("whitelist")["data"],
        json!({"whitelist":{"status":"missing"}})
    );
    fs::write(
        root.join("ops.json"),
        r#"[{"level":4,"name":"Alex","uuid":"discard","reason":"not needed"}]"#,
    )
    .unwrap();
    fs::write(root.join("whitelist.json"), "[]").unwrap();
    fs::write(
        root.join("banned-players.json"),
        r#"[{"name":"Sue","reason":"reason","source":"Mod","created":"unused"}]"#,
    )
    .unwrap();
    fs::write(
        root.join("banned-ips.json"),
        r#"[{"ip":"203.0.113.7","source":"Server","name":"ignored"}]"#,
    )
    .unwrap();
    assert_eq!(
        roster("players")["data"],
        json!({
            "ops":{"status":"ready","entries":[{"name":"Alex","level":4}]},
            "whitelist":{"status":"ready","entries":[]},
            "bans":{"status":"ready","entries":[{"name":"Sue","reason":"reason"}]}
        })
    );
    assert_eq!(
        roster("bans")["data"],
        json!({
            "bans":{"status":"ready","entries":[{"name":"Sue","source":"Mod","reason":"reason"}]},
            "ips":{"status":"ready","entries":[{"name":"203.0.113.7","source":"Server"}]}
        })
    );
    assert_eq!(roster("../custom")["code"], "bad_request");
    assert_eq!(
        run(json!({"op":"roster","root":root,"scope":"bans","path":"another"}))["code"],
        "bad_request"
    );
}

#[test]
fn roster_fails_closed_on_malformed_linked_oversized_and_special_sources() {
    use rustix::fs::{CWD, Mode, mkfifoat};
    let f = Fixture::new();
    let root = &f.root;
    let file = root.join("whitelist.json");
    let status =
        || run(json!({"op":"roster","root":root,"scope":"whitelist"}))["data"]["whitelist"].clone();
    let unavailable = json!({"status":"unavailable"});
    for raw in [
        "",
        "[",
        r#"[{"name":"A"},{}]"#,
        "[] []",
        r#"[["A",null,null,null,null]]"#,
        r#"[{"name":"A","name":"B"}]"#,
    ] {
        fs::write(&file, raw).unwrap();
        assert_eq!(status(), unavailable, "{raw}");
    }
    let exact = r#"[{"name":"A"}]"#;
    fs::write(
        &file,
        format!("{exact}{}", " ".repeat(2 * 1024 * 1024 - exact.len())),
    )
    .unwrap();
    assert_eq!(status()["status"], "ready");
    fs::OpenOptions::new()
        .append(true)
        .open(&file)
        .unwrap()
        .write_all(b" ")
        .unwrap();
    assert_eq!(status(), unavailable);
    fs::write(
        &file,
        serde_json::to_vec(&vec![json!({"name":"A"}); 10001]).unwrap(),
    )
    .unwrap();
    assert_eq!(status(), unavailable);
    fs::remove_file(&file).unwrap();
    let outside = f.tmp.path().join("private");
    fs::write(&outside, exact).unwrap();
    fs::hard_link(&outside, &file).unwrap();
    assert_eq!(status(), unavailable);
    fs::remove_file(&file).unwrap();
    symlink(outside, &file).unwrap();
    assert_eq!(status(), unavailable);
    fs::remove_file(&file).unwrap();
    mkfifoat(CWD, &file, Mode::RWXU).unwrap();
    assert_eq!(status(), unavailable);
}

mod zip {
    use super::*;
    use flate2::write::DeflateEncoder;
    use rawzip::{CompressionMethod, ZipArchiveWriter, time::UtcDateTime};

    fn build(members: &[(&str, &[u8])], compress: bool) -> Vec<u8> {
        let mut bytes = Vec::new();
        let mut zip = ZipArchiveWriter::new(&mut bytes);
        for &(name, data) in members {
            if name.ends_with('/') {
                zip.new_dir(name).unix_permissions(0o755).create().unwrap();
                continue;
            }
            let method = if compress {
                CompressionMethod::DEFLATE
            } else {
                CompressionMethod::STORE
            };
            let (mut file, config) = zip
                .new_file(name)
                .compression_method(method)
                .unix_permissions(0o6751)
                .last_modified(UtcDateTime::from_unix(1_700_000_000))
                .start()
                .unwrap();
            let descriptor = if compress {
                let mut writer = config.wrap(DeflateEncoder::new(&mut file, Compression::fast()));
                writer.write_all(data).unwrap();
                let (encoder, descriptor) = writer.finish().unwrap();
                encoder.finish().unwrap();
                descriptor
            } else {
                let mut writer = config.wrap(&mut file);
                writer.write_all(data).unwrap();
                writer.finish().unwrap().1
            };
            file.finish(descriptor).unwrap();
        }
        zip.finish().unwrap();
        bytes
    }

    fn position(bytes: &[u8], pattern: &[u8]) -> usize {
        bytes
            .windows(pattern.len())
            .position(|s| s == pattern)
            .unwrap()
    }

    fn refuses(bytes: &[u8]) {
        let f = Fixture::new();
        fs::write(f.root.join("map.zip"), bytes).unwrap();
        let result = f.unpack("map.zip", "destination", 1 << 20);
        assert_eq!(result["ok"], false, "{result}");
        assert!(
            matches!(
                result["code"].as_str(),
                Some("conflict" | "bad_request" | "insufficient_resources")
            ),
            "{result}"
        );
        assert!(!f.root.join("destination").exists());
        assert_eq!(fs::read(f.root.join("world/level.dat")).unwrap(), b"old");
        assert_eq!(fs::read(f.root.join("map.zip")).unwrap(), bytes);
        f.no_staging();
    }

    #[test]
    fn bedrock_exports_use_zip_checks_and_preserve_existing_data() {
        let pack = build(&[("manifest.json", b"{}")], false);
        for (name, member, data) in [
            ("world.mcworld", "level.dat", &b"new"[..]),
            ("tree.McPack", "manifest.json", &b"{}"[..]),
            ("tree.mcaddon", "tree.mcpack", pack.as_slice()),
            ("world.MCTEMPLATE", "level.dat", &b"data"[..]),
        ] {
            let f = Fixture::new();
            let zip = build(&[(member, data)], true);
            fs::write(f.root.join(name), &zip).unwrap();
            fs::write(f.root.join("permissions.json"), b"original").unwrap();
            assert_eq!(
                f.unpack(name, "stage", data.len() as u64 - 1)["code"],
                "insufficient_resources"
            );
            assert!(!f.root.join("stage").exists());
            let result = f.unpack(name, "stage", data.len() as u64);
            assert_eq!(result["ok"], true, "{result}");
            assert_eq!(fs::read(f.root.join("stage").join(member)).unwrap(), data);
            assert_eq!(f.unpack(name, "stage", 1 << 20)["code"], "conflict");
            assert_eq!(fs::read(f.root.join(name)).unwrap(), zip);
            assert_eq!(
                fs::read(f.root.join("permissions.json")).unwrap(),
                b"original"
            );
            assert_eq!(fs::read(f.root.join("world/level.dat")).unwrap(), b"old");
            if name.ends_with("mcaddon") {
                assert!(!f.root.join("stage/manifest.json").exists());
            }
            fs::write(f.root.join(name), &zip[..zip.len() - 1]).unwrap();
            assert_eq!(f.unpack(name, "partial", 1 << 20)["ok"], false);
            assert!(!f.root.join("partial").exists());
            f.no_staging();
        }
    }

    #[test]
    fn stored_and_deflated_directories_empty_files_unicode_and_executable_modes() {
        for compress in [false, true] {
            let f = Fixture::new();
            let ino = f.root.metadata().unwrap().ino();
            let data = vec![42u8; 1024 * 1024];
            let zip = build(
                &[
                    ("new/", b""),
                    ("new/雪 region/file", &data),
                    ("new/empty", b""),
                    ("world/add", b"123"),
                ],
                compress,
            );
            fs::write(f.root.join("MAP.Zip"), &zip).unwrap();
            let result = f.unpack("MAP.Zip", "", data.len() as u64 + 3);
            assert_eq!(result["ok"], true, "{result}");
            assert_eq!(result["data"]["bytes"], data.len() + 3);
            assert_eq!(fs::read(f.root.join("world/level.dat")).unwrap(), b"old");
            assert_eq!(fs::read(f.root.join("world/add")).unwrap(), b"123");
            assert_eq!(fs::read(f.root.join("new/empty")).unwrap(), b"");
            let extracted = f.root.join("new/雪 region/file");
            assert_eq!(fs::read(&extracted).unwrap(), data);
            assert_eq!(extracted.metadata().unwrap().mode() & 0o7777, 0o751);
            assert_eq!(extracted.metadata().unwrap().mtime(), 1_700_000_000);
            assert_eq!(f.root.metadata().unwrap().ino(), ino);
            f.no_staging();
        }
    }

    #[test]
    fn boundaries_paths_and_unsupported_types_are_checked_before_publication() {
        let valid = build(&[("first", b"ok"), ("x234567", b"content")], false);
        let local = position(&valid, b"x234567");
        let central = valid.windows(7).rposition(|s| s == b"x234567").unwrap() - 46;
        for path in [
            b"../name",
            b"/unsafe",
            b"c:/name",
            b"a\\b.txt",
            b"a//name",
            b"a/./bad",
            b"a\0b.txt",
        ] {
            let mut bad = valid.clone();
            bad[local..local + 7].copy_from_slice(path);
            bad[central + 46..central + 53].copy_from_slice(path);
            refuses(&bad);
        }
        for kind in [0o120777u32, 0o010777, 0o060777, 0o140777, 0o040755] {
            let mut bad = valid.clone();
            bad[central + 38..central + 42].copy_from_slice(&(kind << 16).to_le_bytes());
            refuses(&bad);
        }
        for (offset, value) in [(8, 1), (8, 0x40), (10, 99)] {
            let mut bad = valid.clone();
            bad[central + offset] |= value;
            bad[local - 30 + offset - 2] |= value;
            refuses(&bad);
        }
        for (offset, value) in [
            (local, 1),
            (position(&valid, b"content"), 1),
            // Last byte of the second file's data descriptor.
            (position(&valid, b"PK\x01\x02") - 1, 1),
            (central + 16, 1),
            (central + 42, 1),
        ] {
            let mut bad = valid.clone();
            bad[offset] ^= value;
            refuses(&bad);
        }
        let mut overlap = valid.clone();
        overlap[central + 42..central + 46].fill(0);
        refuses(&overlap);
        refuses(&valid[..valid.len() - 1]);
        refuses(&[&valid[..], b"junk"].concat());
        refuses(&build(&[("a", b"1"), ("a", b"2")], true));
        refuses(&build(&[("a/b", b"1"), ("a", b"2")], true));
        refuses(&build(&[("a", b"2"), ("a/b", b"1")], true));
        refuses(&build(&[(&"a".repeat(256), b"x")], false));
        refuses(&build(&[(&format!("{}x", "a/".repeat(128)), b"x")], false));
    }

    #[test]
    fn respects_budget_no_clobber_links_and_backup_format() {
        let f = Fixture::new();
        let zip = build(&[("safe", b"ok"), ("world/level.dat", b"clobber")], true);
        let archive = f.root.join("map.zip");
        fs::write(&archive, &zip).unwrap();
        assert_eq!(
            f.unpack("map.zip", "new", 8)["code"],
            "insufficient_resources"
        );
        assert!(!f.root.join("new").exists());
        assert_eq!(f.unpack("map.zip", "", 9)["code"], "conflict");
        assert!(!f.root.join("safe").exists());
        assert_eq!(fs::read(f.root.join("world/level.dat")).unwrap(), b"old");
        symlink(&archive, f.root.join("alias.zip")).unwrap();
        assert_eq!(f.unpack("alias.zip", "new", 9)["ok"], false);
        fs::hard_link(&archive, f.root.join("second.zip")).unwrap();
        assert_eq!(f.unpack("map.zip", "new", 9)["ok"], false);
        assert!(!f.root.join("new").exists());
        f.expect_failure(f.request(&zip, true));
        f.no_staging();
    }
}

#[test]
fn roster_projects_only_requested_last_literal_properties() {
    let f = Fixture::new();
    let root = &f.root;
    let file = root.join("server.properties");
    let get = |scope: &str, projection: &str| {
        run(json!({"op":"roster","root":root,"scope":scope,"projection":projection}))
    };
    assert_eq!(
        get("properties", "rcon")["data"]["properties"]["status"],
        "missing"
    );
    let fields = " max-players : 38\r\n\twhite-list TRUE";
    let auth = "rcon.password=generated\\u003dvalue\n";
    let raw = format!(
        "# first\\\nwhite-list=false\nmax-players=9\nunrelated=private\nrcon.password=stale\n{auth}{fields}"
    );
    fs::write(&file, &raw).unwrap();
    assert_eq!(
        get("players", "settings")["data"]["properties"],
        json!({"status":"ready","text":fields})
    );
    assert_eq!(
        get("properties", "rcon")["data"],
        json!({"properties":{"status":"ready","text":auth}})
    );
    assert_eq!(
        get("players", "all")["data"]["properties"],
        json!({"status":"ready","text":format!("{auth}{fields}")})
    );
    assert_eq!(fs::read_to_string(&file).unwrap(), raw);
    assert_eq!(get("bans", "all")["code"], "bad_request");
    assert_eq!(get("properties", "private")["code"], "bad_request");
    assert_eq!(
        run(json!({"op":"roster","root":root,"scope":"properties"}))["code"],
        "bad_request"
    );
}

#[test]
fn roster_projected_properties_defer_ambiguous_syntax_and_reject_bad_files() {
    let f = Fixture::new();
    let root = &f.root;
    let file = root.join("server.properties");
    let properties = || {
        run(json!({"op":"roster","root":root,"scope":"players","projection":"all"}))["data"]["properties"].clone()
    };
    for raw in [
        "rcon.password=private\nwhite\\u002dlist=true\n",
        "motd=line1\\\nmax-players=20",
        "rcon.password=value\\",
    ] {
        fs::write(&file, raw).unwrap();
        assert_eq!(properties(), json!({"status":"legacy"}));
    }
    fs::write(
        &file,
        format!("{}{}", "\n".repeat(8191), "x".repeat(256 * 1024 - 8191)),
    )
    .unwrap();
    assert_eq!(properties(), json!({"status":"ready","text":""}));
    let unavailable = json!({"status":"unavailable"});
    for malformed in [
        vec![b'x'; 256 * 1024 + 1],
        vec![b'\n'; 8193],
        vec![0],
        vec![0xff],
    ] {
        fs::write(&file, malformed).unwrap();
        assert_eq!(properties(), unavailable);
    }
    fs::remove_file(&file).unwrap();
    std::os::unix::fs::symlink(root.join("other"), &file).unwrap();
    assert_eq!(properties(), unavailable);
}
