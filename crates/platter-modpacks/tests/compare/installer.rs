use super::{INDEX, archive, compare, extended, index, pack, rejected, row};
use serde_json::{Value, json};

#[test]
fn detects_reused_safe_indexed_jars_independently_of_the_general_path_sample() {
    let mut old = vec![];
    let mut new = vec![];
    for i in 0..40 {
        for path in [format!("config/{i:02}.json"), format!("mods/{i:02}.JAR")] {
            let mut item = row(&path);
            old.push(item.clone());
            item["hashes"]["sha512"] = json!("dd".repeat(64));
            new.push(item);
        }
    }
    let old = pack(&index(json!(old)));
    let new = pack(&index(json!(new)));
    let result = extended(&old, &new);
    let data = &result["data"];
    assert_eq!(data["changed"]["count"], 80);
    assert_eq!(data["changed"]["paths"][29], "config/29.json");
    assert_eq!(data["reusedJars"]["count"], 40);
    assert_eq!(data["reusedJars"]["paths"].as_array().unwrap().len(), 30);
    assert_eq!(data["reusedJars"]["paths"][29], "mods/29.JAR");
    let legacy = compare(&old, &new);
    assert!(legacy["data"].get("reusedJars").is_none());
    assert!(legacy["data"].get("serverProperties").is_none());
}

#[test]
fn excludes_role_only_changes_client_only_hidden_nested_and_bundled_files() {
    let mut old = index(json!([
        row("mods/role.jar"),
        row("mods/size.jar"),
        row("mods/client.jar"),
        row("mods/.hidden.jar"),
        row("mods/deeper/not-direct.jar"),
        row("mods/optional.jar"),
        row("plugins/x.jar"),
        row("mods/role-no-common.jar")
    ]));
    old["files"][2]["env"] = json!({"server":"unsupported"});
    old["files"][5]["env"] = json!({"server":"optional"});
    let mut new = old.clone();
    for item in new["files"].as_array_mut().unwrap() {
        item["fileSize"] = json!(33);
    }
    for i in [0, 7] {
        new["files"][i]["env"] = json!({"server":"optional"});
        new["files"][i]["fileSize"] = json!(32);
    }
    new["files"][7]["hashes"] = json!({"sha1":"f".repeat(40)});
    let zip = |doc: &Value, value: &[u8]| {
        archive(
            &[
                (INDEX, doc.to_string().as_bytes()),
                ("overrides/mods/internal.jar", value),
            ],
            true,
        )
    };
    let current = zip(&old, b"old");
    let result = extended(&current, &zip(&new, b"new"));
    assert_eq!(
        result["data"]["reusedJars"],
        json!({"count":2,"paths":["mods/optional.jar","mods/size.jar"]})
    );
    new["files"][7]["env"] = json!({"server":"required"});
    rejected(extended(&current, &zip(&new, b"new")));
}

#[test]
fn properties_use_effective_archive_paths_without_exposing_data() {
    let simple = |files: &[(&str, &[u8])]| {
        let doc = index(json!([])).to_string();
        let mut entries = vec![(INDEX, doc.as_bytes())];
        entries.extend_from_slice(files);
        archive(&entries, true)
    };
    let none = simple(&[("client-overrides/server.properties", b"client")]);
    let current = simple(&[("overrides/server.properties", b"private")]);
    let same = simple(&[
        ("overrides/server.properties", b"shadowed"),
        ("server-overrides/server.properties", b"private"),
    ]);
    let changed = simple(&[("server-overrides/server.properties", b"updated")]);
    let alias = simple(&[("server-overrides/SERVER.PROPERTIES", b"alias")]);
    let unsafe_tree = simple(&[("overrides/../unsafe", b"unsafe")]);
    let indexed = pack(&index(json!([row("server.properties")])));
    let mut other = row("server.properties");
    other["fileSize"] = json!(34);
    let other = pack(&index(json!([other])));
    for (first, next, expected) in [
        (&none, &none, Value::Null),
        (&none, &current, json!("supplied")),
        (&current, &same, json!("supplied")),
        (&same, &changed, json!("changed")),
        (&indexed, &other, json!("changed")),
        (&indexed, &changed, json!("supplied")),
        (&changed, &indexed, json!("supplied")),
        (&indexed, &none, json!("removed")),
        (&current, &none, json!("removed")),
        (&alias, &none, json!("unavailable")),
        (&none, &unsafe_tree, json!("unavailable")),
    ] {
        let result = extended(first, next);
        assert_eq!(result["ok"], true);
        assert_eq!(result["data"].get("serverProperties"), Some(&expected));
        assert!(!result.to_string().contains("private"));
    }
}
