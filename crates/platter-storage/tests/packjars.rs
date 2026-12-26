#![cfg(any(target_os = "linux", target_os = "macos"))]
use rustix::fs::{CWD, Mode, mkfifoat};
use serde_json::{Value, json};
use sha2::{Digest, Sha512};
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
    assert!(result.stdout.len() < 64 * 1024);
    serde_json::from_slice(&result.stdout).unwrap()
}

fn check(root: &Path, entries: Value) -> Value {
    let request = json!({"op":"checkpackjars","root":root,"entries":entries});
    let result = invoke(&serde_json::to_vec(&request).unwrap());
    let text = result.to_string();
    assert!(!text.contains(root.to_str().unwrap()));
    assert!(!text.contains("mods/"));
    assert!(!text.contains("private"));
    result
}

fn entry(path: &str, data: &[u8]) -> Value {
    json!({"path":path, "expected":{"sizeBytes":data.len(),"sha512":format!("{:X}", Sha512::digest(data))}})
}

// CI attaches a disposable image at an otherwise ordinary server path.
// Never attach volumes as a side effect of a developer's cargo test.
#[cfg(target_os = "macos")]
#[test]
#[ignore = "requires the isolated volume prepared by the macOS workflow"]
fn refuse_mounted_server() {
    use std::os::unix::fs::MetadataExt;

    let fixture = std::env::var_os("PLATTER_TEST_MOUNT_ROOT").unwrap();
    let root = fs::canonicalize(fixture).unwrap();
    let mount = root.join("srv_volume");
    let control = root.join("srv_local");
    assert_ne!(
        fs::metadata(&root).unwrap().dev(),
        fs::metadata(&mount).unwrap().dev(),
    );
    assert_eq!(
        fs::metadata(&root).unwrap().dev(),
        fs::metadata(&control).unwrap().dev(),
    );
    for (path, ok) in [(&control, true), (&mount, false)] {
        let jars = check(path, json!([entry("mods/example.jar", b"test")]));
        let config = invoke(
            &serde_json::to_vec(&json!({
                "op":"checkPackConfig","root":path,
                "plan":{"omitted":0,"entries":[{
                    "path":"config/nested/value",
                    "current":{"size":4,"sha256":"a".repeat(64)}
                }]}
            }))
            .unwrap(),
        );
        let inventory = invoke(
            &serde_json::to_vec(&json!({
                "op":"inventory","root":root,"serverId":path.file_name().unwrap().to_str().unwrap(),
                "records":[{"id":"bak_test","completed":true,"sizeBytes":4}]
            }))
            .unwrap(),
        );
        for response in [jars, config, inventory] {
            assert_eq!(response["ok"], ok, "{response}");
            if !ok {
                assert_eq!(response["code"], "bad_request");
                assert!(response.get("data").is_none());
            }
        }
    }
}

#[test]
fn reports_required_items_in_order_and_hashes_only_size_matches() {
    let root = TempDir::new().unwrap();
    let dir = root.path().join("mods");
    fs::create_dir(&dir).unwrap();
    let data = vec![5; 1024 * 1024 + 7];
    fs::write(dir.join("☀ + (2).JAR"), &data).unwrap();
    fs::write(dir.join("wrong.jar"), b"xyz").unwrap();
    fs::File::create(dir.join("large.jar"))
        .unwrap()
        .set_len(300 * 1024 * 1024)
        .unwrap();
    fs::write(dir.join("optional.jar"), b"private").unwrap();
    mkfifoat(CWD, root.path().join("world"), Mode::RWXU).unwrap();
    let result = check(
        root.path(),
        json!([
            entry("mods/large.jar", b"abc"),
            entry("mods/☀ + (2).JAR", &data),
            entry("mods/gone.jar", b"abc"),
            entry("mods/wrong.jar", b"abc")
        ]),
    );
    assert_eq!(
        result,
        json!({"ok":true,"data":{
            "complete":true,"hashedBytes":data.len()+3,
            "results":["size_mismatch","matched","missing","checksum_mismatch"]
        }})
    );
    assert_eq!(fs::read(dir.join("wrong.jar")).unwrap(), b"xyz");
    assert_eq!(fs::read(dir.join("optional.jar")).unwrap(), b"private");
}

#[test]
fn reports_unsafe_entries_without_opening_targets() {
    let root = TempDir::new().unwrap();
    let dir = root.path().join("mods");
    fs::create_dir(&dir).unwrap();
    let target = root.path().join("private");
    fs::write(&target, b"abc").unwrap();
    symlink(&target, dir.join("link.jar")).unwrap();
    symlink(dir.join("absent"), dir.join("dangling.jar")).unwrap();
    fs::hard_link(&target, dir.join("hard.jar")).unwrap();
    fs::create_dir(dir.join("folder.jar")).unwrap();
    mkfifoat(CWD, dir.join("fifo.jar"), Mode::RWXU).unwrap();
    let entries = ["link", "dangling", "hard", "folder", "fifo"]
        .map(|name| entry(&format!("mods/{name}.jar"), b"abc"));
    assert_eq!(
        check(root.path(), json!(entries)),
        json!({"ok":true,"data":{
            "complete":true,"hashedBytes":0,"results":vec!["unsafe";5]
        }})
    );
}

#[test]
fn missing_mods_directory_is_never_created_and_redirects_are_refused() {
    let root = TempDir::new().unwrap();
    let server = root.path().join("srv_fixture");
    let mods = server.join("mods");
    let input = json!([entry("mods/private.jar", b"abc")]);
    fs::create_dir(&server).unwrap();
    assert_eq!(
        check(&server, input.clone()),
        json!({"ok":true,"data":{
            "complete":true,"hashedBytes":0,"results":["missing"]
        }})
    );
    assert!(!mods.exists());
    fs::write(root.path().join("private.jar"), b"abc").unwrap();
    symlink(root.path(), &mods).unwrap();
    assert_eq!(check(&server, input.clone())["ok"], false);
    fs::remove_file(&mods).unwrap();
    fs::write(&mods, b"private").unwrap();
    assert_eq!(check(&server, input.clone())["ok"], false);
    fs::remove_file(&mods).unwrap();
    let alias = root.path().join("alias");
    symlink(&server, &alias).unwrap();
    for blocked in [
        alias,
        server.join("."),
        server.join(".."),
        root.path().join("absent"),
    ] {
        assert_eq!(check(&blocked, input.clone())["ok"], false);
    }
}

#[test]
fn rejects_ambiguous_paths_untrusted_fields_and_weak_metadata() {
    let root = TempDir::new().unwrap();
    let invalid = |entries| assert_eq!(check(root.path(), entries)["code"], "bad_request");
    for path in [
        "mods/a.zip",
        "plugins/a.jar",
        "mods/sub/file.jar",
        "mods//file.jar",
        "mods/a\\b.jar",
        "mods/../file.jar",
        "mods/.hidden.jar",
        "mods/ name.jar",
        "mods/a:b.jar",
        "mods/t\u{202e}.jar",
        "mods/a\u{0085}.jar",
        "mods/a\u{200b}.jar",
        &format!("mods/{}.jar", "a".repeat(197)),
        &format!("mods/{}.jar", "界".repeat(84)),
    ] {
        invalid(json!([entry(path, b"abc")]));
    }
    invalid(json!([]));
    invalid(json!([
        entry("mods/Ü.jar", b"a"),
        entry("mods/ü.jar", b"a")
    ]));
    invalid(json!([entry("mods/empty.jar", b"")]));
    invalid(json!([{"path":"mods/a.jar","expected":{"sizeBytes":1,"sha1":"a".repeat(40)}}]));
    let mut row = entry("mods/a.jar", b"a");
    row["optional"] = json!(true);
    invalid(json!([row]));
    for digest in ["Z".repeat(128), "a".repeat(127)] {
        invalid(json!([{"path":"mods/a.jar","expected":{"sizeBytes":1,"sha512":digest}}]));
    }
}

#[test]
fn bounds_count_and_bytes_before_touching_any_content() {
    let root = TempDir::new().unwrap();
    let run = |count: usize, size: u64| {
        let rows: Vec<_> = (0..count).map(|i|json!({
            "path":format!("mods/name-{i}.jar"),"expected":{"sizeBytes":size,"sha512":"a".repeat(128)}
        })).collect();
        check(root.path(), json!(rows))
    };
    let maximum = 256 * 1024 * 1024;
    assert_eq!(run(16, maximum)["data"]["complete"], true);
    assert_eq!(
        run(2048, 1)["data"]["results"],
        json!(vec!["missing"; 2048])
    );
    for result in [run(17, maximum), run(1, maximum + 1), run(2049, 1)] {
        assert_eq!(result["code"], "payload_too_large");
    }
    let mut input = serde_json::to_vec(
        &json!({"op":"checkpackjars","root":root.path(),"entries":[entry("mods/a.jar",b"x")]}),
    )
    .unwrap();
    input.resize(2 * 1024 * 1024, b' ');
    assert_eq!(invoke(&input)["ok"], true);
    input.push(b' ');
    assert_eq!(invoke(&input)["code"], "bad_request");
}

const INSTALLER: &str = ".modrinth-modpack-manifest.json";

fn check_record(root: &Path, entries: Value, id: &str) -> Value {
    let request = json!({"op":"checkpackjars","root":root,"entries":entries,"versionId":id});
    let result = invoke(&serde_json::to_vec(&request).unwrap());
    let text = result.to_string();
    for private in [
        "manifest",
        "private",
        "mods/",
        "Pack1234",
        "Other123",
        root.to_str().unwrap(),
    ] {
        assert!(!text.contains(private));
    }
    result
}

#[test]
fn reports_only_the_advisory_install_record_even_for_an_empty_plan() {
    let root = TempDir::new().unwrap();
    let marker = root.path().join(INSTALLER);
    let check = || check_record(root.path(), json!([]), "Pack1234");
    assert_eq!(
        check()["data"],
        json!({"complete":false, "hashedBytes":0, "results":[], "installerRecord":"missing"})
    );
    for (id, status) in [
        ("Pack1234", "same"),
        ("pack1234", "different"),
        ("Other123", "different"),
        ("invalid", "unavailable"),
    ] {
        let source = json!({
            "versionId": id, "files":["private", "mods/private.jar"],
            "dependencies":{"fabric-loader":"0.17.5","minecraft":"1.21.1"},
            "projectSlug":"private"
        })
        .to_string();
        fs::write(&marker, &source).unwrap();
        assert_eq!(check()["data"]["installerRecord"], status);
        assert_eq!(fs::read_to_string(&marker).unwrap(), source);
    }
    for bad in ["Pack123!", "Pack12345", "", "release1.0"] {
        assert_eq!(
            check_record(root.path(), json!([]), bad)["code"],
            "bad_request"
        );
    }
}

#[test]
fn bad_installer_metadata_never_discards_valid_jar_results() {
    let root = TempDir::new().unwrap();
    let marker = root.path().join(INSTALLER);
    fs::create_dir(root.path().join("mods")).unwrap();
    fs::write(root.path().join("mods/a.jar"), b"ok").unwrap();
    let entries = json!([entry("mods/a.jar", b"ok")]);
    let inspect = || {
        let result = check_record(root.path(), entries.clone(), "Pack1234");
        assert_eq!(
            result["data"],
            json!({"complete":true, "hashedBytes":2,"results":["matched"], "installerRecord":"unavailable"})
        );
    };
    let valid = br#"{"versionId":"Pack1234"}"#;
    for data in [
        b"".as_slice(),
        b"{}",
        br#"["Pack1234"]"#,
        br#"{"versionId":"Pack1234","versionId":"Other123"}"#,
        br#"{"versionId":"Pack1234"}trailing"#,
        b"{\"versionId\":\"Pack1234\",\"extra\":\"\xff\"}",
    ] {
        fs::write(&marker, data).unwrap();
        inspect();
    }
    let mut oversized = valid.to_vec();
    oversized.resize(1024 * 1024 + 1, b' ');
    fs::write(&marker, oversized).unwrap();
    inspect();
    fs::remove_file(&marker).unwrap();
    let other = root.path().join("private");
    fs::write(&other, valid).unwrap();
    symlink(&other, &marker).unwrap();
    inspect();
    fs::remove_file(&marker).unwrap();
    fs::hard_link(&other, &marker).unwrap();
    inspect();
    fs::remove_file(&marker).unwrap();
    mkfifoat(CWD, &marker, Mode::RUSR).unwrap();
    inspect();
    fs::remove_file(&marker).unwrap();
    fs::create_dir(&marker).unwrap();
    inspect();
    assert_eq!(
        check(root.path(), entries)["data"],
        json!({"complete":true, "hashedBytes":2, "results":["matched"]})
    );
}

fn inventory(root: &Path, entries: Value, other: Value) -> Value {
    invoke(
        &serde_json::to_vec(&json!({
            "op":"checkpackjars","root":root,"entries":entries,
            "knownOtherJars":other
        }))
        .unwrap(),
    )
}

#[test]
fn extra_names_are_opt_in_and_leave_hash_results_independent() {
    let root = TempDir::new().unwrap();
    let dir = root.path().join("mods");
    let known = json!([
        "mods/Optional.JAR",
        "mods/Cafe\u{301}.jar",
        "mods/client.jar"
    ]);
    assert_eq!(
        inventory(root.path(), json!([]), known.clone())["data"],
        json!({
            "complete":false,"hashedBytes":0,"results":[],
            "extraJars":{"complete":true,"count":0,"paths":[]}
        })
    );
    assert!(!dir.exists());
    fs::create_dir_all(dir.join("sub")).unwrap();
    for name in [
        "a.jar",
        "sub/deep.jar",
        "optional.jar",
        "CAFÉ.jar",
        "client.jar",
        "disabled.jar.disabled",
        "新.JAR",
        "z.jar",
    ] {
        fs::write(dir.join(name), b"private").unwrap();
    }
    let entries = json!([entry("mods/a.jar", b"private")]);
    let mut legacy = check(root.path(), entries.clone());
    assert!(legacy["data"].get("extraJars").is_none());
    legacy["data"]["extraJars"] =
        json!({"complete":true,"count":2,"paths":["mods/z.jar","mods/新.JAR"]});
    assert_eq!(inventory(root.path(), entries, known), legacy);
}

#[test]
fn uncertain_extra_names_do_not_expose_links_or_produce_a_clean_inventory() {
    let root = TempDir::new().unwrap();
    let dir = root.path().join("mods");
    symlink(root.path(), &dir).unwrap();
    let scan = || inventory(root.path(), json!([]), json!([]));
    assert_eq!(scan()["data"].get("extraJars"), Some(&Value::Null));
    fs::remove_file(&dir).unwrap();
    fs::create_dir(&dir).unwrap();
    fs::write(dir.join("ok.jar"), b"private").unwrap();
    let target = root.path().join("private");
    fs::write(&target, b"secret").unwrap();
    symlink(&target, dir.join("link.jar")).unwrap();
    fs::hard_link(&target, dir.join("hard.jar")).unwrap();
    mkfifoat(CWD, dir.join("pipe.jar"), Mode::RWXU).unwrap();
    fs::create_dir(dir.join("folder.jar")).unwrap();
    for name in [
        ".hidden.jar",
        "unsafe:jar.jar",
        "x\u{202e}.jar",
        " leading.jar",
    ] {
        fs::write(dir.join(name), b"").unwrap();
    }
    #[cfg(target_os = "linux")]
    {
        use std::os::unix::ffi::OsStrExt;
        fs::write(
            dir.join(std::ffi::OsStr::from_bytes(b"private\xff.jar")),
            b"",
        )
        .unwrap();
    }
    assert_eq!(
        scan()["data"],
        json!({"complete":false,"hashedBytes":0,"results":[],
        "extraJars":{"count":1,"paths":["mods/ok.jar"],"complete":false}})
    );
}

#[test]
fn local_aliases_never_advise_about_either_spelling() {
    let root = TempDir::new().unwrap();
    let dir = root.path().join("mods");
    fs::create_dir(&dir).unwrap();
    fs::write(dir.join("É.jar"), b"x").unwrap();
    fs::write(dir.join("main.jar"), b"m").unwrap();
    let checked = json!([entry("mods/main.jar", b"m")]);
    let collision = inventory(
        root.path(),
        checked.clone(),
        json!(["mods/é.jar", "mods/e\u{301}.jar"]),
    );
    assert_eq!(
        collision["data"],
        json!({"complete":true,"hashedBytes":1,"results":["matched"],"extraJars":null})
    );
    if !dir.join("e\u{301}.JAR").exists() {
        fs::write(dir.join("e\u{301}.JAR"), b"y").unwrap();
        assert_eq!(
            inventory(root.path(), checked, json!([]))["data"]["extraJars"],
            json!({"count":0,"complete":false,"paths":[]})
        );
    }
}

#[test]
fn bound_inventory_examples_after_sorting_and_leave_undeclared_bytes_unread() {
    let root = TempDir::new().unwrap();
    let dir = root.path().join("mods");
    fs::create_dir(&dir).unwrap();
    for i in (0..67).rev() {
        fs::File::create(dir.join(format!("z{i:03}.jar")))
            .unwrap()
            .set_len(1024 * 1024)
            .unwrap();
    }
    let report = inventory(root.path(), json!([]), json!([]));
    let paths = (0..30)
        .map(|i| format!("mods/z{i:03}.jar"))
        .collect::<Vec<_>>();
    assert_eq!(
        report["data"],
        json!({"complete":false,"hashedBytes":0,"results":[],"extraJars":{"count":67,"complete":true,"paths":paths}})
    );
}

#[test]
fn extra_plan_is_bounded_and_accepts_only_safe_direct_jar_names() {
    let root = TempDir::new().unwrap();
    let scan = |input| inventory(root.path(), json!([]), input);
    for invalid in [
        Value::Null,
        json!(true),
        json!([{}]),
        json!(["plugins/name.jar"]),
        json!(["mods/../name.jar"]),
        json!(["mods/a\\name.jar"]),
        json!(["mods/.private.jar"]),
        json!(["mods/one\u{200e}.jar"]),
        json!(["mods/secret.txt"]),
        json!(["mods/folder/name.jar"]),
    ] {
        assert_eq!(scan(invalid)["code"], "bad_request");
    }
    let many = |count: usize, n: usize| {
        Value::Array(
            (0..count)
                .map(|i| json!(format!("mods/{i:04}{}.jar", "x".repeat(n))))
                .collect(),
        )
    };
    assert_eq!(scan(many(4096, 0))["ok"], true);
    assert_eq!(scan(many(4097, 0))["code"], "bad_request");
    assert_eq!(scan(many(4096, 140))["code"], "bad_request");
}
