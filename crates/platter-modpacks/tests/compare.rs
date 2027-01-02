//! Generated ZIPs and the exact byte-stream protocol. No downloads.
use flate2::{Compression, write::DeflateEncoder};
use rawzip::{CompressionMethod, ZipArchiveWriter};
use serde_json::{Value, json};
use sha2::{Digest, Sha512};
use std::io::Write;
use std::process::{Command, Stdio};

#[path = "compare/config.rs"]
mod config;
#[path = "compare/installer.rs"]
mod installer;
#[path = "compare/preview.rs"]
mod preview;
#[path = "compare/required.rs"]
mod required;

const INDEX: &str = "modrinth.index.json";

fn archive(entries: &[(&str, &[u8])], compress: bool) -> Vec<u8> {
    let mut bytes = Vec::new();
    let mut archive = ZipArchiveWriter::new(&mut bytes);
    for (name, content) in entries {
        if name.ends_with('/') {
            archive.new_dir(name).create().unwrap();
            continue;
        }
        let mut builder = archive.new_file(rawzip::path::EntryPath::verbatim(name.as_bytes()));
        if compress {
            builder = builder.compression_method(CompressionMethod::DEFLATE);
        }
        let (mut file, config) = builder.start().unwrap();
        let descriptor = if compress {
            let mut writer = config.wrap(DeflateEncoder::new(&mut file, Compression::fast()));
            writer.write_all(content).unwrap();
            let (encoder, descriptor) = writer.finish().unwrap();
            encoder.finish().unwrap();
            descriptor
        } else {
            let mut writer = config.wrap(&mut file);
            writer.write_all(content).unwrap();
            writer.finish().unwrap().1
        };
        file.finish(descriptor).unwrap();
    }
    archive.finish().unwrap();
    bytes
}

fn pack(index: &Value) -> Vec<u8> {
    archive(
        &[
            (INDEX, index.to_string().as_bytes()),
            ("overrides/ignored.txt", b"not listed"),
        ],
        true,
    )
}

fn index(rows: Value) -> Value {
    json!({"formatVersion":1,"game":"minecraft","name":"Test","versionId":"1.2.0",
        "dependencies":{"minecraft":"1.21.1","fabric-loader":"0.16.4","extra":"test"},
        "files":rows, "other":{"nested":[{"value":false}]}})
}

fn row(path: &str) -> Value {
    json!({"path":path,"fileSize":32,"hashes":{"sha512":"ab".repeat(64)},
        "downloads":["https://example.invalid/never-request.jar"],"extra":{"k":1}})
}

fn header(current: &[u8], target: &[u8]) -> Value {
    let meta = |bytes: &[u8]| {
        json!({"loader":"fabric","gameVersion":"1.21.1",
        "size":bytes.len(), "sha512":format!("{:X}",Sha512::digest(bytes))})
    };
    json!({"current":meta(current),"target":meta(target)})
}

fn invoke(header: &str, current: &[u8], target: &[u8]) -> Value {
    invoke_command("compare", header, current, target)
}

fn invoke_command(command: &str, header: &str, current: &[u8], target: &[u8]) -> Value {
    let mut worker = Command::new(env!("CARGO_BIN_EXE_platter-modpacks"))
        .arg(command)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let mut input = worker.stdin.take().unwrap();
    for bytes in [header.as_bytes(), b"\n", current, target] {
        if let Err(e) = input.write_all(bytes) {
            assert_eq!(e.kind(), std::io::ErrorKind::BrokenPipe);
            break;
        }
    }
    drop(input);
    let out = worker.wait_with_output().unwrap();
    assert!(
        out.status.success() && out.stderr.is_empty(),
        "{:?}",
        String::from_utf8_lossy(&out.stderr)
    );
    serde_json::from_slice(&out.stdout).unwrap()
}

fn compare(current: &[u8], target: &[u8]) -> Value {
    invoke(&header(current, target).to_string(), current, target)
}

fn rejected(response: Value) {
    assert_eq!(response["ok"], false, "{response}");
    assert!(response["data"].is_null());
    assert_eq!(response["code"], "service_unavailable");
    assert!(!response.to_string().contains("example.invalid"));
}

#[test]
fn compares_paths_hashes_sizes_and_server_sides_only() {
    let mut current = index(json!([
        row("gone"),
        row("mods/a.jar"),
        row("名.jar"),
        row("size"),
        row("sha"),
        row("same"),
        row("client")
    ]));
    current["files"][2]["env"] = json!({"server":"optional","client":"unsupported"});
    current["files"][5]["hashes"] = json!({"sha1":"F".repeat(40)});
    current["files"][6]["env"] = json!({"server":"unsupported"});
    let mut target = current.clone();
    target["files"][0] = row("new");
    target["files"][1]["env"] = json!({"server":"optional"});
    target["files"][2]["hashes"]["sha512"] = json!("fe".repeat(64));
    target["files"][3]["fileSize"] = json!(45);
    target["files"][4]["hashes"]["sha512"] = json!("AB".repeat(64));
    target["files"][5]["hashes"] = json!({"sha1":"f".repeat(40),"sha512":"f".repeat(128)});
    target["files"][6]["fileSize"] = json!(123456);
    let plain = archive(&[(INDEX, current.to_string().as_bytes())], false);
    assert_eq!(
        compare(&plain, &pack(&target)),
        json!({"ok":true,"data":{
            "current":{"required":5,"optional":1,"bytes":192},
            "target":{"required":4,"optional":2,"bytes":205},
            "added":{"paths":["new"],"count":1},
            "removed":{"paths":["gone"],"count":1},
            "changed":{"paths":["mods/a.jar","size","名.jar"],"count":3},
            "unchanged":2
        }})
    );
}

#[test]
fn requires_exact_loader_and_game_metadata() {
    for (loader, dependency) in [
        ("quilt", "quilt-loader"),
        ("fabric", "fabric-loader"),
        ("forge", "forge"),
        ("neoforge", "neoforge"),
    ] {
        let mut doc = index(json!([]));
        doc["dependencies"] = json!({"minecraft":"1.21.1",dependency:"1.0"});
        let pack = pack(&doc);
        let mut meta = header(&pack, &pack);
        meta["current"]["loader"] = json!(loader);
        meta["target"]["loader"] = json!(loader);
        assert_eq!(invoke(&meta.to_string(), &pack, &pack)["ok"], true);
        meta["includeOverrides"] = json!(true);
        assert_eq!(
            invoke(&meta.to_string(), &pack, &pack)["data"]["loaderVersions"],
            json!({"current":"1.0","target":"1.0"})
        );
        meta["target"]["gameVersion"] = json!("1.20.1");
        rejected(invoke(&meta.to_string(), &pack, &pack));
    }
}

fn neo_pack(game: &str, version: &str) -> (Value, Vec<u8>) {
    let mut doc = index(json!([row("mods/test.jar")]));
    doc["dependencies"] = json!({"minecraft":game,"neoforge":version});
    let bytes = pack(&doc);
    let mut meta = header(&bytes, b"")["current"].take();
    meta["loader"] = json!("neoforge");
    meta["gameVersion"] = json!(game);
    (meta, bytes)
}

#[test]
fn accepts_matching_neoforge_builds_and_the_legacy_forge_artifact() {
    for (game, version) in [
        ("1.20.1", "47.1.106"),
        ("1.20.4", "20.4.253"),
        ("1.21", "21.0.0-beta"),
        ("1.21.1", "21.1.268"),
        ("26.1", "26.1.0.19-beta"),
        ("26.1.2", "26.1.2.59-beta"),
        ("26.4.1", "26.4.1.5-beta"),
    ] {
        let (meta, bytes) = neo_pack(game, version);
        for command in ["preview", "required-jars"] {
            let result = invoke_command(command, &meta.to_string(), &bytes, b"");
            assert_eq!(result["data"]["loaderVersion"], version, "{result}");
        }
        let pair = json!({"current":meta,"target":meta,"includeOverrides":true});
        let result = invoke(&pair.to_string(), &bytes, &bytes);
        assert_eq!(
            result["data"]["loaderVersions"]["target"], version,
            "{result}"
        );
    }
}

#[test]
fn binds_neoforge_mismatches_to_the_verified_archive_only() {
    for (game, wrong, valid) in [
        ("1.21.1", "21.4.161", "21.1.268"),
        ("1.21.1", "26.4.1.5-beta", "21.1.268"),
        ("26.1.1", "26.1.2.59-beta", "26.1.1.0-beta"),
        ("26.4", "26.4.1.5-beta", "26.4.0.34-beta"),
    ] {
        let (bad, bytes) = neo_pack(game, wrong);
        let (good, valid_bytes) = neo_pack(game, valid);
        let mismatch = |result: Value, side: &str| {
            assert_eq!(result["incompatibleArchive"], side, "{result}");
            assert_eq!(result["packCheck"], "index");
            assert!(result["message"].as_str().unwrap().contains("NeoForge"));
            assert!(!result.to_string().contains(wrong));
            rejected(result);
        };
        for command in ["preview", "required-jars"] {
            mismatch(
                invoke_command(command, &bad.to_string(), &bytes, b""),
                "single",
            );
        }
        let pair = json!({"current":bad,"target":good});
        // A failure on the first archive cannot implicate the unread target.
        mismatch(invoke(&pair.to_string(), &bytes, b""), "current");
        let pair = json!({"current":good,"target":bad,"includeOverrides":true});
        mismatch(invoke(&pair.to_string(), &valid_bytes, &bytes), "target");
    }
}

#[test]
fn distinguishes_unsupported_neoforge_and_unverified_archives_from_a_proven_mismatch() {
    let (meta, bytes) = neo_pack("26.1", "26.1.0.0-alpha.15+pre-3");
    let unsupported = invoke_command("preview", &meta.to_string(), &bytes, b"");
    assert!(unsupported.get("incompatibleArchive").is_none());
    rejected(unsupported);
    let (mut meta, bytes) = neo_pack("1.21.1", "21.4.161");
    meta["sha512"] = json!("0".repeat(128));
    let invalid = invoke_command("required-jars", &meta.to_string(), &bytes, b"");
    assert!(invalid.get("incompatibleArchive").is_none());
    assert_eq!(invalid["packCheck"], "integrity");
    rejected(invalid);
}

#[test]
fn rejects_bad_shapes_untrusted_paths_and_ambiguous_files() {
    let good = pack(&index(json!([row("good")])));
    for (field, value) in [
        ("/game", json!("another")),
        ("/formatVersion", json!(2)),
        (
            "/dependencies",
            json!({"minecraft":"1.21.1","fabric-loader":"x","forge":"y"}),
        ),
        ("/dependencies", json!({"minecraft":"1.21.1"})),
        ("/dependencies", json!({"minecraft":"1.21.1","forge":"1"})),
        ("/files/0/hashes", json!({"sha1":"bad"})),
        ("/files/0/hashes", json!({"sha1":"a".repeat(40)})),
        ("/files/0/hashes", json!({"sha512":"b".repeat(127)})),
        ("/files/0/fileSize", json!(-1)),
        ("/files/0/fileSize", json!(1_u64 << 53)),
        ("/files", json!([row("a"), row("a")])),
        ("/files", json!([row("a/b"), row("a")])),
        (
            "/files",
            json!([{"path":"a","env":{"server":"both"},"fileSize":1,"hashes":{"sha1":"f".repeat(40)}}]),
        ),
    ] {
        let mut doc = index(json!([row("good")]));
        *doc.pointer_mut(field).unwrap() = value;
        rejected(compare(&good, &pack(&doc)));
    }
    for side in ["required", "optional", "unsupported"] {
        let mut malformed = row("good");
        malformed["env"] = json!({"server": {side: null}});
        rejected(compare(&good, &pack(&index(json!([malformed])))));
    }
    for path in [
        "",
        ".",
        "..",
        "a/.",
        "/abs",
        "C:/file",
        "a/b/../x",
        "a//b",
        "a\\b",
        "a/",
        "m\nx",
        "m\u{202E}x",
        &"🪨".repeat(513),
    ] {
        rejected(compare(&good, &pack(&index(json!([row(path)])))));
    }
}

#[test]
fn rejects_wrong_digest_lengths_corrupt_archives_and_incomplete_frames() {
    let document = index(json!([row("a.jar")])).to_string();
    let good = archive(&[(INDEX, document.as_bytes())], false);
    let meta = header(&good, &good);
    for path in ["current", "target"] {
        let mut wrong = meta.clone();
        wrong[path]["sha512"] = json!("0".repeat(128));
        rejected(invoke(&wrong.to_string(), &good, &good));
        for (field, value) in [
            ("sha512", json!("a".repeat(127))),
            ("size", json!(268435457)),
            ("size", json!(0)),
            ("loader", json!("Fabric")),
            ("loader", json!("paper")),
            ("size", json!(0.5)),
        ] {
            let mut bad = meta.clone();
            bad[path][field] = value;
            assert_eq!(
                invoke(&bad.to_string(), &good, &good)["code"],
                "bad_request"
            );
        }
    }
    rejected(invoke(&meta.to_string(), &good, &good[..good.len() - 1]));
    assert_eq!(
        invoke(&meta.to_string(), &good, &[&good[..], b"extra"].concat())["code"],
        "bad_request"
    );
    for line in [
        "",
        &" ".repeat(4096),
        &meta.to_string().replacen('{', "{\"current\":{},", 1),
    ] {
        assert_eq!(invoke(line, &good, &good)["code"], "bad_request");
    }
    let mut corrupt = good.clone();
    let position = corrupt.windows(5).position(|s| s == b"a.jar").unwrap();
    corrupt[position] = b'b'; // valid JSON, recomputed archive digest, bad inner CRC
    let mut local_name = good.clone();
    local_name[30] = b'x';
    let mut encrypted = good.clone();
    let directory = encrypted
        .windows(4)
        .position(|s| s == b"PK\x01\x02")
        .unwrap();
    encrypted[directory + 8] |= 1;
    let mut many = good.clone();
    let eocd = many.len() - 22;
    many[eocd + 8..eocd + 12].copy_from_slice(&[1, 65, 1, 65]);
    for bad in [
        b"not a zip".to_vec(),
        good[..good.len() - 2].to_vec(),
        corrupt,
        local_name,
        encrypted,
        many,
        archive(
            &[(INDEX, document.as_bytes()), (INDEX, document.as_bytes())],
            true,
        ),
        archive(
            &[("overrides/modrinth.index.json", document.as_bytes())],
            true,
        ),
        archive(&[(INDEX, b"{}")], false),
        archive(&[(INDEX, b"null")], true),
    ] {
        rejected(compare(&good, &bad));
    }
}

#[test]
fn checks_streamed_zip64_indexes_with_ordinary_central_sizes() {
    // A non-seekable writer (e.g. Python zipfile with force_zip64=True)
    // reserves both local sizes before it knows the final, small lengths.
    let document = index(json!([row("mods/leaf.jar")])).to_string();
    for compress in [false, true] {
        let original = archive(&[(INDEX, document.as_bytes())], compress);
        let central = original
            .windows(4)
            .position(|w| w == b"PK\x01\x02")
            .unwrap();
        assert_eq!(&original[central - 16..central - 12], b"PK\x07\x08");
        let name_end = 30 + INDEX.len();
        assert_eq!(&original[28..30], &[0, 0]);
        for signed in [false, true] {
            let mut mixed = original[..name_end].to_vec();
            mixed[4..6].copy_from_slice(&45u16.to_le_bytes());
            mixed[18..26].fill(0xff);
            mixed[28..30].copy_from_slice(&20u16.to_le_bytes());
            mixed.extend_from_slice(&[1, 0, 16, 0]);
            mixed.extend_from_slice(&[0; 16]);
            mixed.extend_from_slice(&original[name_end..central - 16]);
            if signed {
                mixed.extend_from_slice(b"PK\x07\x08");
            }
            let crc = mixed.len();
            mixed.extend_from_slice(&original[central - 12..central - 4]);
            mixed.extend_from_slice(&[0; 4]);
            mixed.extend_from_slice(&original[central - 4..central]);
            mixed.extend_from_slice(&[0; 4]);
            let directory = mixed.len();
            mixed.extend_from_slice(&original[central..]);
            mixed[directory + 6..directory + 8].copy_from_slice(&45u16.to_le_bytes());
            let offset = mixed.len() - 6;
            mixed[offset..offset + 4].copy_from_slice(&(directory as u32).to_le_bytes());
            assert_eq!(compare(&original, &mixed)["data"]["unchanged"], 1);
            for field in [
                name_end + 4,
                crc,
                crc + 4,
                crc + 8,
                crc + 12,
                crc + 16,
                offset,
            ] {
                let mut bad = mixed.clone();
                bad[field] ^= 1;
                rejected(compare(&original, &bad));
            }
        }
    }
}

#[test]
fn exact_index_limit_and_sparse_or_false_size_claims_are_bounded() {
    let mut doc = index(json!([])).to_string();
    doc.extend(std::iter::repeat_n(' ', 4 * 1024 * 1024 - doc.len()));
    let good = archive(&[(INDEX, doc.as_bytes())], true);
    assert_eq!(compare(&good, &good)["ok"], true);
    doc.push(' ');
    let mut oversized = archive(&[(INDEX, doc.as_bytes())], true);
    rejected(compare(&good, &oversized));
    let directory = oversized
        .windows(4)
        .position(|s| s == b"PK\x01\x02")
        .unwrap();
    oversized[directory + 24..directory + 28].copy_from_slice(&256u32.to_le_bytes());
    rejected(compare(&good, &oversized));
}

#[test]
fn caps_rows_and_samples_in_path_order_before_emitting() {
    let mut rows = (0..4096)
        .rev()
        .map(|n| row(&format!("mods/{n:04}.jar")))
        .collect::<Vec<_>>();
    let current = pack(&index(json!([])));
    let full = pack(&index(json!(rows)));
    let response = compare(&current, &full);
    assert_eq!(response["ok"], true, "{response}");
    let added = &response["data"]["added"];
    assert_eq!(added["count"], 4096);
    assert_eq!(added["paths"].as_array().unwrap().len(), 30);
    assert_eq!(added["paths"][0], "mods/0000.jar");
    assert_eq!(added["paths"][29], "mods/0029.jar");
    rows.push(row("extra"));
    rejected(compare(&current, &pack(&index(json!(rows)))));
    let mut excluded = row("extra");
    excluded["env"] = json!({"server":"unsupported"});
    rows[4096] = excluded;
    assert_eq!(
        compare(&current, &pack(&index(json!(rows))))["data"]["added"]["count"],
        4096
    );
    let mut huge = row("big");
    huge["fileSize"] = json!((1_u64 << 53) - 1);
    rejected(compare(&current, &pack(&index(json!([huge, row("more")])))));
}

fn extended(current: &[u8], target: &[u8]) -> Value {
    let mut meta = header(current, target);
    meta["includeOverrides"] = json!(true);
    invoke(&meta.to_string(), current, target)
}

#[test]
fn effective_server_files_are_separate_from_indexed_files() {
    let first = index(json!([row("config/same")]));
    let mut last = first.clone();
    last["dependencies"]["fabric-loader"] = json!("0.17.0+test");
    let current = archive(
        &[
            (INDEX, first.to_string().as_bytes()),
            ("overrides/", b""),
            ("overrides/config/", b""),
            ("overrides/config/same", b"not effective"),
            ("server-overrides/config/same", b"same"),
            ("overrides/scripts/tool", b"abcd"),
            ("overrides/old", b"gone"),
            ("client-overrides/client", b"skip me"),
        ],
        false,
    );
    let target = archive(
        &[
            ("server-overrides/config/same", b"same"),
            ("overrides/config/same", b"masked"),
            ("server-overrides/scripts/tool", b"abce"),
            ("server-overrides/runtime/新", b"new"),
            ("overrides/empty", b""),
            (INDEX, last.to_string().as_bytes()),
        ],
        true,
    );
    let legacy = compare(&current, &target);
    let mut expected = legacy.clone();
    expected["data"]["reusedJars"] = json!({"count":0,"paths":[]});
    expected["data"]["serverProperties"] = Value::Null;
    expected["data"]["loaderVersions"] = json!({"current":"0.16.4","target":"0.17.0+test"});
    expected["data"]["overrides"] = json!({
        "current":{"count":3,"bytes":12}, "target":{"count":4,"bytes":11},
        "added":{"count":2,"paths":["empty","runtime/新"]},
        "removed":{"count":1,"paths":["old"]},
        "changed":{"count":1,"paths":["scripts/tool"]},
        "unchanged":1
    });
    assert_eq!(legacy["data"]["unchanged"], 1);
    assert!(legacy["data"].get("overrides").is_none());
    assert_eq!(extended(&current, &target), expected);

    let mut meta = header(&current, &target);
    meta["includeOverrides"] = json!(false);
    assert_eq!(invoke(&meta.to_string(), &current, &target), legacy);
    meta["includeOverrides"] = json!("true");
    assert_eq!(
        invoke(&meta.to_string(), &current, &target)["code"],
        "bad_request"
    );
}

#[test]
fn distinguishes_known_empty_from_unknown_and_keeps_loader_binding() {
    let mut doc = index(json!([]));
    let empty = archive(
        &[
            (INDEX, doc.to_string().as_bytes()),
            ("client-overrides/config/client", b"ignored"),
            ("server-overrides/empty/", b""),
            ("elsewhere/overrides/a", b"ignored"),
        ],
        true,
    );
    for value in ["latest", "https://example.invalid/1.0", &"4".repeat(129)] {
        doc["dependencies"]["fabric-loader"] = json!(value);
        let other = archive(&[(INDEX, doc.to_string().as_bytes())], false);
        let result = extended(&empty, &other);
        assert_eq!(
            result["data"]["loaderVersions"],
            json!({"current":"0.16.4","target":null})
        );
        let overrides = &result["data"]["overrides"];
        assert_eq!(overrides["current"], json!({"count":0,"bytes":0}));
        assert_eq!(overrides["current"], overrides["target"]);
        assert_eq!(overrides["changed"]["count"], 0);
    }
    for bad in [
        json!("1.0\n"),
        json!(null),
        json!(" "),
        json!({"unexpected":"1.0"}),
    ] {
        doc["dependencies"]["fabric-loader"] = bad;
        rejected(extended(&empty, &pack(&doc)));
    }
    let mut meta = header(&empty, &empty);
    meta["includeOverrides"] = json!(true);
    meta["target"]["sha512"] = json!("a".repeat(128));
    rejected(invoke(&meta.to_string(), &empty, &empty));
}

fn unavailable(zip: &[u8]) {
    let good = pack(&index(json!([row("indexed")])));
    let result = extended(&good, zip);
    assert_eq!(result["ok"], true, "{result}");
    assert_eq!(result["data"]["unchanged"], 1);
    assert_eq!(result["data"]["loaderVersions"]["target"], "0.16.4");
    assert_eq!(result["data"].get("overrides"), Some(&Value::Null));
}

#[test]
fn one_unsafe_or_ambiguous_override_invalidates_only_the_optional_result() {
    let doc = index(json!([row("indexed")])).to_string();
    let index = (INDEX, doc.as_bytes());
    for path in [
        "/abs",
        "C:/x",
        "a//b",
        "a/.",
        "a/..",
        "a/../b",
        "a\\b",
        "b\nx",
        "a\u{202e}xyz",
        " x",
        &"字".repeat(513),
        "indexed/child",
    ] {
        unavailable(&archive(
            &[index, (&format!("server-overrides/{path}"), b"x")],
            false,
        ));
    }
    for pair in [
        ["overrides/a", "overrides/a"],
        ["server-overrides/a", "server-overrides/a"],
        ["overrides/a/b", "server-overrides/a"],
        ["overrides/a", "overrides/a/"],
        ["server-overrides/a/b/", "overrides/a"],
    ] {
        unavailable(&archive(&[index, (pair[0], b"x"), (pair[1], b"y")], false));
    }
}

#[test]
fn checks_override_streams_and_zip_metadata_even_if_archive_digest_matches() {
    let doc = index(json!([row("indexed")])).to_string();
    let zip = archive(
        &[
            (INDEX, doc.as_bytes()),
            ("overrides/example", b"private bytes"),
        ],
        true,
    );
    let offset = |sig: &[u8]| zip.windows(sig.len()).rposition(|w| w == sig).unwrap();
    let cd = offset(b"PK\x01\x02");
    let descriptor = offset(b"PK\x07\x08");
    let local = offset(b"PK\x03\x04");
    let mut link = zip.clone();
    link[cd + 38..cd + 42].copy_from_slice(&(0o120777_u32 << 16).to_le_bytes());
    unavailable(&link);
    for at in [cd + 8, cd + 10, descriptor + 4, local + 30] {
        let mut bad = zip.clone();
        bad[at] ^= 1;
        unavailable(&bad);
    }
    let mut bad_crc = zip.clone();
    bad_crc[cd + 16] ^= 1;
    bad_crc[descriptor + 4] ^= 1;
    unavailable(&bad_crc);
    for size in [1_u32, 14, 256 * 1024 * 1024 + 1] {
        let mut claim = zip.clone();
        claim[cd + 24..cd + 28].copy_from_slice(&size.to_le_bytes());
        claim[descriptor + 12..descriptor + 16].copy_from_slice(&size.to_le_bytes());
        unavailable(&claim);
    }
}

#[test]
fn bounds_override_work_before_precedence_and_samples_after_sorting() {
    let doc = index(json!([row("indexed")])).to_string();
    let mut entries = vec![(INDEX, doc.as_bytes())];
    let empty = archive(&entries, false);
    let names = (0..4096)
        .rev()
        .map(|n| format!("overrides/world/{n:04}"))
        .collect::<Vec<_>>();
    entries.extend(names.iter().map(|s| (s.as_str(), b"x".as_slice())));
    let full = archive(&entries, false);
    let result = extended(&empty, &full);
    let diff = &result["data"]["overrides"];
    assert_eq!(diff["target"], json!({"count":4096,"bytes":4096}));
    assert_eq!(diff["added"]["count"], 4096);
    let paths = diff["added"]["paths"].as_array().unwrap();
    assert_eq!(paths.len(), 30);
    assert_eq!(paths[0], "world/0000");
    assert_eq!(paths[29], "world/0029");
    // Even a replacement of an existing file counts toward raw work.
    entries.push(("server-overrides/world/0000", b"x"));
    unavailable(&archive(&entries, false));
}

#[test]
fn hashes_complete_streams_and_rejects_trailing_deflate_bytes() {
    let doc = index(json!([row("indexed")])).to_string();
    let make = |bytes: &[u8], compress| {
        archive(
            &[(INDEX, doc.as_bytes()), ("overrides/data", bytes)],
            compress,
        )
    };
    let mut bytes = (0u32..40000).flat_map(u32::to_le_bytes).collect::<Vec<_>>();
    let stored = make(&bytes, false);
    let mut compressed = make(&bytes, true);
    assert_eq!(
        extended(&stored, &compressed)["data"]["overrides"]["unchanged"],
        1
    );
    *bytes.last_mut().unwrap() ^= 1;
    assert_eq!(
        extended(&stored, &make(&bytes, true))["data"]["overrides"]["changed"]["count"],
        1
    );

    // Make the descriptor, central directory and offsets agree with one
    // extra compressed byte. Only checking decoded length and CRC misses it.
    let offset = compressed.len() - 6;
    let central = u32::from_le_bytes(compressed[offset..offset + 4].try_into().unwrap()) as usize;
    let member = compressed
        .windows(4)
        .rposition(|w| w == b"PK\x01\x02")
        .unwrap();
    let descriptor = central - 16;
    assert_eq!(&compressed[descriptor..descriptor + 4], b"PK\x07\x08");
    for at in [descriptor + 8, member + 20, offset] {
        let before = u32::from_le_bytes(compressed[at..at + 4].try_into().unwrap());
        compressed[at..at + 4].copy_from_slice(&(before + 1).to_le_bytes());
    }
    compressed.insert(descriptor, 0x55);
    unavailable(&compressed);
}
