//! Generated ZIPs and the exact byte-stream protocol. No downloads.
use flate2::{Compression, write::DeflateEncoder};
use rawzip::{CompressionMethod, ZipArchiveWriter};
use serde_json::{Value, json};
use sha2::{Digest, Sha512};
use std::io::Write;
use std::process::{Command, Stdio};

const INDEX: &str = "modrinth.index.json";

fn archive(entries: &[(&str, &[u8])], compress: bool) -> Vec<u8> {
    let mut bytes = Vec::new();
    let mut archive = ZipArchiveWriter::new(&mut bytes);
    for (name, content) in entries {
        let mut builder = archive.new_file(name);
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
    let mut worker = Command::new(env!("CARGO_BIN_EXE_platter-modpacks"))
        .arg("compare")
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
        meta["target"]["gameVersion"] = json!("1.20.1");
        rejected(invoke(&meta.to_string(), &pack, &pack));
    }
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
