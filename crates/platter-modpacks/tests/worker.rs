//! Exercise the same stdin/stdout boundary that the API uses. No network,
//! container runtime, credentials or cached Modrinth responses are required.
use serde_json::{Value, json};
use std::io::Write;
use std::process::{Command, Stdio};

fn raw(input: &[u8]) -> Value {
    let mut child = Command::new(env!("CARGO_BIN_EXE_platter-modpacks"))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    child.stdin.take().unwrap().write_all(input).unwrap();
    let output = child.wait_with_output().unwrap();
    assert!(output.status.success());
    serde_json::from_slice(&output.stdout).unwrap()
}

fn data(request: &Value) -> Value {
    let mut reply = raw(&serde_json::to_vec(request).unwrap());
    assert_eq!(reply["ok"], true, "{reply}");
    reply["data"].take()
}

fn fails(request: &Value, code: &str) {
    let reply = raw(&serde_json::to_vec(request).unwrap());
    assert_eq!(reply["ok"], false, "{reply}");
    assert_eq!(reply["code"], code, "{reply}");
    assert!(reply["data"].is_null());
}

fn project() -> Value {
    json!({
        "id":"Pack1234", "project_type":"modpack", "slug":"sky-isles",
        "title":"Sky Isles", "server_side":"required", "downloads":1200,
        "icon_url":"https://cdn.modrinth.com/data/Pack1234/icon.png",
        "body":"<script>never expose untrusted project HTML</script>"
    })
}

fn version(id: &str, number: &str, date: &str) -> Value {
    json!({
        "id":id, "project_id":"Pack1234", "name":"Sky Isles", "version_number":number,
        "version_type":"release", "date_published":date, "status":"listed",
        "loaders":["fabric"], "game_versions":["1.21.1"],
        "files":[{"filename":"Sky Isles.mrpack", "primary":true, "size":501,
            "url":format!("https://cdn.modrinth.com/data/Pack1234/versions/{id}/Sky%20Isles.mrpack")}]
    })
}

fn request(op: &str) -> Value {
    json!({
        "op":op, "projectRef":"sky-isles", "project":project(), "versions":[
            version("Older123", "1.0", "2025-01-01T01:30:00+02:00"),
            version("Newer123", "1.1", "2024-12-31T23:58:00Z")
        ]
    })
}

#[test]
fn search_preserves_pagination_and_removes_client_only_duplicates_and_untrusted_assets() {
    let mut hit = project();
    hit["project_id"] = hit["id"].take();
    hit.as_object_mut().unwrap().remove("id");
    hit["icon_url"] = json!("https://cdn.modrinth.com.evil.invalid/icon.png");
    let mut client = hit.clone();
    client["project_id"] = json!("Client12");
    client["server_side"] = json!("unsupported");
    let mut not_pack = hit.clone();
    not_pack["project_id"] = json!("Plugin12");
    not_pack["project_type"] = json!("plugin");
    let results = data(&json!({"op":"search","response":{
        "offset":20,"limit":10,"total_hits":512,"hits":[client, hit, hit, not_pack, null]
    }}));
    assert_eq!(
        results,
        json!({
            "offset":20,"limit":10,"total":512, "hits":[{
                "id":"Pack1234", "title":"Sky Isles", "slug":"sky-isles",
                "iconUrl":null,"downloads":1200,"serverSide":"required","description":"",
                "url":"https://modrinth.com/modpack/sky-isles"
            }]
        })
    );
}

#[test]
fn modern_environments_require_server_support_on_the_individual_build() {
    let mut r = request("detail");
    r["project"]["environment"] = json!(["client_only", "dedicated_server_only"]);
    r["project"]["server_side"] = json!("unsupported");
    r["versions"][0]["environment"] = json!("dedicated_server_only");
    for incompatible in [
        json!("singleplayer_only"),
        json!("client_only"),
        Value::Null,
    ] {
        r["versions"][1]["environment"] = incompatible;
        let result = data(&r);
        assert_eq!(result["project"]["serverSide"], "required");
        assert_eq!(result["versions"].as_array().unwrap().len(), 1);
        assert_eq!(result["versions"][0]["id"], "Older123");
    }
    r["project"]["environment"] = json!(["client_only"]);
    fails(&r, "bad_request");
}

#[test]
fn reject_wrong_project_wrong_type_and_duplicate_version_ids() {
    for op in ["detail", "pin"] {
        let mut r = request(op);
        if op == "pin" {
            r["versionId"] = json!("Newer123");
        }
        r["projectRef"] = json!("wrong-project");
        fails(&r, "conflict");
        r["projectRef"] = json!("Pack1234");
        r["project"]["project_type"] = json!("mod");
        fails(&r, "bad_request");
        r["project"] = project();
        r["versions"][0]["project_id"] = json!("Other123");
        fails(&r, "conflict");
        r["versions"][0] = r["versions"][1].clone();
        fails(&r, "conflict");
    }
}

#[test]
fn pins_only_canonical_validated_fields() {
    let mut r = request("pin");
    r["versionId"] = json!("Newer123");
    r["versions"][1]["loaders"] = json!(["neoforge"]);
    r["versions"][1]["files"][0]["primary"] = json!(false);
    let result = data(&r);
    assert_eq!(
        result["variables"],
        json!({
            "TYPE":"MODRINTH", "MODRINTH_MODPACK":"Pack1234","MODRINTH_VERSION":"Newer123",
            "MODRINTH_LOADER":"neoforge","VERSION":"1.21.1"
        })
    );
    assert_eq!(result["version"]["size"], 501);
    assert!(result["version"].get("files").is_none());
    assert!(result["project"].get("body").is_none());
    for bad in [
        "",
        "1.1",
        "1.*",
        "Newer123\n",
        "../cache",
        "https://example.org",
    ] {
        r["versionId"] = json!(bad);
        fails(&r, "bad_request");
    }
}

#[test]
fn reject_hidden_broken_or_non_pack_files_and_control_characters() {
    let mut r = request("pin");
    r["versionId"] = json!("Newer123");
    for (path, bad) in [
        ("/status", json!("unlisted")),
        ("/status", json!("draft")),
        ("/version_type", json!("unknown")),
        ("/date_published", json!("yesterday")),
        ("/files", json!([])),
        ("/files/0/size", json!(0)),
        (
            "/files/0/url",
            json!("https://cdn.modrinth.com@bad.example/x"),
        ),
        ("/files/0/filename", json!("../example.mrpack")),
        ("/loaders", json!(["fabric\nTYPE=PAPER"])),
        ("/game_versions", json!(["LATEST"])),
        ("/game_versions", json!(["1.21.1\nOP=true"])),
    ] {
        let mut invalid = r.clone();
        *invalid["versions"][1].pointer_mut(path).unwrap() = bad;
        fails(&invalid, "not_found");
    }
    let mut secondary = r["versions"][1]["files"][0].clone();
    secondary["primary"] = json!(false);
    r["versions"][1]["files"][0]["filename"] = json!("archive.zip");
    r["versions"][1]["files"]
        .as_array_mut()
        .unwrap()
        .push(secondary);
    fails(&r, "not_found");
}

#[test]
fn require_explicit_listing_and_a_matching_primary_archive() {
    let mut pin = request("pin");
    pin["versionId"] = json!("Newer123");
    pin["versions"][1].as_object_mut().unwrap().remove("status");
    fails(&pin, "not_found");
    pin["versions"][1]["status"] = Value::Null;
    fails(&pin, "not_found");
    pin["versions"][1]["status"] = json!("listed");
    for tail in [
        "Other123/versions/Newer123/Sky%20Isles.mrpack",
        "Pack1234/versions/Other123/Sky%20Isles.mrpack",
        "Pack1234/versions/Newer123/Sky%20Isles.jar",
        "Pack1234/versions/Newer123/Other.mrpack",
        "Pack1234/versions/Newer123/%2FSky%20Isles.mrpack",
        "Pack1234/versions/Newer123/../Sky%20Isles.mrpack",
        "Pack1234/versions/Newer123/Sky%20Isles.mrpack?ignored",
    ] {
        pin["versions"][1]["files"][0]["url"] =
            json!(format!("https://cdn.modrinth.com/data/{tail}"));
        fails(&pin, "service_unavailable");
        let mut detail = pin.clone();
        detail["op"] = json!("detail");
        detail["versionId"] = Value::Null;
        detail["currentVersion"] = json!("Older123");
        let result = data(&detail);
        assert_eq!(result["versions"].as_array().unwrap().len(), 1);
        assert!(result["update"].is_null());
    }
}

#[test]
fn preserves_unambiguous_legacy_number_and_encoded_names() {
    let mut pin = request("pin");
    pin["versionId"] = json!("Newer123");
    let file = &mut pin["versions"][1]["files"][0];
    file["filename"] = json!("Sky%20Isles+2.mrpack");
    file["url"] =
        json!("https://cdn.modrinth.com//data/Pack1234/versions/1.1/Sky%20Isles+2.mrpack");
    assert_eq!(data(&pin)["version"]["id"], "Newer123");
    pin["versions"][0]["version_number"] = json!("1.1");
    pin["versions"][0]["status"] = json!("unlisted");
    fails(&pin, "service_unavailable");
    pin["versions"][1]["version_number"] = json!("Other123");
    pin["versions"][1]["files"][0]["url"] =
        json!("https://cdn.modrinth.com/data/Pack1234/versions/Other123/Sky%20Isles+2.mrpack");
    fails(&pin, "service_unavailable");
}

#[test]
fn newest_stable_update_uses_timestamps_and_locks_both_loader_and_game() {
    let mut r = request("detail");
    r["currentVersion"] = json!("1.0");
    r["gameVersion"] = json!("LATEST");
    let mut beta = version("Beta1234", "1.2", "2025-02-01T00:00:00Z");
    beta["version_type"] = json!("beta");
    let mut forge = version("Forge123", "1.3", "2025-03-01T00:00:00Z");
    forge["loaders"] = json!(["forge"]);
    let mut newer_game = version("Other123", "1.4", "2025-04-01T00:00:00Z");
    newer_game["game_versions"] = json!(["1.21.4"]);
    r["versions"]
        .as_array_mut()
        .unwrap()
        .extend([beta, forge, newer_game]);
    let result = data(&r);
    assert_eq!(result["current"]["id"], "Older123");
    assert_eq!(result["versions"].as_array().unwrap().len(), 3);
    assert_eq!(result["versions"][0]["id"], "Beta1234");
    assert_eq!(result["update"]["id"], "Newer123");
    r["currentVersion"] = json!("Newer123");
    assert!(data(&r)["update"].is_null());
    r["op"] = json!("pin");
    for id in ["Forge123", "Other123"] {
        r["versionId"] = json!(id);
        fails(&r, "bad_request");
    }
    r["loader"] = json!("forge");
    r["versionId"] = json!("Forge123");
    fails(&r, "bad_request");
}

#[test]
fn managed_packs_require_a_release_line_with_a_known_runtime() {
    for name in ["24w13a", "24w14a", "26w14a", "SNAPSHOT", "LATEST", "26"] {
        let mut r = request("detail");
        r["versions"][1]["game_versions"] = json!([name]);
        let result = data(&r);
        assert_eq!(result["versions"].as_array().unwrap().len(), 1, "{name}");
        assert_eq!(result["versions"][0]["id"], "Older123");
        r["op"] = json!("pin");
        r["versionId"] = json!("Newer123");
        fails(&r, "not_found");
    }
    for name in ["1.17", "1.20.5-pre2", "1.21-rc1", "26.1", "26.1.1"] {
        let mut r = request("pin");
        r["versions"][1]["game_versions"] = json!([name]);
        r["versionId"] = json!("Newer123");
        assert_eq!(data(&r)["variables"]["VERSION"], name);
    }
}

#[test]
fn unknown_and_multi_target_current_need_explicit_constraints() {
    let mut r = request("detail");
    r["versions"][0]["loaders"] = json!(["fabric", "quilt"]);
    for current in ["Older123", "NotFound"] {
        r["currentVersion"] = json!(current);
        let result = data(&r);
        assert!(result["update"].is_null());
        assert_eq!(result["versions"], json!([]));
        let mut pin = r.clone();
        pin["op"] = json!("pin");
        pin["versionId"] = json!("Newer123");
        fails(&pin, "bad_request");
        pin["gameVersion"] = json!("1.21.1");
        pin["loader"] = json!("fabric");
        assert_eq!(data(&pin)["variables"]["MODRINTH_VERSION"], "Newer123");
    }
}

#[test]
fn unpinned_servers_can_choose_a_version_without_a_spurious_update() {
    let mut r = request("detail");
    r["currentVersion"] = Value::Null;
    let result = data(&r);
    assert!(result["current"].is_null() && result["update"].is_null());
    assert_eq!(result["versions"].as_array().unwrap().len(), 2);
    r["op"] = json!("pin");
    r["versionId"] = json!("Newer123");
    assert_eq!(data(&r)["variables"]["MODRINTH_VERSION"], "Newer123");
}

#[test]
fn legacy_create_prefers_ids_and_only_resolves_unique_numbers_or_latest_stable() {
    let mut r = request("pin");
    fails(&r, "bad_request");
    r["legacy"] = json!(true);
    r["versions"][1]["version_type"] = json!("alpha");
    assert_eq!(data(&r)["version"]["id"], "Older123");
    r["versionId"] = json!("1.1");
    assert_eq!(data(&r)["version"]["id"], "Newer123");
    r["versions"][0]["version_number"] = json!("1.1");
    fails(&r, "bad_request");
    r["versions"][0]["version_number"] = json!("Newer123");
    r["versionId"] = json!("Newer123");
    assert_eq!(data(&r)["version"]["id"], "Newer123");
    r["versionId"] = json!("Missing1");
    r["versions"][0]["version_number"] = json!("Missing1");
    fails(&r, "not_found");
}

#[test]
fn old_pin_is_resolved_before_the_200_version_display_limit() {
    let mut r = request("detail");
    r["currentVersion"] = json!("Older123");
    for i in 0..205 {
        r["versions"].as_array_mut().unwrap().push(version(
            &format!("v{i:07}"),
            "2.0",
            "2025-02-01T00:00:00Z",
        ));
    }
    let result = data(&r);
    assert_eq!(result["versions"].as_array().unwrap().len(), 200);
    assert_eq!(result["current"]["id"], "Older123");
    assert_eq!(result["update"]["id"], "v0000000");
    for reference in ["Older123", "1.0"] {
        r["requestedVersion"] = json!(reference);
        let linked = data(&r);
        assert_eq!(linked["versions"].as_array().unwrap().len(), 200);
        assert_eq!(linked["versions"][0]["id"], "Older123");
        assert_eq!(linked["versions"][1]["id"], "v0000000");
        assert_eq!(linked["update"]["id"], "v0000000");
    }
    r["requestedVersion"] = json!("2.0");
    fails(&r, "bad_request");
}

fn target(id: &str, game: &str, loader: &str, channel: &str, date: &str) -> Value {
    let mut row = version(id, id, date);
    row["game_versions"] = json!([game]);
    row["loaders"] = json!([loader]);
    row["version_type"] = json!(channel);
    row["changelog"] = json!(format!("Changes for {id}"));
    row
}

#[test]
fn busy_release_lines_preserve_stable_choices_and_preview_only_targets() {
    let recent = "2026-08-01T00:00:00Z";
    let older = "2025-05-01T00:00:00Z";
    let mut rows: Vec<_> = (0..205)
        .map(|i| target(&format!("n{i:07}"), "26.1.2", "fabric", "release", recent))
        .collect();
    rows.extend([
        target(
            "OldBeta1",
            "1.21.1",
            "fabric",
            "beta",
            "2025-06-02T00:00:00Z",
        ),
        target("NeoBeta1", "26.1.2", "neoforge", "beta", older),
        target("OldBld02", "1.21.1", "fabric", "release", older),
        target("OldBld01", "1.21.1", "fabric", "release", older),
        target("Quilt001", "1.21.1", "quilt", "release", older),
        target("NewFab01", "26.1.1", "fabric", "release", older),
    ]);
    let mut req = request("detail");
    req["versions"] = json!(rows);
    req["includeReleaseNotes"] = json!(true);
    let result = data(&req);
    let choices = result["versions"].as_array().unwrap();
    assert_eq!(choices.len(), 200);
    assert_eq!(choices[0]["id"], "n0000000");
    let ids = choices[196..]
        .iter()
        .map(|v| v["id"].as_str().unwrap())
        .collect::<Vec<_>>();
    assert_eq!(ids, ["NeoBeta1", "NewFab01", "OldBld01", "Quilt001"]);
    assert!(result["update"].is_null());
    for (i, item) in choices.iter().enumerate() {
        assert_eq!(result["releaseNotes"][i]["id"], item["id"]);
    }
    req["requestedVersion"] = json!("OldBld02");
    let linked = data(&req);
    assert_eq!(linked["versions"][0]["id"], "OldBld02");
    assert_eq!(linked["versions"][1]["id"], "n0000000");
    assert_eq!(linked["versions"][198]["id"], "OldBld01");
    req["currentVersion"] = json!("n0000204");
    fails(&req, "bad_request");
    req["requestedVersion"] = Value::Null;
    let pinned = data(&req);
    assert_eq!(pinned["versions"][199]["id"], "n0000199");
    assert!(pinned["update"].is_null());
    assert!(
        pinned["versions"]
            .as_array()
            .unwrap()
            .iter()
            .all(|v| v["loaders"][0] == "fabric" && v["gameVersions"][0] == "26.1.2")
    );
}

#[test]
fn more_targets_than_slots_keep_the_exact_link_and_the_preferred_stable() {
    let mut req = request("detail");
    let mut rows: Vec<_> = (0..210)
        .rev()
        .map(|i| {
            target(
                &format!("s{i:07}"),
                &format!("1.21.{i}"),
                "fabric",
                "release",
                "2025-01-01T00:00:00Z",
            )
        })
        .collect();
    rows.push(target(
        "Preview1",
        "26.2",
        "fabric",
        "beta",
        "2026-02-01T00:00:00Z",
    ));
    req["versions"] = json!(rows);
    req["requestedVersion"] = json!("s0000209");
    let result = data(&req);
    let choices = result["versions"].as_array().unwrap();
    assert_eq!(choices.len(), 200);
    assert_eq!(choices[0]["id"], "s0000209");
    assert_eq!(choices[1]["id"], "Preview1");
    assert_eq!(choices[2]["id"], "s0000000");
    assert_eq!(choices[199]["id"], "s0000197");
    req["versions"].as_array_mut().unwrap().reverse();
    assert_eq!(data(&req), result);
}

#[test]
fn stable_is_selectable_even_after_more_than_200_prereleases() {
    let mut r = request("detail");
    for i in 0..205 {
        let mut beta = version(&format!("b{i:07}"), "2.0", "2025-05-02T00:00:00Z");
        beta["version_type"] = json!("beta");
        r["versions"].as_array_mut().unwrap().push(beta);
    }
    let fresh = data(&r);
    assert!(fresh["update"].is_null());
    assert_eq!(fresh["versions"][0]["versionType"], "beta");
    assert_eq!(fresh["versions"][199]["id"], "Newer123");
    r["currentVersion"] = json!("Older123");
    r["requestedVersion"] = json!("b0000204");
    let result = data(&r);
    assert_eq!(result["versions"].as_array().unwrap().len(), 200);
    assert_eq!(result["versions"][0]["id"], "b0000204");
    assert_eq!(result["update"]["id"], "Newer123");
    assert_eq!(result["versions"][199], result["update"]);
    r["requestedVersion"] = json!("Newer123");
    let linked = data(&r);
    assert_eq!(linked["versions"][0]["id"], "Newer123");
    assert_eq!(linked["versions"][199]["versionType"], "beta");
}

#[test]
fn duplicate_controls_are_rejected_even_when_both_values_are_valid() {
    let mut r = request("pin");
    r["legacy"] = json!(false);
    r["versionId"] = json!("Newer123");
    r["currentVersion"] = Value::Null;
    assert_eq!(data(&r)["version"]["id"], "Newer123");
    let valid = r.to_string();
    for extra in [
        r#""op":"pin""#,
        r#""legacy":true"#,
        r#""currentVersion":"Older123""#,
        r#""versionId":"Older123""#,
        r#""gameVersionTypo":"1.21.1""#,
    ] {
        let tampered = format!("{},{}{}", valid.strip_suffix('}').unwrap(), extra, '}');
        assert_eq!(raw(tampered.as_bytes())["code"], "bad_request");
    }
}

#[test]
fn malformed_control_fields_fail_without_echoing_input() {
    for text in [r#"{"op":"pin","unknown":"private"}"#, "null"] {
        let response = raw(text.as_bytes());
        assert_eq!(response["code"], "bad_request");
        assert!(!response.to_string().contains("private"));
    }
}

#[test]
fn oversized_payloads_and_excessive_arrays_are_rejected() {
    let mut r = request("detail");
    r["versions"] = Value::Array(vec![Value::Null; 4097]);
    fails(&r, "service_unavailable");
    let bytes = vec![b' '; 12 * 1024 * 1024 + 1];
    assert_eq!(raw(&bytes)["code"], "service_unavailable");
}

#[test]
fn linked_release_never_falls_back_to_another_or_ambiguous_build() {
    let mut r = request("detail");
    r["requestedVersion"] = json!("Older123");
    let result = data(&r);
    assert_eq!(result["versions"].as_array().unwrap().len(), 2);
    assert_eq!(result["versions"][0]["id"], "Older123");
    assert!(result["current"].is_null());
    r["loader"] = json!("quilt");
    fails(&r, "bad_request");
    r["loader"] = Value::Null;
    r["requestedVersion"] = json!("Missing1");
    r["versions"][0]["version_number"] = json!("Missing1");
    fails(&r, "not_found");
    r["requestedVersion"] = json!("unknown");
    fails(&r, "not_found");
    r["requestedVersion"] = json!("1.1");
    r["versions"][0]["version_number"] = json!("1.1");
    r["versions"][0]["status"] = json!("unlisted");
    fails(&r, "bad_request");
    r["versions"][0]["date_published"] = json!("not-a-date");
    fails(&r, "bad_request");
    r["requestedVersion"] = json!("Newer123");
    r["versions"][1]["project_id"] = json!("Other123");
    fails(&r, "conflict");
}

#[test]
fn ambiguous_targets_are_never_invented_even_with_a_matching_filter() {
    for (key, values) in [
        ("loaders", json!(["fabric", "forge"])),
        ("loaders", json!(["fabric", "future_loader"])),
        ("game_versions", json!(["1.21.1", "1.21"])),
        ("game_versions", json!(["1.21.1", "invalid"])),
    ] {
        let mut r = request("detail");
        r["versions"][1][key] = values;
        r["loader"] = json!("fabric");
        r["gameVersion"] = json!("1.21.1");
        r["currentVersion"] = json!("Older123");
        let result = data(&r);
        assert!(result["update"].is_null());
        assert_eq!(result["versions"].as_array().unwrap().len(), 1);
        r["op"] = json!("pin");
        r["versionId"] = json!("Newer123");
        fails(&r, "not_found");
    }
    let mut r = request("pin");
    r["versionId"] = json!("Newer123");
    r["versions"][1]["game_versions"] = json!(["1.21.1", "1.21.1"]);
    r["versions"][1]["loaders"] = json!(["fabric", "fabric"]);
    assert_eq!(data(&r)["version"]["loaders"], json!(["fabric"]));
}

#[test]
fn malformed_registry_frames_are_upstream_failures() {
    for text in [
        r#"{"op":"pin"}{}"#,
        r#"{"op":"search","response": [}"#,
        r#"{"op":"search","response":null}"#,
        r#"{"op":"search","response":[]}"#,
        r#"{"op":"detail","projectRef":"sky-isles","project":[],"versions":[]}"#,
    ] {
        assert_eq!(raw(text.as_bytes())["code"], "service_unavailable");
    }
    let mut r = request("detail");
    r["versionId"] = json!("Newer123");
    fails(&r, "bad_request");
    r["versionId"] = Value::Null;
    r["response"] = json!({});
    fails(&r, "service_unavailable");
    let mut r = request("detail");
    r["versions"] = json!({});
    fails(&r, "service_unavailable");
    r["versions"] = json!([{"invalid":"row"}]);
    fails(&r, "service_unavailable");
}

#[test]
fn only_pin_returns_the_exact_selected_archives_metadata() {
    let mut request = request("pin");
    request["versionId"] = json!("Newer123");
    let mut primary = request["versions"][1]["files"][0].clone();
    primary["hashes"] = json!({"sha512":"AB".repeat(64)});
    let mut secondary = primary.clone();
    secondary["primary"] = json!(false);
    secondary["url"] = json!("https://cdn.modrinth.com/data/other.mrpack");
    secondary["hashes"]["sha512"] = json!("fe".repeat(64));
    request["versions"][1]["files"] = json!([secondary, primary]);
    let pin = data(&request);
    assert_eq!(
        pin["archive"],
        json!({"url":primary["url"],"sha512":"ab".repeat(64)})
    );
    assert!(!pin["version"].to_string().contains(".mrpack"));
    assert_eq!(pin["version"]["fileChecksAvailable"], true);
    request["op"] = json!("detail");
    request["currentVersion"] = request["versionId"].take();
    assert_eq!(data(&request)["current"]["fileChecksAvailable"], true);
    let detail = data(&request).to_string();
    for private in ["archive", "sha512", ".mrpack"] {
        assert!(!detail.contains(private));
    }
    request["op"] = json!("pin");
    request["versionId"] = request["currentVersion"].take();
    for hashes in [
        json!(null),
        json!([]),
        json!("invalid"),
        json!({"sha512":42}),
        json!({"sha512":"A".repeat(129)}),
        json!({"sha512":"x".repeat(128)}),
        json!({"sha512":"0".repeat(127)}),
        json!({"sha1":"f".repeat(40)}),
    ] {
        request["versions"][1]["files"][1]["hashes"] = hashes;
        let value = data(&request);
        assert_eq!(value.get("archive"), Some(&Value::Null));
        assert_eq!(value["version"]["fileChecksAvailable"], false);
    }
}

mod jars {
    use super::*;

    fn release(i: usize) -> Value {
        let id = format!("V{i:07}");
        json!({
            "project_id":"Project1", "id":id, "name":"World tools", "version_number":"1.2+24",
            "date_published":format!("2026-05-03T00:{:02}:{:02}Z",i/60,i%60),
            "status":"listed", "environment":"server_only", "version_type":"beta",
            "game_versions":["1.21.3","1.21.4"],"loaders":["paper","spigot","bukkit"],
            "dependencies":[{"dependency_type":"required","project_id":"Library1","version_id":"Build001"}],
            "files":[{"filename":"World+Tools.jar","size":103,"primary":true,
                "url":format!("https://cdn.modrinth.com/data/Project1/versions/{id}/World%2BTools.jar"),
                "hashes":{"sha512":"A".repeat(128),"sha1":"f".repeat(40)}}],
            "changelog":"  Hello", "future_key": {"ignored":true}
        })
    }

    fn list(rows: Vec<Value>) -> Value {
        json!({"op":"modVersions","filter":{"projectId":"Project1","loaders":["PAPER"],"gameVersion":"1.21.4","limit":200},"response": rows})
    }

    fn exact(row: Value) -> Value {
        json!({"op":"modVersions","filter":{"projectId":"Project1","versionId":"V0000001","loaders":[],"limit":1},"response":row})
    }

    #[test]
    fn preserves_plugin_targets_dependency_pins_and_both_fingerprints() {
        let v = release(1);
        let result = data(&list(vec![v.clone()]));
        assert_eq!(result, data(&exact(v.clone())));
        assert_eq!(
            result[0],
            json!({
                "source":"modrinth","projectId":"Project1","versionId":"V0000001",
                "name":"World tools","versionNumber":"1.2+24","channel":"beta","downloads":0,
                "gameVersions":["1.21.3","1.21.4"],"loaders":["paper","spigot","bukkit"],
                "publishedAt":"2026-05-03T00:00:01Z","changelog":"  Hello",
                "dependencies":[{"source":"modrinth","kind":"required","projectId":"Library1","versionId":"Build001","fileName":null}],
                "file":{"filename":"World+Tools.jar","sizeBytes":103,"url":v["files"][0]["url"],
                    "sha512":"A".repeat(128),"sha1":"f".repeat(40)}
            })
        );
    }

    #[test]
    fn legacy_url_and_one_jar_fallback_do_not_relax_identity_or_primary_rules() {
        let mut v = release(1);
        let file = &mut v["files"][0];
        file["primary"] = false.into();
        file["url"] =
            "https://cdn.modrinth.com//data/Project1/versions/1.2%2B24/World%2BTools.jar".into();
        file["filename"] = "World%2BTools.jar".into();
        assert_eq!(
            data(&exact(v.clone()))[0]["file"]["filename"],
            "World%2BTools.jar"
        );
        let other = v["files"][0].clone();
        v["files"].as_array_mut().unwrap().push(other);
        fails(&exact(v.clone()), "not_found");
        v["files"][0]["primary"] = true.into();
        assert_eq!(data(&exact(v.clone()))[0]["file"]["sizeBytes"], 103);
        v["files"][1]["primary"] = true.into();
        fails(&exact(v), "not_found");
    }

    #[test]
    fn no_automatic_selection_of_incompatible_unlisted_or_client_only_releases() {
        let mut v = release(1);
        v["status"] = "unlisted".into();
        assert!(data(&exact(v.clone()))[0]["file"].is_object());
        let mut rows = vec![v];
        for (i, (field, value)) in [
            ("status", json!("archived")),
            ("loaders", json!(["fabric"])),
            ("version_type", json!("preview")),
            ("game_versions", json!(["1.20"])),
            ("environment", json!("client_only")),
            ("loaders", json!([])),
            ("dependencies", json!([{"dependency_type":"unrecognized"}])),
            (
                "dependencies",
                Value::Array(vec![json!({"dependency_type":"required"}); 65]),
            ),
        ]
        .into_iter()
        .enumerate()
        {
            let mut bad = release(i + 2);
            bad[field] = value;
            rows.push(bad);
        }
        assert_eq!(data(&list(rows)), json!([]));
    }

    #[test]
    fn selects_after_ranking_and_keeps_legacy_baseline_without_losing_newest() {
        let mut request = list((0..235).map(release).collect());
        request["filter"]["installedVersionId"] = "V0000000".into();
        let versions = data(&request);
        assert_eq!(versions.as_array().unwrap().len(), 200);
        assert_eq!(versions[0]["versionId"], "V0000234");
        assert_eq!(versions[199]["versionId"], "V0000000");
        request["response"][1]["version_type"] = json!("release");
        let versions = data(&request);
        assert_eq!(versions[0]["versionId"], "V0000234");
        assert_eq!(versions[198]["versionId"], "V0000001");
        assert_eq!(versions[199]["versionId"], "V0000000");
        request["filter"]["limit"] = 1.into();
        assert_eq!(data(&request)[0]["versionId"], "V0000234");
        request["response"][2]["project_id"] = "Other123".into();
        fails(&request, "conflict");
        fails(&list(vec![release(1), release(1)]), "conflict");
        fails(&exact(release(2)), "conflict");
    }

    #[test]
    fn corrupt_metadata_bad_urls_and_unverifiable_files_are_not_installable() {
        for (field, value) in [
            ("size", json!(0)),
            ("size", json!(268435457)),
            ("filename", json!("../foo.jar")),
            (
                "url",
                json!("http://cdn.modrinth.com/data/Project1/versions/V0000001/World%2BTools.jar"),
            ),
            (
                "url",
                json!("https://cdn.modrinth.com/data/Another1/versions/V0000001/World%2BTools.jar"),
            ),
            (
                "url",
                json!("https://cdn.modrinth.com/data/Project1/versions/V0000002/World%2BTools.jar"),
            ),
            (
                "url",
                json!("https://cdn.modrinth.com/data/Project1/versions/V0000001/Other.jar"),
            ),
            (
                "url",
                json!(
                    "https://cdn.modrinth.com/data/Project1/versions/V0000001/%2FWorld%2BTools.jar"
                ),
            ),
            ("hashes", json!({})),
            ("hashes", json!({"sha1":"f".repeat(40),"sha512":"invalid"})),
        ] {
            let mut v = release(1);
            v["files"][0][field] = value;
            fails(&exact(v), "not_found");
        }
        fails(&exact(json!([])), "service_unavailable");
        fails(&list(vec![Value::Null; 8193]), "service_unavailable");
        let mut request = list(vec![]);
        request["filter"]["limit"] = 201.into();
        fails(&request, "bad_request");
        let bytes=br#"{"op":"modVersions","filter":{"projectId":"Project1","limit":2,"limit":1,"loaders":[]},"response":[]}"#;
        assert_eq!(raw(bytes)["code"], "bad_request");
    }
}

#[test]
fn notes_are_opt_in_and_never_make_a_release_ineligible() {
    let mut req = request("detail");
    req["versions"][1]["changelog"] = json!(
        "**Save builds**\r\nRead [instructions](https://guide.invalid/path) before updating.\n![banner](https://image.invalid)\n<b>Move\u{202e} items first.</b>"
    );
    req["versions"][0]["changelog"] = json!({"ignored":"not text"});
    let original = data(&req);
    assert!(original.get("releaseNotes").is_none());
    assert!(!original.to_string().contains("Save builds"));
    req["includeReleaseNotes"] = json!(true);
    let mut annotated = data(&req);
    let notes = annotated
        .as_object_mut()
        .unwrap()
        .remove("releaseNotes")
        .unwrap();
    assert_eq!(annotated, original);
    let text = notes[0]["text"].as_str().unwrap();
    for kept in [
        "Save builds",
        "instructions",
        "before updating.",
        "Move",
        "items first.",
    ] {
        assert!(text.contains(kept), "{text:?}");
    }
    for removed in ["https://", "<b>", "\r", "\u{202e}", "!["] {
        assert!(!text.contains(removed), "{text:?}");
    }
    assert_eq!(notes[0]["truncated"], true);
    assert_eq!(notes[0]["intervening"], Value::Null);
    assert_eq!(
        notes[1],
        json!({"id":"Older123","text":null,"truncated":false,"intervening":null})
    );
    req["op"] = json!("pin");
    req["versionId"] = json!("Newer123");
    fails(&req, "bad_request");
    req["includeReleaseNotes"] = json!(false);
    assert!(!data(&req).to_string().contains("Save builds"));
}

#[test]
fn broken_markup_does_not_consume_migration_instructions() {
    let mut req = request("detail");
    req["includeReleaseNotes"] = json!(true);
    req["versions"][1]["changelog"] = json!(
        "<img Move builds <b>before you stop</b><br>Save inventory.\n\
         Read [notes](https://docs.invalid/a_(b)) first.\n\
         [Guide](https://docs.invalid/missing Copy your save.\n\
         <unclosed Back up the world."
    );
    req["versions"][0]["changelog"] = json!(format!(
        "{} Do not restart.\n{} Move items.",
        "<a".repeat(900),
        "[](/".repeat(400)
    ));
    let result = data(&req);
    let notes = &result["releaseNotes"];
    let text = notes[0]["text"].as_str().unwrap();
    for instruction in [
        "Move builds before you stop\nSave inventory.",
        "[notes] first.",
        "Copy your save.",
        "Back up the world.",
    ] {
        assert!(text.contains(instruction), "{text:?}");
    }
    assert!(!text.contains("https://"));
    let repeated = notes[1]["text"].as_str().unwrap();
    assert!(repeated.contains("Do not restart."));
    assert!(repeated.contains("Move items."));
    assert_eq!(notes[0]["truncated"], true);
}

#[test]
fn intervals_count_only_strictly_intervening_eligible_stable_releases() {
    let mut req = request("detail");
    req["includeReleaseNotes"] = json!(true);
    req["currentVersion"] = json!("Older123");
    for (id, date) in [
        ("Equal123", "2024-12-31T23:30:00Z"),
        ("After123", "2024-12-31T23:30:00.000001Z"),
        ("Tied1234", "2024-12-31T23:30:00.000001Z"),
        ("Beta1234", "2024-12-31T23:30:00.000002Z"),
        ("Incomp12", "2024-12-31T23:39:00Z"),
        ("Hidden12", "2024-12-31T23:41:00Z"),
        ("Later123", "2024-12-31T23:58:00Z"),
        ("Prior123", "2024-12-30T23:59:59Z"),
    ] {
        let mut row = version(id, id, date);
        match id {
            "Beta1234" => row["version_type"] = json!("beta"),
            "Incomp12" => row["loaders"] = json!(["quilt"]),
            "Hidden12" => row["status"] = json!("unlisted"),
            _ => {}
        }
        req["versions"].as_array_mut().unwrap().push(row);
    }
    let result = data(&req);
    let expected = json!({"Equal123":null,"Older123":null,"After123":0,"Tied1234":0,"Beta1234":2,"Later123":2,"Newer123":2,"Prior123":null});
    let notes = result["releaseNotes"].as_array().unwrap();
    assert_eq!(notes.len(), expected.as_object().unwrap().len());
    for (i, note) in notes.iter().enumerate() {
        assert_eq!(note["id"], result["versions"][i]["id"]);
        assert_eq!(
            note["intervening"],
            *expected.get(note["id"].as_str().unwrap()).unwrap()
        );
    }
    req["currentVersion"] = json!("Gone1234");
    req["gameVersion"] = json!("1.21.1");
    req["loader"] = json!("fabric");
    let unknown = data(&req);
    assert!(
        unknown["releaseNotes"]
            .as_array()
            .unwrap()
            .iter()
            .all(|entry| entry["intervening"].is_null())
    );
}

#[test]
fn notes_budget_keeps_exact_link_and_recommended_stable_before_other_previews() {
    let mut req = request("detail");
    req["includeReleaseNotes"] = json!(true);
    req["currentVersion"] = json!("Older123");
    req["requestedVersion"] = json!("b0000204");
    req["versions"][1]["changelog"] = json!("Read before upgrading.");
    for i in 0..205 {
        let mut beta = version(&format!("b{i:07}"), "beta", "2025-05-02T00:00:00Z");
        beta["version_type"] = json!("beta");
        beta["changelog"] = json!(format!("{}🐾", "\"".repeat(4095)));
        req["versions"].as_array_mut().unwrap().push(beta);
    }
    let result = data(&req);
    let notes = result["releaseNotes"].as_array().unwrap();
    assert_eq!(notes.len(), 200);
    assert_eq!(notes[0]["id"], "b0000204");
    assert_eq!(notes[0]["intervening"], 1);
    assert_eq!(notes[0]["text"].as_str().unwrap().len(), 4095);
    assert_eq!(notes[0]["truncated"], true);
    assert_eq!(notes[199]["id"], "Newer123");
    assert_eq!(notes[199]["text"], "Read before upgrading.");
    assert_eq!(notes[199]["truncated"], false);
    let mut total = 0;
    for (i, note) in notes.iter().enumerate() {
        assert_eq!(note["id"], result["versions"][i]["id"]);
        if let Some(s) = note["text"].as_str() {
            assert!(s.len() <= 4096);
            total += s.len();
        } else {
            assert_eq!(note["truncated"], true);
        }
    }
    assert!(total <= 192 * 1024);
    assert!(notes[198]["text"].is_null());
    assert!(serde_json::to_vec(&result).unwrap().len() < 1024 * 1024);
}

#[test]
fn interval_includes_undisplayed_rows_and_too_large_notes_do_not_break_selection() {
    let mut req = request("detail");
    req["includeReleaseNotes"] = json!(true);
    req["currentVersion"] = json!("Older123");
    let mut target = version("Future12", "3.0", "2025-03-03T16:47:00Z");
    target["changelog"] = json!("x".repeat(500_000));
    req["versions"].as_array_mut().unwrap().push(target);
    for i in 0..205 {
        req["versions"].as_array_mut().unwrap().push(version(
            &format!("v{i:07}"),
            "2.0",
            "2025-01-02T12:00:00Z",
        ));
    }
    let result = data(&req);
    assert_eq!(
        result["releaseNotes"][0],
        json!({"id":"Future12","intervening":206,"text":null,"truncated":true})
    );
    assert_eq!(result["releaseNotes"][1]["intervening"], 1);
    assert_eq!(result["update"]["id"], "Future12");
}

#[test]
fn updates_resolve_each_pin_independently_even_when_legacy_or_stale() {
    let mut r = request("updates");
    r["versions"][0]["changelog"] = json!("No changelog or file info belongs in a summary");
    r["checks"] = json!([
        {"currentVersion":"Older123","gameVersion":"1.21.1","loader":"fabric"},
        {"currentVersion":null},{"currentVersion":"Gone0123"},
        {"currentVersion":"1.0","loader":"forge"},
        {"currentVersion":"Newer123"},
        {"currentVersion":"1.0","gameVersion":"LATEST"},
        {"currentVersion":"Older123","gameVersion":"1.21.2"},
        {"currentVersion":"Older123","loader":"unknown"},
        {},{"currentVersion":""},{"currentVersion":"x".repeat(10000)},
        {"currentVersion":"Older123"},
    ]);
    let old = json!({"id":"Older123","versionNumber":"1.0"});
    let new = json!({"id":"Newer123","versionNumber":"1.1"});
    let upgrade = json!({"status":"ok","current":old,"update":new});
    let unknown = json!({"status":"unknown","current":null,"update":null});
    let incompatible = json!({"status":"incompatible","current":old,"update":null});
    assert_eq!(
        data(&r),
        json!({
            "project":{"id":"Pack1234","title":"Sky Isles"},
            "results":[upgrade,unknown,unknown,incompatible,
               {"status":"ok","current":new,"update":null},upgrade,incompatible,incompatible,
               unknown,unknown,unknown,upgrade]
        })
    );
}

#[test]
fn updates_never_substitute_labels_or_stale_files_for_release_ids() {
    let mut r = request("updates");
    let mut hidden = version("Hidden12", "1.0", "2025-01-01T00:00:00Z");
    hidden["status"] = json!("unlisted");
    let mut bad = version("Broken12", "1.5", "2025-01-15T00:00:00Z");
    bad["files"][0]["url"] =
        json!("https://cdn.modrinth.com/data/Pack1234/versions/Newer123/Sky%20Isles.mrpack");
    let decoy = version("Decoy123", "Missed12", "2024-01-01T00:00:00Z");
    r["versions"]
        .as_array_mut()
        .unwrap()
        .extend([hidden, bad, decoy]);
    r["checks"] = json!([{"currentVersion":"Missed12"},{"currentVersion":"1.0"},
        {"currentVersion":"Hidden12"},{"currentVersion":"Broken12"},{"currentVersion":"Older123"}]);
    let reply = data(&r);
    for i in 0..4 {
        assert_eq!(
            reply["results"][i],
            json!({"status":"unknown","current":null,"update":null})
        );
    }
    assert_eq!(reply["results"][4]["update"]["id"], "Newer123");
}

#[test]
fn updates_keep_single_detail_parity_past_the_selector_cap() {
    let mut r = request("updates");
    let mut checks = Vec::new();
    for i in 0..222 {
        let mut v = version(
            &format!("P{i:07}"),
            &format!("2.{i}"),
            "2025-02-01T00:00:00Z",
        );
        v["version_type"] = json!("beta");
        r["versions"].as_array_mut().unwrap().push(v);
    }
    for (id, game, loader) in [
        ("Another1", "1.21.1", "forge"),
        ("Another2", "1.20.1", "fabric"),
        ("Another3", "1.21.1", "forge"),
    ] {
        let mut v = version(id, id, "2025-03-01T12:00:00Z");
        v["game_versions"] = json!([game]);
        v["loaders"] = json!([loader]);
        r["versions"].as_array_mut().unwrap().push(v);
    }
    for current in [
        "Older123", "Newer123", "P0000022", "Another1", "Another2", "Another3",
    ] {
        checks.push(json!({"currentVersion":current}));
    }
    r["checks"] = json!(checks);
    let batch = data(&r);
    r.as_object_mut().unwrap().remove("checks");
    r["op"] = json!("detail");
    for (i, check) in checks.iter().enumerate() {
        r["currentVersion"] = check["currentVersion"].clone();
        let detail = data(&r);
        let summary = &batch["results"][i];
        assert_eq!(summary["status"], "ok");
        for key in ["current", "update"] {
            assert_eq!(summary[key].is_null(), detail[key].is_null());
            for field in ["id", "versionNumber"] {
                assert_eq!(summary[key][field], detail[key][field]);
            }
        }
    }
    assert_eq!(batch["results"][0]["update"]["id"], "Newer123");
    assert!(batch["results"][2]["update"].is_null());
    assert!(batch["results"][5]["update"].is_null());
}

#[test]
fn updates_bound_both_frames_and_reject_mixed_controls() {
    let mut r = request("updates");
    fails(&r, "bad_request");
    for bad in [
        json!([]),
        json!(null),
        json!([null]),
        json!([["Older123", null, null]]),
        json!([{"currentVersion":4}]),
        json!([{"serverId":"not a worker field"}]),
        json!(vec![json!({}); 25]),
    ] {
        r["checks"] = bad;
        fails(&r, "bad_request");
    }
    for (key, value) in [
        ("loader", json!("forge")),
        ("currentVersion", json!("Older123")),
        ("includeReleaseNotes", json!(true)),
        ("requestedVersion", json!("Newer123")),
        ("legacy", json!(true)),
        ("filter", json!({})),
        ("versionId", json!("Older123")),
    ] {
        let mut malformed = request("updates");
        malformed["checks"] = json!([{}]);
        malformed[key] = value;
        fails(&malformed, "bad_request");
    }
    r["checks"] = json!([{"currentVersion":"Older123"}]);
    let duplicate = r.to_string().replace(
        "\"currentVersion\":",
        "\"currentVersion\":null,\"currentVersion\":",
    );
    assert_eq!(raw(duplicate.as_bytes())["code"], "bad_request");
    r["op"] = json!("detail");
    fails(&r, "bad_request");
    r["op"] = json!("updates");
    r["versions"][1]["project_id"] = json!("Other123");
    fails(&r, "conflict");
    r["versions"][1]["project_id"] = json!("Pack1234");
    r["checks"] = json!(vec![json!({"currentVersion":"Older123"}); 24]);
    r["versions"][0]["version_number"] = json!("\"".repeat(256));
    r["versions"][1]["version_number"] = json!("\\".repeat(256));
    let reply = data(&r);
    assert_eq!(reply["results"].as_array().unwrap().len(), 24);
    assert_eq!(reply["results"][23]["update"]["id"], "Newer123");
    assert!(reply.to_string().len() < 64 * 1024);
}
