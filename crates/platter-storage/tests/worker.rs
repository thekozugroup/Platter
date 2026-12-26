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
                .contains(".platter-restore-")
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
        for truncate in [true, false] {
            f.expect_failure(f.request(&damaged, truncate));
        }
    }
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
    let request = f.request(&archive(), true);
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
