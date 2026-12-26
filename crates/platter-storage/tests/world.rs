#![cfg(any(target_os = "linux", target_os = "macos"))]
// Synthetic NBT only. No game assets, credentials or world files.
use flate2::{Compression, write::GzEncoder};
use rustix::fs::{CWD, Mode, mkfifoat};
use serde_json::{Value, json};
use std::fs;
use std::io::Write;
use std::os::unix::fs::symlink;
use std::path::Path;
use std::process::{Command, Stdio};
use tempfile::TempDir;

fn invoke(input: Value) -> Value {
    let mut child = Command::new(env!("CARGO_BIN_EXE_platter-storage"))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    child
        .stdin
        .take()
        .unwrap()
        .write_all(&serde_json::to_vec(&input).unwrap())
        .unwrap();
    let reply = child.wait_with_output().unwrap();
    assert!(reply.status.success() && reply.stderr.is_empty());
    assert!(reply.stdout.len() < 256);
    let text = String::from_utf8(reply.stdout).unwrap();
    assert!(!text.contains("private") && !text.contains("/"));
    serde_json::from_str(&text).unwrap()
}
fn read(root: &Path, level: &str, rewrite: bool) -> Value {
    let reply =
        invoke(json!({"op":"worldVersion","root":root,"level":level,"overrideProperties":rewrite}));
    assert_eq!(reply["ok"], true, "{reply}");
    reply["data"].clone()
}
fn gzip(data: &[u8]) -> Vec<u8> {
    let mut zip = GzEncoder::new(Vec::new(), Compression::fast());
    zip.write_all(data).unwrap();
    zip.finish().unwrap()
}
fn text(s: &str) -> Vec<u8> {
    [(s.len() as u16).to_be_bytes().as_slice(), s.as_bytes()].concat()
}
fn tag(kind: u8, name: &str, value: &[u8]) -> Vec<u8> {
    [&[kind][..], &text(name), value].concat()
}
fn int(name: &str, n: i32) -> Vec<u8> {
    tag(3, name, &n.to_be_bytes())
}
fn compound(name: &str, fields: Vec<Vec<u8>>) -> Vec<u8> {
    let mut payload = fields.concat();
    payload.push(0);
    tag(10, name, &payload)
}
fn level(name: &str, id: i32) -> Vec<u8> {
    compound(
        "",
        vec![compound(
            "Data",
            vec![
                int("DataVersion", id),
                compound(
                    "Version",
                    vec![
                        tag(8, "Name", &text(name)),
                        int("Id", id),
                        tag(1, "Snapshot", &[0]),
                        tag(8, "Series", &text("main")),
                    ],
                ),
                tag(8, "LevelName", &text("private")),
                compound(
                    "Player",
                    vec![
                        int("DataVersion", 1),
                        compound("Version", vec![tag(8, "Name", &text("9.9"))]),
                    ],
                ),
            ],
        )],
    )
}
fn status(name: &str) -> Value {
    json!({"status":name})
}
fn known() -> Value {
    json!({"status":"known","version":"1.21.4","dataVersion":4189})
}
fn setup() -> TempDir {
    let root = tempfile::tempdir().unwrap();
    fs::create_dir(root.path().join("world")).unwrap();
    fs::write(
        root.path().join("world/level.dat"),
        gzip(&level("1.21.4", 4189)),
    )
    .unwrap();
    root
}

#[test]
fn world_read_only_configured_primary_save() {
    let root = setup();
    let path = root.path();
    let props = path.join("server.properties");
    let expected = fs::read(path.join("world/level.dat")).unwrap();
    assert_eq!(read(path, "world", true), known());
    fs::write(
        &props,
        b"# example\r\nlevel-name : world\r\nrcon.password=private\r\n",
    )
    .unwrap();
    assert_eq!(read(path, "world", true), known());
    assert_eq!(read(path, "Other", true), status("ambiguous"));
    assert_eq!(read(path, "Other", false), known());
    fs::write(&props, "level-name=Family World").unwrap();
    fs::create_dir(path.join("Family World")).unwrap();
    let newer = gzip(&level("26.1", 5000));
    fs::write(path.join("Family World/level.dat"), &newer).unwrap();
    assert_eq!(
        read(path, "world", false),
        json!({"status":"known","version":"26.1","dataVersion":5000})
    );
    assert_eq!(read(path, "world", true), status("ambiguous"));
    assert_eq!(fs::read(path.join("world/level.dat")).unwrap(), expected);
    fs::remove_file(&props).unwrap();
    assert_eq!(read(path, "Missing", true), status("missing"));
    assert!(!path.join("Missing").exists());
    fs::rename(
        path.join("world/level.dat"),
        path.join("world/level.dat_old"),
    )
    .unwrap();
    for sibling in ["world/DIM1", "world/DIM-1", "world_nether", "world_the_end"] {
        fs::create_dir(path.join(sibling)).unwrap();
        fs::write(path.join(sibling).join("level.dat"), &newer).unwrap();
    }
    assert_eq!(read(path, "world", true), status("missing"));
}

#[test]
fn world_ambiguous_properties_and_unsafe_names_do_not_select_files() {
    let root = setup();
    let path = root.path();
    for name in [
        "",
        ".",
        "..",
        ".hidden",
        "/world",
        "sub/world",
        "world/..",
        "world\\x",
        " world",
        "world ",
        "world.",
        "x\0y",
        &"x".repeat(65),
    ] {
        assert_eq!(read(path, name, true), status("ambiguous"));
    }
    for prop in [
        "level-name=world\nlevel-name=world",
        "level-name=../world",
        "level-name=",
        "level-name= world ",
        r"level-name=worl\u0064",
        r"level\u002dname=world",
        "key=value\\\nlevel-name=world",
        "other=x\rlevel-name=world",
        "\u{feff}level-name=world",
        "level-name=\0world",
    ] {
        fs::write(path.join("server.properties"), prop).unwrap();
        for rewrite in [true, false] {
            assert_eq!(
                read(path, "world", rewrite),
                status("ambiguous"),
                "{prop:?}"
            );
        }
    }
}
#[test]
fn world_links_wrong_parent_and_non_regular_files_are_unavailable() {
    let root = setup();
    let path = root.path();
    let target = path.join("world/level.dat");
    let expect = status("unavailable");
    symlink(path.join("world"), path.join("alias")).unwrap();
    assert_eq!(read(path, "alias", true), expect);
    let external = tempfile::tempdir().unwrap();
    symlink(path, external.path().join("server")).unwrap();
    assert_eq!(read(&external.path().join("server"), "world", true), expect);
    symlink(&target, path.join("server.properties")).unwrap();
    assert_eq!(read(path, "world", true), expect);
    fs::remove_file(path.join("server.properties")).unwrap();
    fs::hard_link(&target, path.join("copy")).unwrap();
    assert_eq!(read(path, "world", true), expect);
    fs::remove_file(&target).unwrap();
    symlink(path.join("copy"), &target).unwrap();
    assert_eq!(read(path, "world", true), expect);
    fs::remove_file(&target).unwrap();
    mkfifoat(CWD, &target, Mode::RUSR | Mode::WUSR).unwrap();
    assert_eq!(read(path, "world", true), expect);
}
#[test]
fn world_requires_one_complete_checked_gzip_member_and_bounded_files() {
    let root = setup();
    let path = root.path();
    let target = path.join("world/level.dat");
    let expected = status("unavailable");
    let nbt = level("1.21.4", 4189);
    let valid = gzip(&nbt);
    let mut crc = valid.clone();
    crc[valid.len() - 8] ^= 1;
    for bad in [
        vec![],
        nbt.clone(),
        crc,
        valid[..valid.len() - 2].to_vec(),
        [valid.clone(), valid.clone()].concat(),
        [valid.clone(), vec![42]].concat(),
        gzip(&nbt[..nbt.len() - 1]),
        gzip(&[nbt, vec![0]].concat()),
    ] {
        fs::write(&target, bad).unwrap();
        assert_eq!(read(path, "world", true), expected);
    }
    fs::File::create(&target)
        .unwrap()
        .set_len(2 * 1024 * 1024 + 1)
        .unwrap();
    assert_eq!(read(path, "world", true), expected);
    fs::write(&target, valid).unwrap();
    fs::File::create(path.join("server.properties"))
        .unwrap()
        .set_len(256 * 1024 + 1)
        .unwrap();
    assert_eq!(read(path, "world", true), expected);
}

#[test]
fn world_version_only_from_consistent_primary_fields() {
    let root = setup();
    let path = root.path();
    let save = path.join("world/level.dat");
    let inspect = |nbt: Vec<u8>| {
        fs::write(&save, gzip(&nbt)).unwrap();
        read(path, "world", true)
    };
    let version = |fields| compound("Version", fields);
    let primary = |fields| compound("", vec![compound("Data", fields)]);
    let info = |mut fields: Vec<Vec<u8>>| {
        fields.push(tag(8, "Name", &text("1.21.4")));
        fields.push(int("Id", 4189));
        version(fields)
    };
    // Compound order does not matter. A decoy at the wrong level is ignored.
    assert_eq!(
        inspect(primary(vec![
            info(vec![tag(1, "Snapshot", &[0])]),
            int("DataVersion", 4189),
            compound("Player", vec![info(vec![tag(1, "Snapshot", &[1])])]),
        ])),
        known()
    );
    for nbt in [
        primary(vec![]),
        primary(vec![int("DataVersion", 4189)]),
        primary(vec![int("DataVersion", 4189), info(vec![])]),
        primary(vec![
            int("DataVersion", 4189),
            info(vec![tag(1, "Snapshot", &[1])]),
        ]),
        primary(vec![
            int("DataVersion", 4189),
            info(vec![
                tag(1, "Snapshot", &[0]),
                tag(8, "Series", &text("other")),
            ]),
        ]),
        primary(vec![
            int("DataVersion", 4189),
            compound("Player", vec![info(vec![tag(1, "Snapshot", &[0])])]),
        ]),
        level("1.21-pre1", 4189),
        level("25w01a", 4189),
        level("1.21-private", 4189),
        level("1.02", 4189),
        level("1.2.3.4", 4189),
    ] {
        assert_eq!(inspect(nbt), status("unsupported"));
    }
    for nbt in [
        primary(vec![
            int("DataVersion", 4188),
            info(vec![tag(1, "Snapshot", &[0])]),
        ]),
        primary(vec![
            int("DataVersion", 4189),
            info(vec![tag(1, "Snapshot", &[0]), int("Id", 4189)]),
        ]),
        primary(vec![
            int("DataVersion", 4189),
            info(vec![tag(1, "Snapshot", &[0])]),
            int("DataVersion", 4189),
        ]),
        primary(vec![
            int("DataVersion", 4189),
            info(vec![tag(1, "Snapshot", &[2])]),
        ]),
        primary(vec![tag(8, "DataVersion", &text("4189"))]),
        primary(vec![
            int("DataVersion", 4189),
            info(vec![int("Snapshot", 0)]),
        ]),
        compound("", vec![compound("Data", vec![]), compound("Data", vec![])]),
        level("1.21.4", 0),
        level("1.21.4", -1),
    ] {
        assert_eq!(inspect(nbt), status("unavailable"));
    }
}

#[test]
fn world_skip_all_nbt_payload_types_without_trusting_declared_lengths() {
    let root = setup();
    let inspect = |extra: &[u8]| {
        let mut nbt = level("1.21.4", 4189);
        nbt.truncate(nbt.len() - 2); // before Data ends
        nbt.extend_from_slice(extra);
        nbt.extend_from_slice(&[0, 0]);
        fs::write(root.path().join("world/level.dat"), gzip(&nbt)).unwrap();
        read(root.path(), "world", true)
    };
    let mut payload = vec![];
    for (i, len) in [1, 2, 4, 8, 4, 8].into_iter().enumerate() {
        payload.extend(tag(1 + i as u8, &format!("number{i}"), &vec![0; len]));
    }
    for (kind, len) in [(7, 1), (11, 4), (12, 8)] {
        let mut array = 2i32.to_be_bytes().to_vec();
        array.resize(4 + 2 * len, 0);
        payload.extend(tag(kind, &format!("array{kind}"), &array));
    }
    payload.extend(tag(8, "saved", &text("private")));
    payload.extend(tag(9, "empty", &[0, 0, 0, 0, 0]));
    payload.extend(tag(9, "compounds", &[10, 0, 0, 0, 2, 0, 0]));
    payload.extend(tag(
        9,
        "nested",
        &[9, 0, 0, 0, 1, 3, 0, 0, 0, 1, 0, 0, 0, 42],
    ));
    assert_eq!(inspect(&payload), known());
    for bad in [
        tag(7, "bad", &(-1i32).to_be_bytes()),
        tag(12, "bad", &i32::MAX.to_be_bytes()),
        tag(13, "bad", &[]),
        tag(9, "bad", &[10, 255, 255, 255, 255]),
        tag(9, "bad", &[0, 0, 0, 0, 1]),
        tag(9, "bad", &[1, 0, 4, 0, 1]),
        tag(9, "bad", &[13, 0, 0, 0, 0]),
        tag(8, "bad", &[255, 255]),
        tag(1, &"x".repeat(1025), &[0]),
        [tag(1, "x", &[0]), vec![3, 0, 2, 0xc1, 0x84]].concat(),
    ] {
        assert_eq!(inspect(&bad), status("unavailable"));
    }
    let nested = (0..65).fold(vec![], |v, _| compound("child", vec![v]));
    assert_eq!(inspect(&nested), status("unavailable"));
}
