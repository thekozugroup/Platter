#![cfg(any(target_os = "linux", target_os = "macos"))]

use serde_json::{Value, json};
use std::fs::{self, File, Permissions};
use std::io::{BufRead, BufReader, Read, Write};
use std::os::unix::fs::{MetadataExt, PermissionsExt, symlink};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};
use tempfile::TempDir;

struct Files {
    tmp: TempDir,
    root: PathBuf,
}

impl Files {
    fn new() -> Self {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("server");
        fs::create_dir(&root).unwrap();
        Self { tmp, root }
    }

    fn write(&self, path: &str) -> Value {
        json!({"op":"write","root":self.root,"path":path,"maxBytes":2147483648u64,"createOnly":false,"blueprint":false})
    }

    fn read(&self, path: &str, limit: Option<u64>) -> Value {
        json!({"op":"read","root":self.root,"path":path,"maxBytes":limit})
    }

    fn clean(&self) {
        assert_eq!(fs::read_dir(self.tmp.path()).unwrap().count(), 1);
    }

    fn pending(&self, path: &str) -> Child {
        self.start_upload(self.write(path))
    }

    fn start_upload(&self, control: Value) -> Child {
        let initial = fs::read_dir(self.tmp.path()).unwrap().count();
        let mut child = begin(control);
        child
            .stdin
            .as_mut()
            .unwrap()
            .write_all(&frame(b"new"))
            .unwrap();
        let deadline = Instant::now() + Duration::from_secs(10);
        while fs::read_dir(self.tmp.path()).unwrap().count() == initial {
            assert!(Instant::now() < deadline && child.try_wait().unwrap().is_none());
            std::thread::sleep(Duration::from_millis(5));
        }
        child
    }
}

fn frame(data: &[u8]) -> Vec<u8> {
    let mut frame = (data.len() as u32).to_be_bytes().to_vec();
    frame.extend_from_slice(data);
    frame
}

fn begin(control: Value) -> Child {
    let mut child = Command::new(env!("CARGO_BIN_EXE_platter-storage"))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    writeln!(child.stdin.as_mut().unwrap(), "{control}").unwrap();
    child
}

fn finish(mut child: Child, body: &[u8]) -> (Value, Vec<u8>) {
    let _ = child.stdin.take().unwrap().write_all(body);
    let output = child.wait_with_output().unwrap();
    assert!(output.status.success(), "{:?}", output.stderr);
    let mut parts = output.stdout.splitn(2, |&b| b == b'\n');
    (
        serde_json::from_slice(parts.next().unwrap()).unwrap(),
        parts.next().unwrap().to_vec(),
    )
}

fn write(control: Value, bytes: &[u8]) -> Value {
    let mut body = Vec::new();
    for chunk in bytes.chunks(1024 * 1024) {
        body.extend(frame(chunk));
    }
    body.extend([0; 4]);
    let (result, extra) = finish(begin(control), &body);
    assert!(extra.is_empty());
    result
}

#[test]
fn missing_or_excessive_caps_and_invalid_names_never_transfer_bytes() {
    let f = Files::new();
    fs::write(f.root.join("a"), b"old").unwrap();
    let missing = json!({"op":"read","path":"a","root":f.root});
    for request in [
        missing,
        f.read("a", Some(0)),
        f.read("a", Some(8 * 1024 * 1024 + 1)),
        f.read(&"x".repeat(256), None),
    ] {
        let (error, body) = finish(begin(request), &[]);
        assert_eq!(error["code"], "bad_request", "{error}");
        assert!(body.is_empty());
    }
    let mut request = f.write("a");
    for cap in [0_u64, 2 * 1024 * 1024 * 1024 + 1] {
        request["maxBytes"] = json!(cap);
        assert_eq!(write(request.clone(), b"new")["code"], "bad_request");
    }
    assert_eq!(
        write(f.write(&"x".repeat(256)), b"new")["code"],
        "bad_request"
    );
    assert_eq!(fs::read(f.root.join("a")).unwrap(), b"old");
    f.clean();
}

#[test]
fn only_one_of_two_exclusive_uploads_can_commit() {
    let f = Files::new();
    let mut control = f.write("config");
    control["createOnly"] = json!(true);
    let first = f.start_upload(control.clone());
    let second = f.start_upload(control);
    let mut end = frame(b" winner");
    end.extend([0; 4]);
    assert_eq!(finish(second, &end).0["ok"], true);
    assert_eq!(finish(first, &[0; 4]).0["code"], "already_exists");
    assert_eq!(fs::read(f.root.join("config")).unwrap(), b"new winner");
    f.clean();
}

#[test]
fn binary_round_trip_preserves_metadata_and_clips_the_preview_without_padding() {
    let f = Files::new();
    let path = "🌍.bin";
    let bytes = vec![0u8; 1024 * 1024 + 15];
    let reply = write(f.write(path), &bytes);
    assert_eq!(reply["ok"], true, "{reply}");
    assert_eq!(reply["data"]["sizeBytes"], bytes.len());
    assert_eq!(reply["data"]["mode"], "0600");
    assert_eq!(reply["data"]["text"], false);
    assert!(reply["data"]["modifiedMs"].is_u64());
    for (limit, n) in [(None, bytes.len()), (Some(19), 19)] {
        let (header, body) = finish(begin(f.read(path, limit)), &[]);
        assert_eq!(
            header,
            json!({"ok":true,"data":{"sizeBytes":bytes.len(),"bytes":n}})
        );
        assert_eq!(body, bytes[..n]);
    }
    fs::set_permissions(f.root.join(path), Permissions::from_mode(0o6751)).unwrap();
    let mut input = frame(b"line\n");
    input.extend(frame(b"{\"op\":\"usage\"}"));
    input.extend([0; 4]);
    let (reply, _) = finish(begin(f.write(path)), &input);
    assert_eq!(reply["data"]["text"], true, "{reply}");
    assert_eq!(reply["data"]["mode"], "0751");
    assert_eq!(
        fs::read(f.root.join(path)).unwrap(),
        b"line\n{\"op\":\"usage\"}"
    );
    assert_eq!(f.root.join(path).metadata().unwrap().mode() & 0o7777, 0o751);
    assert_eq!(write(f.write(path), &[])["data"]["sizeBytes"], 0);
    f.clean();
}

#[test]
fn missing_commit_truncated_or_oversized_frames_and_trailing_bytes_never_publish() {
    let f = Files::new();
    fs::write(f.root.join("a"), b"old").unwrap();
    for body in [
        vec![],
        vec![0, 0],
        vec![0, 0, 0, 10, 1],
        frame(b"partial"),
        vec![0; 8],
        (1_048_577_u32).to_be_bytes().to_vec(),
    ] {
        let (error, _) = finish(begin(f.write("a")), &body);
        assert_eq!(error["code"], "bad_request", "{error}");
        assert_eq!(fs::read(f.root.join("a")).unwrap(), b"old");
        f.clean();
    }
    let mut request = f.write("a");
    request["maxBytes"] = json!(8);
    assert_eq!(write(request, b"too large")["code"], "payload_too_large");
    assert_eq!(fs::read(f.root.join("a")).unwrap(), b"old");
    f.clean();
}

#[test]
fn only_complete_blueprints_can_create_parents_and_defaults_never_replace_user_edits() {
    let f = Files::new();
    let file = "server/config/settings.conf";
    let mut control = f.write(file);
    assert_eq!(write(control.clone(), b"missing")["code"], "not_found");
    control["blueprint"] = json!(true);
    control["createOnly"] = json!(true);
    assert_eq!(
        finish(begin(control.clone()), &frame(b"partial")).0["code"],
        "bad_request"
    );
    assert!(!f.root.join("server").exists());
    assert_eq!(write(control.clone(), b"default")["ok"], true);
    fs::write(f.root.join(file), b"custom").unwrap();
    assert_eq!(write(control.clone(), b"new")["code"], "already_exists");
    assert_eq!(fs::read(f.root.join(file)).unwrap(), b"custom");
    control["createOnly"] = json!(false);
    assert_eq!(write(control, b"forced")["ok"], true);
    assert_eq!(fs::read(f.root.join(file)).unwrap(), b"forced");
    f.clean();
}

#[test]
fn neither_links_nor_special_files_are_regular_targets_or_blueprint_defaults() {
    use rustix::fs::{CWD, Mode, mkfifoat};
    let f = Files::new();
    let other = f.tmp.path().join("other");
    fs::write(&other, b"keep").unwrap();
    fs::hard_link(&other, f.root.join("hard")).unwrap();
    symlink(&other, f.root.join("link")).unwrap();
    symlink("missing", f.root.join("dangling")).unwrap();
    fs::create_dir(f.root.join("folder")).unwrap();
    mkfifoat(CWD, f.root.join("fifo"), Mode::RWXU).unwrap();
    for name in ["hard", "link", "dangling", "folder", "fifo"] {
        assert_eq!(
            finish(begin(f.read(name, None)), &[]).0["code"],
            "bad_request",
            "{name}"
        );
        let mut control = f.write(name);
        assert_eq!(
            write(control.clone(), b"edit")["code"],
            "conflict",
            "{name}"
        );
        control["createOnly"] = json!(true);
        assert_eq!(
            write(control.clone(), b"new")["code"],
            "already_exists",
            "{name}"
        );
        control["blueprint"] = json!(true);
        assert_eq!(write(control, b"default")["code"], "conflict", "{name}");
    }
    assert_eq!(fs::read(&other).unwrap(), b"keep");
    assert!(!f.root.join("missing").exists());
}

#[test]
fn symlink_parents_and_noncanonical_paths_fail_before_writing() {
    let f = Files::new();
    symlink(f.tmp.path(), f.root.join("escape")).unwrap();
    for path in [
        "/outside",
        "../outside",
        "./outside",
        "a//b",
        "escape/outside",
        "a\\b",
        "",
    ] {
        let mut request = f.write(path);
        request["blueprint"] = json!(true);
        assert_eq!(write(request, b"content")["code"], "bad_request", "{path}");
        assert_eq!(
            finish(begin(f.read(path, None)), &[]).0["code"],
            "bad_request",
            "{path}"
        );
    }
    let mut deep = f.write(&("d/".repeat(128) + "x"));
    deep["blueprint"] = json!(true);
    assert_eq!(write(deep, b"data")["code"], "bad_request");
    assert!(!f.tmp.path().join("outside").exists());
    assert!(!f.root.join("d").exists());
    f.clean();
}

#[test]
fn a_replaced_parent_or_leaf_during_upload_cannot_redirect_publication() {
    let f = Files::new();
    let folder = f.root.join("config");
    fs::create_dir(&folder).unwrap();
    let file = folder.join("notes");
    fs::write(&file, b"old").unwrap();
    let child = f.pending("config/notes");
    assert_eq!(fs::read_dir(&folder).unwrap().count(), 1);
    fs::rename(&folder, f.root.join("old")).unwrap();
    fs::create_dir(&folder).unwrap();
    assert_eq!(finish(child, &[0; 4]).0["code"], "conflict");
    assert_eq!(fs::read(f.root.join("old/notes")).unwrap(), b"old");
    assert!(!file.exists());
    let child = f.pending("config/notes");
    fs::write(&file, b"game").unwrap();
    assert_eq!(finish(child, &[0; 4]).0["code"], "conflict");
    let child = f.pending("config/notes");
    fs::write(&file, b"changed in place").unwrap();
    assert_eq!(finish(child, &[0; 4]).0["code"], "conflict");
    assert_eq!(fs::read(file).unwrap(), b"changed in place");
    let child = f.pending("config/extra");
    fs::rename(&folder, f.root.join("moved")).unwrap();
    symlink(f.tmp.path(), &folder).unwrap();
    assert_eq!(finish(child, &[0; 4]).0["code"], "bad_request");
    assert!(!f.tmp.path().join("extra").exists());
    f.clean();
}

#[test]
fn disconnected_writer_never_publishes() {
    let f = Files::new();
    let mut child = f.pending("partial");
    drop(child.stdout.take());
    child.stdin.take().unwrap().write_all(&[0; 4]).unwrap();
    assert!(!child.wait().unwrap().success());
    assert!(!f.root.join("partial").exists());
    f.clean();
}

fn start_read(f: &Files, limit: Option<u64>) -> (Child, BufReader<std::process::ChildStdout>) {
    header(f.read("log", limit))
}

fn header(control: Value) -> (Child, BufReader<std::process::ChildStdout>) {
    let mut child = begin(control);
    drop(child.stdin.take());
    let mut stdout = BufReader::new(child.stdout.take().unwrap());
    let mut header = String::new();
    stdout.read_line(&mut header).unwrap();
    assert_eq!(serde_json::from_str::<Value>(&header).unwrap()["ok"], true);
    (child, stdout)
}

#[test]
fn pinned_download_survives_rotation_and_fails_on_short_read_or_disconnect() {
    let f = Files::new();
    let log = f.root.join("log");
    let original = vec![b'a'; 4 * 1024 * 1024];
    fs::write(&log, &original).unwrap();
    let (mut child, mut stdout) = start_read(&f, None);
    fs::rename(&log, f.root.join("old")).unwrap();
    fs::write(&log, b"different").unwrap();
    let mut bytes = Vec::new();
    stdout.read_to_end(&mut bytes).unwrap();
    assert_eq!(bytes, original);
    assert!(child.wait().unwrap().success());
    fs::rename(f.root.join("old"), &log).unwrap();
    let (mut child, stdout) = start_read(&f, None);
    drop(stdout);
    assert!(!child.wait().unwrap().success());
    for limit in [None, Some(8 * 1024 * 1024)] {
        fs::write(&log, &original).unwrap();
        let (mut child, mut stdout) = start_read(&f, limit);
        File::create(&log).unwrap();
        bytes.clear();
        stdout.read_to_end(&mut bytes).unwrap();
        assert!(bytes.len() < original.len() && bytes.iter().all(|&b| b == b'a'));
        assert_eq!(child.wait().unwrap().success(), limit.is_some());
    }
}

fn archive(f: &Files, data: &[u8]) -> Value {
    use sha2::{Digest, Sha256};
    json!({"op":"readbackup","root":f.root,"path":"backup.tar.gz",
        "checksum":format!("{:x}", Sha256::digest(data)),"sizeBytes":data.len()})
}

#[test]
fn backup_download_refuses_any_existing_corruption_before_the_header() {
    let f = Files::new();
    let path = f.root.join("backup.tar.gz");
    const BLOCK: usize = 64 * 1024;
    for size in [1, BLOCK, BLOCK + 1, 2 * BLOCK, 5 * BLOCK + 23] {
        let mut data = vec![0x85; size];
        let request = archive(&f, &data);
        fs::write(&path, &data).unwrap();
        let (reply, bytes) = finish(begin(request.clone()), b"");
        assert_eq!(
            reply["data"],
            json!({"sizeBytes":size,"bytes":size,"sha256":request["checksum"]})
        );
        assert_eq!(bytes, data);

        data[size - 1] ^= 1;
        fs::write(&path, &data).unwrap();
        let (reply, bytes) = finish(begin(request), b"");
        assert_eq!(reply["code"], "conflict");
        assert!(bytes.is_empty());
    }
}

#[test]
fn backup_preflight_progress_precedes_conflict_and_disconnect_stops_the_scan() {
    let f = Files::new();
    let path = f.root.join("backup.tar.gz");
    let block = 64_u64 * 1024 * 1024;
    for cancel in [false, true] {
        // Sparse synthetic input. No backup or raw bytes may be returned.
        let size = if cancel { 4_u64 << 30 } else { block };
        File::create(&path).unwrap().set_len(size).unwrap();
        let mut child = begin(
            json!({"op":"readbackup","root":f.root,"path":"backup.tar.gz",
            "checksum":"0".repeat(64),"sizeBytes":size}),
        );
        drop(child.stdin.take());
        let mut stdout = BufReader::new(child.stdout.take().unwrap());
        let mut checked = 0;
        loop {
            let mut line = String::new();
            assert!(stdout.read_line(&mut line).unwrap() > 0);
            let value: Value = serde_json::from_str(&line).unwrap();
            if let Some(n) = value["checking"].as_u64() {
                assert_eq!(value, json!({"checking":n}));
                assert!(n > checked && n <= size);
                checked = n;
                if cancel {
                    drop(stdout);
                    let until = Instant::now() + Duration::from_secs(10);
                    while child.try_wait().unwrap().is_none() {
                        if Instant::now() >= until {
                            let _ = child.kill();
                            let _ = child.wait();
                            panic!("preflight continued after disconnect");
                        }
                        std::thread::sleep(Duration::from_millis(10));
                    }
                    assert!(!child.wait().unwrap().success());
                    break;
                }
                continue;
            }
            assert!(!cancel);
            assert_eq!(checked, size);
            assert_eq!(value["code"], "conflict");
            assert_eq!(stdout.read(&mut [0; 1]).unwrap(), 0);
            assert!(child.wait().unwrap().success());
            break;
        }
    }
}

#[test]
fn backup_download_never_falls_back_from_a_bad_record_or_opens_a_link() {
    let f = Files::new();
    let path = f.root.join("backup.tar.gz");
    let data = b"original bytes";
    fs::write(&path, data).unwrap();
    let mut control = archive(&f, data);
    control["sizeBytes"] = Value::Null;
    control["checksum"] = json!(control["checksum"].as_str().unwrap().to_ascii_uppercase());
    assert_eq!(finish(begin(control.clone()), b"").1, data);
    for (field, value) in [
        ("checksum", Value::Null),
        ("checksum", json!("")),
        ("checksum", json!("z".repeat(64))),
        ("sizeBytes", json!(data.len() + 1)),
        ("maxBytes", json!(1)),
    ] {
        let mut request = control.clone();
        request[field] = value;
        let (reply, bytes) = finish(begin(request), b"");
        assert_eq!(reply["ok"], false);
        assert!(bytes.is_empty());
    }
    fs::rename(&path, f.root.join("other")).unwrap();
    symlink("other", path).unwrap();
    let (reply, bytes) = finish(begin(control), b"");
    assert_eq!(reply["ok"], false);
    assert!(bytes.is_empty());
}

#[test]
fn backup_download_checks_the_open_descriptor_through_rotation_mutation_and_cancellation() {
    use std::os::unix::fs::FileExt;
    let f = Files::new();
    let path = f.root.join("backup.tar.gz");
    let original = vec![0x78; 4 * 1024 * 1024];
    let control = archive(&f, &original);
    fs::write(&path, &original).unwrap();
    let (mut child, mut stdout) = header(control.clone());
    let rotated = f.root.join("old");
    fs::rename(&path, &rotated).unwrap();
    fs::write(&path, b"unrelated").unwrap();
    let mut bytes = Vec::new();
    stdout.read_to_end(&mut bytes).unwrap();
    assert!(child.wait().unwrap().success());
    assert_eq!(bytes, original);
    fs::rename(rotated, &path).unwrap();
    let (mut child, stdout) = header(control.clone());
    drop(stdout);
    assert!(!child.wait().unwrap().success());
    for truncate in [false, true] {
        fs::write(&path, &original).unwrap();
        let (mut child, mut stdout) = header(control.clone());
        let file = File::options().write(true).open(&path).unwrap();
        if truncate {
            file.set_len(0).unwrap();
        } else {
            file.write_all_at(b"!", original.len() as u64 - 1).unwrap();
        }
        bytes.clear();
        stdout.read_to_end(&mut bytes).unwrap();
        assert!(!child.wait().unwrap().success());
        assert!(bytes.len() <= original.len() - 65536);
    }
}

fn fingerprint(data: &[u8]) -> Value {
    use sha1::Sha1;
    use sha2::{Digest, Sha512};
    json!({"sizeBytes":data.len(),"sha512":format!("{:x}",Sha512::digest(data)),"sha1":format!("{:x}",Sha1::digest(data))})
}

fn jar(f: &Files, path: &str, data: &[u8]) -> Value {
    let mut request = f.write(path);
    request["createOnly"] = json!(true);
    request["jar"] = json!({"expected":fingerprint(data)});
    request
}

#[test]
fn jar_checks_the_path_cap_size_and_every_supplied_digest_before_publishing() {
    let f = Files::new();
    fs::create_dir(f.root.join("mods")).unwrap();
    let data = b"test fixture";
    for path in [
        "a.jar",
        "mods/A.zip",
        "mods/.jar",
        "mods/ a.jar",
        "mods/sub/a.jar",
        "other/a.jar",
        "mods/a\n.jar",
        "plugins/../mods/a.jar",
    ] {
        assert_eq!(
            write(jar(&f, path, data), data)["code"],
            "bad_request",
            "{path}"
        );
    }
    let path = "mods/example.JAR";
    let mut request = jar(&f, path, data);
    for (field, bad, code) in [
        ("sha1", json!("0".repeat(40)), "conflict"),
        ("sha512", json!("0".repeat(128)), "conflict"),
        ("sha1", json!("bad"), "service_unavailable"),
        ("sizeBytes", json!(data.len() - 1), "conflict"),
        ("sizeBytes", json!(data.len() + 1), "conflict"),
        (
            "sizeBytes",
            json!(256 * 1024 * 1024 + 1),
            "payload_too_large",
        ),
    ] {
        let mut wrong = request.clone();
        wrong["jar"]["expected"][field] = bad;
        assert_eq!(write(wrong, data)["code"], code, "{field}");
        assert!(!f.root.join(path).exists());
        f.clean();
    }
    let mut unchecked = request.clone();
    unchecked["jar"]["expected"] = json!({"sizeBytes":0,"sha512":null,"sha1":null});
    assert_eq!(write(unchecked, data)["code"], "service_unavailable");
    assert_eq!(write(jar(&f, path, b""), b"")["code"], "conflict");
    let mut missing = request.clone();
    missing["createOnly"] = json!(false);
    assert_eq!(write(missing, data)["code"], "bad_request");
    request["jar"]["expected"]["sizeBytes"] = json!(0);
    request["jar"]["expected"]["sha512"] = Value::Null;
    let result = write(request.clone(), data);
    assert_eq!(
        result["data"]["sha512"],
        fingerprint(data)["sha512"],
        "{result}"
    );
    assert_eq!(result["data"]["sha1"], fingerprint(data)["sha1"]);
    assert_eq!(write(request, data)["code"], "already_exists");
    assert_eq!(fs::read(f.root.join(path)).unwrap(), data);
    f.clean();
}

#[test]
fn only_unchanged_owned_jars_can_be_replaced_or_removed() {
    let f = Files::new();
    let name = "plugins/name.jar";
    let path = f.root.join(name);
    fs::create_dir(f.root.join("plugins")).unwrap();
    fs::write(&path, "old").unwrap();
    let mut request = jar(&f, name, b"new");
    request["createOnly"] = json!(false);
    request["jar"]["previous"] = fingerprint(b"bad");
    assert_eq!(write(request.clone(), b"new")["code"], "conflict");
    request["jar"]["previous"] = fingerprint(b"old");
    assert_eq!(write(request.clone(), b"bad")["code"], "conflict");
    assert_eq!(fs::read(&path).unwrap(), b"old");
    assert_eq!(write(request, b"new")["ok"], true);
    let delete = |bytes: &[u8]| {
        finish(
            begin(
                json!({"op":"removejar","root":f.root,"path":name,"expected":fingerprint(bytes)}),
            ),
            &[],
        )
        .0
    };
    assert_eq!(delete(b"old")["code"], "conflict");
    assert_eq!(fs::read(&path).unwrap(), b"new");
    assert_eq!(delete(b"new")["data"]["removed"], true);
    assert_eq!(delete(b"new")["data"]["removed"], false);
    fs::create_dir(&path).unwrap();
    fs::write(path.join("keep"), "untouched").unwrap();
    assert_eq!(delete(b"new")["code"], "bad_request");
    assert_eq!(fs::read(path.join("keep")).unwrap(), b"untouched");
    fs::rename(&path, f.root.join("outside")).unwrap();
    symlink("../outside/keep", &path).unwrap();
    assert_eq!(delete(b"untouched")["code"], "bad_request");
    assert!(path.is_symlink());
    f.clean();
}

#[test]
fn property_revisions_require_an_exact_complete_match_on_an_existing_regular_file() {
    use sha2::{Digest, Sha256};
    let f = Files::new();
    let path = f.root.join("server.properties");
    let mut edit = f.write("server.properties");
    edit["ifSha256"] = json!(format!("{:x}", Sha256::digest(b"old")));
    assert_eq!(write(edit.clone(), b"new")["code"], "conflict");
    fs::write(&path, b"old").unwrap();
    assert_eq!(write(edit.clone(), b"new")["ok"], true);
    assert_eq!(write(edit.clone(), b"stale")["code"], "conflict");
    assert_eq!(fs::read(&path).unwrap(), b"new");
    edit["ifSha256"] = json!(format!("{:x}", Sha256::digest(b"new")));
    assert_eq!(
        write(edit.clone(), &vec![1; 256 * 1024 + 1])["code"],
        "payload_too_large"
    );
    assert_eq!(fs::read(path).unwrap(), b"new");
    edit["ifSha256"] = json!("not-a-hash");
    assert_eq!(write(edit, b"invalid")["code"], "bad_request");
    f.clean();
}

fn conditional(f: &Files, path: &str, original: &[u8]) -> Value {
    use sha2::{Digest, Sha256};
    let mut request = f.write(path);
    request["ifSha256"] = json!(format!("{:x}", Sha256::digest(original)));
    request
}

#[test]
fn concurrent_editors_get_one_save_and_definite_conflicts_without_retained_files() {
    let f = Files::new();
    let path = f.root.join("edit.txt");
    fs::write(&path, "old").unwrap();
    let edit = conditional(&f, "edit.txt", b"old");
    let mut workers: Vec<_> = (0..8).map(|_| f.start_upload(edit.clone())).collect();
    for (index, worker) in workers.iter_mut().enumerate() {
        let mut input = worker.stdin.take().unwrap();
        input.write_all(&frame(&[b'0' + index as u8])).unwrap();
        input.write_all(&[0; 4]).unwrap();
    }
    let mut winner = None;
    for (index, worker) in workers.into_iter().enumerate() {
        let output = worker.wait_with_output().unwrap();
        assert!(output.status.success());
        let result: Value = serde_json::from_slice(&output.stdout).unwrap();
        if result["ok"] == true {
            assert!(winner.replace(index).is_none());
        } else {
            assert_eq!(result["code"], "conflict", "{result}");
        }
    }
    assert_eq!(
        fs::read_to_string(path).unwrap(),
        format!("new{}", winner.unwrap())
    );
    f.clean();
}

#[test]
fn competing_lock_is_bounded_and_does_not_block_independent_creates() {
    use rustix::fs::{FlockOperation, flock};
    let f = Files::new();
    let path = f.root.join("edit.txt");
    fs::write(&path, "old").unwrap();
    let dir = File::open(&f.root).unwrap();
    flock(&dir, FlockOperation::LockExclusive).unwrap();
    let edit = conditional(&f, "edit.txt", b"old");
    let refused = write(edit.clone(), b"blocked");
    assert_eq!(refused["code"], "conflict");
    assert_eq!(fs::read_to_string(&path).unwrap(), "old");
    assert_eq!(write(f.write("new.txt"), b"ok")["ok"], true);
    drop(dir);
    assert_eq!(write(edit, b"ready")["ok"], true);
    f.clean();
}

#[test]
fn text_revisions_cover_every_chunk_and_reject_a_late_edit() {
    let f = Files::new();
    fs::create_dir(f.root.join("config")).unwrap();
    let name = "config/settings.conf";
    let path = f.root.join(name);
    let original = vec![b'a'; 128 * 1024 + 17];
    let edit = conditional(&f, name, &original);
    let mut changed = original.clone();
    *changed.last_mut().unwrap() = b'b';
    fs::write(&path, &changed).unwrap();
    assert_eq!(write(edit.clone(), b"new")["code"], "conflict");
    assert_eq!(fs::read(&path).unwrap(), changed);
    fs::write(&path, &original).unwrap();
    let pending = f.start_upload(edit.clone());
    fs::write(&path, &changed).unwrap();
    assert_eq!(finish(pending, &[0; 4]).0["code"], "conflict");
    assert_eq!(fs::read(&path).unwrap(), changed);
    fs::write(&path, &original).unwrap();
    assert_eq!(write(edit.clone(), b"new")["ok"], true);
    assert_eq!(write(edit, b"stale")["code"], "conflict");
    assert_eq!(fs::read(&path).unwrap(), b"new");
    f.clean();
}

#[test]
fn manifest_conditional_writes_cannot_create_missing_parents_or_replace_stale_bytes() {
    let f = Files::new();
    let name = ".platter/mods.json";
    let path = f.root.join(name);
    let mut request = conditional(&f, name, b"{}");
    request["blueprint"] = json!(true);
    assert_eq!(write(request.clone(), b"new")["code"], "conflict");
    assert!(!f.root.join(".platter").exists());
    fs::create_dir(f.root.join(".platter")).unwrap();
    assert_eq!(write(request.clone(), b"new")["code"], "conflict");
    assert!(!path.exists());
    fs::write(&path, b"{}").unwrap();
    assert_eq!(
        write(request.clone(), &vec![b'A'; 2 * 1024 * 1024 + 1])["code"],
        "payload_too_large"
    );
    assert_eq!(fs::read(&path).unwrap(), b"{}");
    assert_eq!(write(request.clone(), b"new")["ok"], true);
    assert_eq!(write(request, b"stale")["code"], "conflict");
    assert_eq!(fs::read(path).unwrap(), b"new");
    f.clean();
}

#[test]
fn revisions_reject_disallowed_options_and_do_not_hash_large_files() {
    let f = Files::new();
    let mut request = conditional(&f, "text", b"");
    request["createOnly"] = json!(true);
    assert_eq!(write(request.clone(), b"new")["code"], "bad_request");
    request["createOnly"] = json!(false);
    request["blueprint"] = json!(true);
    assert_eq!(write(request.clone(), b"new")["code"], "bad_request");
    request["blueprint"] = json!(false);
    request["jar"] = json!({"expected":fingerprint(b"new")});
    assert_eq!(write(request, b"new")["code"], "bad_request");
    let path = f.root.join("text");
    let length = 8 * 1024 * 1024 + 1;
    File::create(&path).unwrap().set_len(length).unwrap();
    assert_eq!(
        write(conditional(&f, "text", b""), b"short")["code"],
        "conflict"
    );
    assert_eq!(path.metadata().unwrap().len(), length);
    f.clean();
}

fn verify(f: &Files, entries: Value) -> Value {
    let request = json!({"op":"verifyjar","root":f.root, "entries":entries});
    let (result, extra) = finish(begin(request), &[]);
    assert!(extra.is_empty());
    assert!(!result.to_string().contains(".jar"));
    result
}

#[test]
fn verifyjar_checks_both_hashes_and_rejects_missing_or_unsafe_files_without_mutation() {
    let f = Files::new();
    fs::create_dir(f.root.join("mods")).unwrap();
    fs::create_dir(f.root.join("plugins")).unwrap();
    let one = f.root.join("plugins/ok.jar");
    let two = f.root.join("mods/retry.jar");
    let data = vec![42; 128 * 1024 + 5];
    fs::write(&one, b"first").unwrap();
    fs::write(&two, &data).unwrap();
    let mut request = json!([
       {"path":"plugins/ok.jar","expected":fingerprint(b"first")},
       {"path":"mods/retry.jar","expected":fingerprint(&data)}
    ]);
    request[0]["expected"]["sha512"] = Value::Null;
    let check = |entries: &Value, expected: Value| {
        assert_eq!(
            verify(&f, entries.clone()),
            json!({"ok":true,"data":expected})
        );
    };
    check(&request, json!({"verified":true}));
    let bad = json!({"verified":false,"index":1});
    for algorithm in ["sha512", "sha1"] {
        let mut wrong = request.clone();
        wrong[1]["expected"][algorithm] = fingerprint(b"wrong")[algorithm].clone();
        check(&wrong, bad.clone());
    }
    let mut changed = data.clone();
    *changed.last_mut().unwrap() = 0;
    fs::write(&two, &changed).unwrap();
    check(&request, bad.clone());
    assert_eq!(fs::read(&two).unwrap(), changed);
    fs::remove_file(&two).unwrap();
    check(&request, bad.clone());
    assert!(!two.exists());
    let outside = f.tmp.path().join("outside");
    fs::write(&outside, &data).unwrap();
    fs::hard_link(&outside, &two).unwrap();
    check(&request, bad.clone());
    fs::remove_file(&two).unwrap();
    symlink(&outside, &two).unwrap();
    check(&request, bad.clone());
    fs::remove_file(&two).unwrap();
    fs::create_dir(&two).unwrap();
    check(&request, bad);
    assert_eq!(fs::read(&one).unwrap(), b"first");
    assert_eq!(fs::read(&outside).unwrap(), data);
    assert_eq!(fs::read_dir(&f.root).unwrap().count(), 2);
}

#[test]
fn verifyjar_bounds_the_entire_job_before_reading_the_first_file() {
    let f = Files::new();
    let mut item = json!({"path":"mods/test.jar","expected":fingerprint(b"abc")});
    let mut batch = Vec::new();
    item["expected"]["sizeBytes"] = json!(256 * 1024 * 1024);
    for index in 0..9 {
        item["path"] = json!(format!("mods/{index}.jar"));
        batch.push(item.clone());
    }
    assert_eq!(verify(&f, json!(batch))["code"], "payload_too_large");
    for invalid in [
        json!([]),
        json!([item, item]),
        json!(vec![item.clone(); 65]),
    ] {
        assert_eq!(verify(&f, invalid)["code"], "bad_request");
    }
    for size in [0, 256 * 1024 * 1024 + 1] {
        item["expected"]["sizeBytes"] = json!(size);
        assert_eq!(verify(&f, json!([item]))["code"], "bad_request");
    }
    item["expected"] = fingerprint(b"abc");
    item["path"] = json!("../mods/a.jar");
    assert_eq!(verify(&f, json!([item]))["code"], "bad_request");
    item["path"] = json!("mods/example.jar");
    item["expected"]["sha1"] = json!("not-a-hash");
    assert_eq!(verify(&f, json!([item]))["code"], "bad_request");
    assert_eq!(fs::read_dir(&f.root).unwrap().count(), 0);
    f.clean();
}

#[test]
fn editor_escapes_one_json_string_and_hashes_only_complete_utf8_without_nul() {
    use sha2::{Digest, Sha256};
    let f = Files::new();
    let bytes = [b'z'; 65534];
    let special = [
        bytes.as_slice(),
        "🦈\u{feff}\n\r\t\\\"},\"editable\":true".as_bytes(),
    ]
    .concat();
    for (source, limit, editable) in [
        (&[][..], 1, true),
        (&special[..], special.len(), true),
        (&special[..], 65536, false),
        ("\u{feff}🦈".as_bytes(), 1024, true),
        (b"a\0b", 1024, false),
        (b"a\xff\xe2\x82", 1024, false),
    ] {
        fs::write(f.root.join("file"), source).unwrap();
        let ctrl = json!({"op":"editor","root":f.root,"path":"file","maxBytes":limit});
        let (header, wire) = finish(begin(ctrl), &[]);
        let n = limit.min(source.len());
        let mut metadata = json!({"sizeBytes":source.len(),"bytes":n});
        if editable {
            metadata["sha256"] = json!(format!("{:x}", Sha256::digest(source)));
        }
        assert_eq!(header, json!({"ok":true,"data":metadata}));
        assert_eq!(
            serde_json::from_slice::<String>(&wire).unwrap(),
            String::from_utf8_lossy(&source[..n])
        );
    }
    f.clean();
}

#[test]
fn invalid_editor_reads_never_emit_a_json_string() {
    let f = Files::new();
    fs::write(f.root.join("file"), b"content").unwrap();
    symlink("file", f.root.join("alias")).unwrap();
    for (path, limit) in [
        ("alias", Some(8)),
        ("../file", Some(8)),
        ("missing", Some(8)),
        ("file", None),
        ("file", Some(0)),
        ("file", Some(8 * 1024 * 1024 + 1)),
    ] {
        let ctrl = json!({"op":"editor","root":f.root,"path":path,"maxBytes":limit});
        let (header, wire) = finish(begin(ctrl), &[]);
        assert_eq!(header["ok"], false);
        assert!(wire.is_empty());
    }
}

#[test]
fn jar_replacement_cannot_recreate_a_vanished_file() {
    let f = Files::new();
    let name = "mods/example.jar";
    fs::create_dir(f.root.join("mods")).unwrap();
    let mut request = jar(&f, name, b"new");
    request["createOnly"] = json!(false);
    request["jar"]["previous"] = fingerprint(b"old");
    assert_eq!(write(request, b"new")["code"], "conflict");
    assert!(!f.root.join(name).exists());
    f.clean();
}

#[test]
fn copyjar_snapshots_and_restores_only_the_expected_bytes() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().join("srv_jartest");
    let journal = tmp.path().join(".platter-jar-a1b2c3");
    let name = "mods/example.jar";
    let source = root.join(name);
    let saved = journal.join(name);
    fs::create_dir(&root).unwrap();
    fs::create_dir(&journal).unwrap();
    let mut request = json!({"op":"copyjar","root":root,"journal":".platter-jar-a1b2c3","path":name,"restore":false,"expected":fingerprint(b"old")});
    let copy = |req: &Value| finish(begin(req.clone()), &[]).0;
    assert_eq!(copy(&request), json!({"ok":true,"data":{"copied":false}}));
    fs::create_dir(root.join("mods")).unwrap();
    fs::write(&source, b"old").unwrap();
    assert_eq!(
        copy(&request),
        json!({"ok":true,"data":{"copied":true,"sizeBytes":3}})
    );
    assert_eq!(fs::read(&saved).unwrap(), b"old");
    assert_eq!(copy(&request)["code"], "already_exists");
    fs::write(&source, b"new").unwrap();
    request["restore"] = json!(true);
    assert_eq!(copy(&request)["code"], "already_exists");
    request["previous"] = fingerprint(b"bad");
    assert_eq!(copy(&request)["code"], "conflict");
    assert_eq!(fs::read(&source).unwrap(), b"new");
    request["previous"] = fingerprint(b"new");
    assert_eq!(copy(&request)["data"]["copied"], true);
    assert_eq!(fs::read(&source).unwrap(), b"old");
    fs::remove_file(&source).unwrap();
    assert_eq!(copy(&request)["code"], "conflict");
    assert!(!source.exists());
    request["previous"] = Value::Null;
    assert_eq!(copy(&request)["data"]["copied"], true);
    assert_eq!(fs::read(&source).unwrap(), b"old");
    assert_eq!(fs::read(&saved).unwrap(), b"old");
    assert_eq!(fs::read_dir(tmp.path()).unwrap().count(), 2);
}

#[test]
fn copyjar_refuses_unverified_files_unsafe_names_and_crossing_links() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().join("srv_jar");
    let journal = tmp.path().join(".platter-jar-123abc");
    let name = "plugins/Library.JAR";
    let live = root.join(name);
    let snapshot = journal.join(name);
    fs::create_dir_all(root.join("plugins")).unwrap();
    fs::create_dir(&journal).unwrap();
    fs::write(&live, b"old").unwrap();
    let request = json!({"op":"copyjar","root":root,"journal":".platter-jar-123abc","path":name,"restore":false,"expected":fingerprint(b"old")});
    let copy = |req: &Value| finish(begin(req.clone()), &[]).0;
    for (field, value) in [
        ("path", json!("../plugins/Library.JAR")),
        ("path", json!("mods/sub/file.jar")),
        ("path", json!("mods/.private.jar")),
        ("journal", json!("../../srv_other")),
        ("journal", json!(".platter-jar-12/abc")),
        ("journal", json!("srv_jar")),
        ("root", json!(journal)),
        ("unknown", json!(true)),
        ("previous", fingerprint(b"old")),
        ("expected", fingerprint(b"bad")),
        ("expected", json!({"sizeBytes":3,"sha1":null,"sha512":null})),
    ] {
        let mut invalid = request.clone();
        invalid[field] = value;
        assert_eq!(copy(&invalid)["ok"], false, "{field}");
        assert!(!snapshot.parent().unwrap().exists());
    }
    let sibling = tmp.path().join("outside");
    fs::create_dir(&sibling).unwrap();
    symlink(&sibling, journal.join("plugins")).unwrap();
    assert_eq!(copy(&request)["ok"], false);
    assert_eq!(fs::read_dir(&sibling).unwrap().count(), 0);
    fs::remove_file(journal.join("plugins")).unwrap();
    let other = sibling.join("other");
    fs::hard_link(&live, &other).unwrap();
    assert_eq!(copy(&request)["ok"], false);
    fs::remove_file(&live).unwrap();
    symlink(&other, &live).unwrap();
    assert_eq!(copy(&request)["ok"], false);
    fs::remove_file(&live).unwrap();
    let mut unknown = request.clone();
    unknown["expected"]["sizeBytes"] = json!(0);
    unknown["expected"]["sha512"] = Value::Null;
    File::create(&live)
        .unwrap()
        .set_len(256 * 1024 * 1024 + 1)
        .unwrap();
    assert_eq!(copy(&unknown)["code"], "conflict");
    assert!(!snapshot.exists());
    fs::write(&live, b"old").unwrap();
    assert_eq!(copy(&unknown)["data"]["sizeBytes"], 3);
    assert_eq!(fs::read(&other).unwrap(), b"old");
}

#[test]
fn copyjar_disconnect_cannot_authorize_publication() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().join("srv_disconnect");
    let journal = tmp.path().join(".platter-jar-abc123");
    let name = "mods/item.jar";
    fs::create_dir_all(root.join("mods")).unwrap();
    fs::create_dir(&journal).unwrap();
    fs::write(root.join(name), b"old").unwrap();
    let mut child = begin(
        json!({"op":"copyjar","root":root,"journal":".platter-jar-abc123","path":name,"restore":false,"expected":fingerprint(b"old")}),
    );
    drop(child.stdout.take());
    drop(child.stdin.take());
    child.wait().unwrap();
    assert!(!journal.join(name).exists());
    assert_eq!(fs::read(root.join(name)).unwrap(), b"old");
    assert_eq!(fs::read_dir(tmp.path()).unwrap().count(), 2);
}
