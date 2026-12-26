//! Only generated indexes and marker bytes. No game files or downloads.
use super::{INDEX, archive, compare, header, index, invoke_command, pack, rejected, row};
use serde_json::{Value, json};

fn request(metadata: &str, bytes: &[u8]) -> Value {
    invoke_command("required-jars", metadata, bytes, b"")
}

fn plan(bytes: &[u8]) -> Value {
    request(&header(bytes, b"")["current"].to_string(), bytes)
}

#[test]
fn only_direct_required_mods_with_sha512_are_scheduled() {
    let mut rows = json!([
        row("mods/名.JAR"),
        row("mods/alpha.jar"),
        row("mods/optional.jar"),
        row("mods/client.jar"),
        row("plugins/a.jar"),
        row("mods/old/b.jar"),
        row("config/data"),
        row("mods/a.jar.disabled"),
        row("mods/replaced.jar"),
        row("mods/shared.jar")
    ]);
    rows[0]["fileSize"] = json!(103);
    rows[0]["hashes"] = json!({"sha512":"F".repeat(128),"sha1":"0".repeat(40)});
    rows[1]["env"] = json!({"server":"required"});
    rows[2]["env"] = json!({"server":"optional"});
    rows[3]["env"] = json!({"server":"unsupported"});
    let doc = index(rows).to_string();
    let expected = json!({"ok":true,"data":{
        "loaderVersion":"0.16.4", "entries":[
            {"path":"mods/alpha.jar","expected":{"sizeBytes":32,"sha512":"ab".repeat(64)}},
            {"path":"mods/名.JAR","expected":{"sizeBytes":103,"sha512":"f".repeat(128)}}
        ],
        "bytes":135,
        "excluded":{"optional":1,"clientOnly":1,"other":4,"unverifiable":0,"overridden":2}
    }});
    for compress in [false, true] {
        let zip = archive(
            &[
                (INDEX, doc.as_bytes()),
                ("server-overrides/mods/replaced.jar", b"server"),
                ("overrides/mods/replaced.jar", b"masked"),
                ("overrides/mods/shared.jar", b"shared"),
                ("client-overrides/mods/alpha.jar", b"ignore"),
                ("server-overrides/mods/other.jar", b"not indexed"),
            ],
            compress,
        );
        assert_eq!(plan(&zip), expected);
    }
}

#[test]
fn exposes_only_a_displayable_loader_in_the_private_plan() {
    let mut doc = index(json!([]));
    doc["dependencies"]["fabric-loader"] = json!("https://invalid.example/untrusted");
    let result = plan(&pack(&doc));
    assert_eq!(result["ok"], true);
    assert_eq!(result["data"]["loaderVersion"], Value::Null);
    assert!(!result.to_string().contains("untrusted"));
}

#[test]
fn counts_exclusions_and_never_claims_empty_is_verified() {
    let mut missing = row("mods/missing.jar");
    missing.as_object_mut().unwrap().remove("hashes");
    let mut rows = json!([
        missing,
        row("mods/legacy.jar"),
        row("mods/invalid.jar"),
        row("mods/empty.jar"),
        row("mods/huge.jar"),
        row("mods/.hidden.jar"),
        row(&format!("mods/{}.jar", "a".repeat(197))),
        row(&format!("mods/{}.jar", "世".repeat(84))),
    ]);
    rows[1]["hashes"] = json!({"sha1":"a".repeat(40)});
    rows[2]["hashes"] = json!({"sha512":"z".repeat(128)});
    rows[3]["fileSize"] = json!(0);
    rows[4]["fileSize"] = json!(256 * 1024 * 1024 + 1);
    let unsupported = pack(&index(rows));
    let empty = pack(&index(json!([])));
    for (bytes, n) in [(&empty, 0), (&unsupported, 8)] {
        assert_eq!(
            plan(bytes),
            json!({"ok":true,"data":{
                "loaderVersion":"0.16.4", "entries":[], "bytes":0,
                "excluded":{"optional":0,"clientOnly":0,"other":0,"unverifiable":n,"overridden":0}
            }})
        );
    }
    // Disk eligibility does not relax the existing comparison contract.
    rejected(compare(&empty, &unsupported));
}

#[test]
fn verifies_binding_size_digest_framing_and_index_integrity_before_emitting() {
    let doc = index(json!([row("mods/a.jar")])).to_string();
    let zip = archive(&[(INDEX, doc.as_bytes())], false);
    let meta = header(&zip, b"")["current"].clone();
    for (name, value) in [
        ("loader", json!("forge")),
        ("gameVersion", json!("1.20.1")),
        ("sha512", json!("0".repeat(128))),
    ] {
        let mut different = meta.clone();
        different[name] = value;
        rejected(request(&different.to_string(), &zip));
    }
    let text = meta.to_string();
    for header in [
        text.replacen('{', "{\"loader\":\"fabric\",", 1),
        text.replacen('{', "{\"url\":\"https://example.invalid/file\",", 1),
        text.replacen('{', "{\"includeOverrides\":true,", 1),
        " ".repeat(4096),
    ] {
        assert_eq!(request(&header, &zip)["code"], "bad_request");
    }
    rejected(request(&text, &zip[..zip.len() - 1]));
    assert_eq!(
        request(&text, &[zip.as_slice(), b"x"].concat())["code"],
        "bad_request"
    );
    let mut corrupt = zip.clone();
    let at = corrupt.windows(5).position(|s| s == b"a.jar").unwrap();
    corrupt[at] = b'b';
    rejected(plan(&corrupt)); // Correct outer digest, incorrect ZIP CRC.
}

#[test]
fn rejects_ambiguous_metadata_and_unsafe_overrides_without_exposing_names() {
    let mut malformed = row("mods/private.jar");
    malformed["env"] = json!({"server":{"unsupported":null}});
    for rows in [
        json!([malformed]),
        json!([row("mods/../private.jar")]),
        json!([row("mods/a\u{202e}private.jar")]),
        json!([row("mods/private.jar"), row("mods/private.jar")]),
        json!([row("mods/private.jar"), row("mods/PRIVATE.JAR")]),
        json!([row("mods/private.jar"), row("mods/private.jar/child")]),
    ] {
        let result = plan(&pack(&index(rows)));
        assert!(!result.to_string().contains("private"));
        rejected(result);
    }
    let doc = index(json!([row("mods/private.jar")])).to_string();
    let root = (INDEX, doc.as_bytes());
    for path in [
        "overrides/../evil",
        "server-overrides/mods/private.jar/",
        "overrides/mods",
        "overrides/mods/PRIVATE.jar",
        "server-overrides/mods/private.jar/child",
    ] {
        rejected(plan(&archive(&[root, (path, b"x")], false)));
    }
    let replace = ("overrides/mods/private.jar", b"data".as_slice());
    rejected(plan(&archive(&[root, replace, replace], false)));
    let mut link = archive(&[root, replace], false);
    let entry = link.windows(4).rposition(|s| s == b"PK\x01\x02").unwrap();
    link[entry + 38..entry + 42].copy_from_slice(&(0o120777_u32 << 16).to_le_bytes());
    rejected(plan(&link));
}

#[test]
fn exact_work_limits_are_inclusive_and_overflow_never_returns_a_partial_plan() {
    let mut rows = (0..2048)
        .map(|n| row(&format!("mods/{n:04}{}.jar", "x".repeat(192))))
        .collect::<Vec<_>>();
    for file in &mut rows {
        file["fileSize"] = json!(2 * 1024 * 1024);
    }
    let zip = pack(&index(json!(rows)));
    let response = plan(&zip);
    assert_eq!(response["data"]["entries"].as_array().unwrap().len(), 2048);
    assert_eq!(response["data"]["bytes"], 4_u64 << 30);
    assert!(response.to_string().len() <= 2 * 1024 * 1024);
    rows[0]["fileSize"] = json!(2 * 1024 * 1024 + 1);
    rejected(plan(&pack(&index(json!(rows)))));
    rows[0]["fileSize"] = json!(1);
    rows.push(row("mods/extra.jar"));
    rejected(plan(&pack(&index(json!(rows)))));
}
