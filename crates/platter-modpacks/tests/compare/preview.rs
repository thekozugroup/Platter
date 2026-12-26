//! Single synthetic release, including both private metadata and public samples.
use super::{INDEX, archive, header, index, invoke_command, pack, rejected, row};
use serde_json::{Value, json};

fn preview(zip: &[u8]) -> Value {
    invoke_command(
        "preview",
        &header(zip, b"")["current"].to_string(),
        zip,
        b"",
    )
}

#[test]
fn separates_index_from_bundled_files_and_exposes_only_the_public_sample() {
    let mut rows = json!([
        row("mods/東京.JAR"),
        row("config/private.ini"),
        row("mods/a.jar"),
        row("mods/client.jar"),
        row("mods/optional.jar"),
        row("plugins/extra.jar")
    ]);
    rows[0]["fileSize"] = json!(8);
    rows[0]["hashes"] = json!({"sha1":"ab".repeat(20)});
    rows[1]["env"] = json!({"server":"required"});
    rows[3]["env"] = json!({"server":"unsupported"});
    rows[4]["env"] = json!({"server":"optional"});
    rows[4]["fileSize"] = json!(128);
    rows[5]["env"] = json!({"server":"optional"});
    let doc = index(rows).to_string();
    for compress in [false, true] {
        let zip = archive(
            &[
                (INDEX, doc.as_bytes()),
                ("server-overrides/mods/a.jar", b"two"),
                ("overrides/mods/a.jar", b"shadowed"),
                ("overrides/mods/other.jar", b"bundle"),
                ("server-overrides/config/", b""),
                ("client-overrides/anything", b"ignore"),
            ],
            compress,
        );
        assert_eq!(
            preview(&zip),
            json!({"ok":true,"data":{
                "loaderVersion":"0.16.4",
                "required":{"count":3,"bytes":72},
                "optional":{"count":2,"bytes":160},
                "clientOnly":1,
                "requiredMods":{"count":2,"paths":["mods/a.jar","mods/東京.JAR"]},
                "overrides":{"count":2,"bytes":9}
            }})
        );
    }
}

#[test]
fn counts_all_required_rows_but_samples_only_safe_direct_mod_names() {
    let zip = pack(&index(json!([
        row("mods/v1/legacy.jar"),
        row("mods/.hidden.jar"),
        row("plugins/other.jar"),
        row("mods/f.jar.disabled"),
        row("Mods/not-direct.jar"),
        row(&format!("mods/{}.jar", "x".repeat(197))),
        row(&format!("mods/{}.jar", "界".repeat(84))),
        row("mods/[safe] + one.jar"),
    ])));
    let result = preview(&zip);
    assert_eq!(result["data"]["required"], json!({"count":8,"bytes":256}));
    assert_eq!(
        result["data"]["requiredMods"],
        json!({"count":1,"paths":["mods/[safe] + one.jar"]})
    );
}

#[test]
fn distinguishes_empty_from_unknown_and_does_not_print_unsafe_loader_values() {
    let mut doc = index(json!([]));
    doc["dependencies"]["fabric-loader"] = json!("https://example.invalid/private");
    let text = doc.to_string();
    let zip = archive(&[(INDEX, text.as_bytes())], false);
    assert_eq!(
        preview(&zip),
        json!({"ok":true,"data":{
            "loaderVersion":null,"required":{"count":0,"bytes":0},"optional":{"count":0,"bytes":0},
            "clientOnly":0,"requiredMods":{"count":0,"paths":[]},"overrides":{"count":0,"bytes":0}
        }})
    );
    for entries in [
        vec![
            (INDEX, text.as_bytes()),
            ("overrides/../x", b"unsafe".as_slice()),
        ],
        vec![
            (INDEX, text.as_bytes()),
            ("overrides/a", b"x".as_slice()),
            ("overrides/a", b"y".as_slice()),
        ],
    ] {
        let result = preview(&archive(&entries, true));
        assert_eq!(result["ok"], true);
        assert_eq!(result["data"]["overrides"], Value::Null);
        assert!(!result.to_string().contains("private"));
    }
}

#[test]
fn binds_the_exact_archive_at_eof_with_typed_failures() {
    let bytes = pack(&index(json!([row("mods/a.jar")])));
    let meta = header(&bytes, b"")["current"].clone();
    let request = |mut patch: Value, body: &[u8], tail: &[u8]| {
        let mut header = meta.clone();
        header
            .as_object_mut()
            .unwrap()
            .append(patch.as_object_mut().unwrap());
        invoke_command("preview", &header.to_string(), body, tail)
    };
    for patch in [json!({"gameVersion":"1.21.2"}), json!({"loader":"forge"})] {
        assert_eq!(request(patch, &bytes, b"")["packCheck"], "index");
    }
    assert_eq!(
        request(json!({"sha512":"0".repeat(128)}), &bytes, b"")["packCheck"],
        "integrity"
    );
    assert_eq!(
        request(json!({}), &bytes[..bytes.len() - 1], b"")["packCheck"],
        "integrity"
    );
    for patch in [
        json!({"extra":true}),
        json!({"size":0}),
        json!({"size":268435457}),
    ] {
        assert_eq!(request(patch, &bytes, b"")["code"], "bad_request");
    }
    assert_eq!(request(json!({}), &bytes, b"x")["code"], "bad_request");
}

#[test]
fn rejects_unusable_rows_before_returning_a_preview() {
    let mut no_hash = row("mods/unavailable.jar");
    no_hash["hashes"] = json!({});
    let mut too_big = row("mods/huge.jar");
    too_big["fileSize"] = json!(9007199254740991_u64);
    for rows in [
        json!([no_hash]),
        json!([too_big, row("more")]),
        json!([row("mods/x.jar"), row("mods/x.jar")]),
        json!([row("mods"), row("mods/x.jar")]),
        json!([row("mods/\u{202e}bad.jar")]),
        json!([row("mods/../bad.jar")]),
    ] {
        let response = preview(&pack(&index(rows)));
        assert_eq!(response["packCheck"], "index");
        rejected(response);
    }
}

#[test]
fn full_counts_survive_sample_and_work_limits() {
    let mut rows: Vec<Value> = (0..4096)
        .rev()
        .map(|n| row(&format!("mods/{n:04}.jar")))
        .collect();
    let result = preview(&pack(&index(json!(rows))));
    let mods = &result["data"]["requiredMods"];
    assert_eq!(mods["count"], 4096);
    let sample = mods["paths"].as_array().unwrap();
    assert_eq!(sample.len(), 30);
    assert_eq!(sample[0], "mods/0000.jar");
    assert_eq!(sample[29], "mods/0029.jar");
    rows.push(row("mods/more.jar"));
    rejected(preview(&pack(&index(json!(rows)))));
}
