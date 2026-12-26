//! The private opt-in must never change a public comparison or leak fingerprints.
use super::{INDEX, archive, extended, header, index, invoke};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

fn planned(current: &[u8], target: &[u8]) -> Value {
    let mut options = header(current, target);
    options["includeOverrides"] = json!(true);
    options["includeConfigPlan"] = json!(true);
    invoke(&options.to_string(), current, target)
}

fn digest(bytes: &[u8]) -> Value {
    json!({"size":bytes.len(),"sha256":format!("{:x}",Sha256::digest(bytes))})
}

#[test]
fn uses_effective_server_config_fingerprints_only_with_explicit_opt_in() {
    let doc = index(json!([])).to_string();
    let first = archive(
        &[
            (INDEX, doc.as_bytes()),
            ("overrides/config/mod/a.cfg", b"first"),
            ("server-overrides/config/mod/a.cfg", b"current"),
            ("overrides/config/old", b""),
            ("client-overrides/config/skip", b"skip"),
            ("overrides/defaultconfigs/", b""),
            ("overrides/server.properties", b"skip"),
            ("overrides/other/config/b.cfg", b"skip"),
        ],
        true,
    );
    let next = archive(
        &[
            (INDEX, doc.as_bytes()),
            ("overrides/config/mod/a.cfg", b"target"),
            ("overrides/defaultconfigs/🌍.toml", b"new"),
        ],
        false,
    );
    let plain = extended(&first, &next);
    assert!(plain["data"].get("configPlan").is_none());
    assert!(!plain.to_string().contains("sha256"));
    let mut result = planned(&first, &next);
    let plan = result["data"]
        .as_object_mut()
        .unwrap()
        .remove("configPlan")
        .unwrap();
    assert_eq!(plain, result);
    assert_eq!(
        plan,
        json!({
            "entries":[
                {"path":"config/mod/a.cfg","current":digest(b"current"),"target":digest(b"target")},
                {"path":"config/old","current":digest(b"")},
                {"path":"defaultconfigs/🌍.toml","target":digest(b"new")}
            ],
            "omitted":0
        })
    );
    let mut bad = header(&first, &next);
    bad["includeConfigPlan"] = json!(true);
    assert_eq!(
        invoke(&bad.to_string(), &first, &next)["code"],
        "bad_request"
    );
    bad["includeConfigPlan"] = json!(false);
    assert!(
        invoke(&bad.to_string(), &first, &next)["data"]
            .get("configPlan")
            .is_none()
    );
}

#[test]
fn distinguishes_unavailable_overrides_from_empty_config() {
    let doc = index(json!([])).to_string();
    let empty = archive(&[(INDEX, doc.as_bytes())], false);
    let unsafe_zip = archive(
        &[(INDEX, doc.as_bytes()), ("overrides/config/../file", b"x")],
        true,
    );
    for (a, b) in [(&empty, &unsafe_zip), (&unsafe_zip, &empty)] {
        let result = planned(a, b);
        assert_eq!(result["ok"], true);
        for key in ["configPlan", "overrides"] {
            assert_eq!(result["data"].get(key), Some(&Value::Null));
        }
    }
    assert_eq!(
        planned(&empty, &empty)["data"]["configPlan"],
        json!({"entries":[],"omitted":0})
    );
}

#[test]
fn omits_hidden_long_and_ambiguous_union_paths_without_losing_the_diff() {
    let doc = index(json!([])).to_string();
    let first = archive(
        &[
            (INDEX, doc.as_bytes()),
            ("overrides/config/.hidden/a", b"x"),
            ("overrides/config/a/.private", b"x"),
            ("overrides/config/Old", b"x"),
            ("overrides/defaultconfigs/x", b"x"),
            ("overrides/config/sub", b"x"),
            ("overrides/config/case", b"x"),
            (&format!("overrides/config/{}", "a".repeat(256)), b"x"),
            (
                &format!("overrides/config/{}/{}", "a".repeat(200), "b".repeat(150)),
                b"x",
            ),
            (&format!("overrides/config/{}a", "a/".repeat(15)), b"x"),
            ("overrides/config/ok.cfg", b"kept"),
        ],
        false,
    );
    let target = archive(
        &[
            (INDEX, doc.as_bytes()),
            ("overrides/config/old", b"y"),
            ("overrides/defaultconfigs/X/sub", b"y"),
            ("overrides/config/sub/b", b"y"),
            ("overrides/CONFIG/CASE", b"outside"),
            ("overrides/config/.hidden/a", b"y"),
        ],
        false,
    );
    let result = planned(&first, &target);
    assert!(result["data"]["overrides"].is_object());
    assert_eq!(
        result["data"]["configPlan"],
        json!({"omitted":12,"entries":[{"path":"config/ok.cfg","current":digest(b"kept")}]})
    );
}

#[test]
fn counts_omissions_after_sorting_and_caps_adversarial_escaped_names() {
    let doc = index(json!([])).to_string();
    let names: Vec<_> = (0..520)
        .rev()
        .map(|n| {
            format!(
                "overrides/config/{}/{n:03}{}",
                "\"".repeat(200),
                "\"".repeat(141)
            )
        })
        .collect();
    let mut input = vec![(INDEX, doc.as_bytes())];
    input.extend(names.iter().map(|p| (p.as_str(), b"x".as_slice())));
    let zip = archive(&input, true);
    let result = planned(&zip, &zip);
    let plan = &result["data"]["configPlan"];
    assert_eq!(plan["omitted"], 8);
    let rows = plan["entries"].as_array().unwrap();
    assert_eq!(rows.len(), 512);
    assert_eq!(rows[0]["path"], &names[519]["overrides/".len()..]);
    assert_eq!(rows[511]["path"], &names[8]["overrides/".len()..]);
    assert!(plan.to_string().len() < 512 * 1024);
}
