//! Build tool only. Package a static relay as a single-file, untagged Docker
//! image. The API can load it without a registry, a mutable tag, or a mount
//! from the host. Only the archive and the digest record enter the panel.
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{env, fs, io, path::PathBuf};
use tar::{Builder, Header};

const ENTRY: &str = "app/target/release/platter-net";
const MAX_BYTES: usize = 8 * 1024 * 1024;

fn digest(bytes: &[u8]) -> String {
    format!("sha256:{:x}", Sha256::digest(bytes))
}

fn file(archive: &mut Builder<Vec<u8>>, name: &str, data: &[u8], mode: u32) -> io::Result<()> {
    let mut header = Header::new_ustar();
    header.set_size(data.len() as u64);
    header.set_mode(mode);
    header.set_mtime(0);
    header.set_uid(0);
    header.set_gid(0);
    header.set_cksum();
    archive.append_data(&mut header, name, data)
}

fn blob(archive: &mut Builder<Vec<u8>>, data: &[u8], media: &str) -> io::Result<(String, Value)> {
    let id = digest(data);
    let name = format!("blobs/sha256/{}", &id[7..]);
    file(archive, &name, data, 0o644)?;
    Ok((
        name,
        json!({"mediaType": media, "digest": id, "size": data.len()}),
    ))
}

fn build(binary: &[u8], arch: &str) -> io::Result<(Vec<u8>, Value)> {
    if !binary.starts_with(b"\x7fELF") || binary.len() > MAX_BYTES {
        return Err(io::Error::other(
            "expected the Linux platter-net executable",
        ));
    }
    let mut layer = Builder::new(Vec::new());
    file(&mut layer, ENTRY, binary, 0o555)?;
    let layer = layer.into_inner()?;
    let mut bundle = Builder::new(Vec::new());
    let (layer_name, layer_ref) = blob(
        &mut bundle,
        &layer,
        "application/vnd.oci.image.layer.v1.tar",
    )?;
    let config = json!({
        "architecture": arch, "os": "linux",
        "config": {
            "Entrypoint": [format!("/{ENTRY}")], "Cmd":["rcon"], "User":"1001:1001",
            "Labels":{"sh.platter.component":"private-rcon"}
        },
        "rootfs":{"type":"layers","diff_ids":[layer_ref["digest"]]},
        "history":[{"created_by":"platter-image"}]
    });
    let (config_name, config_ref) = blob(
        &mut bundle,
        &serde_json::to_vec(&config)?,
        "application/vnd.oci.image.config.v1+json",
    )?;
    let media = "application/vnd.oci.image.manifest.v1+json";
    let manifest =
        json!({"schemaVersion":2,"mediaType":media,"config":config_ref,"layers":[layer_ref]});
    let (_, manifest_ref) = blob(&mut bundle, &serde_json::to_vec(&manifest)?, media)?;
    let index = json!({"schemaVersion":2,"mediaType":"application/vnd.oci.image.index.v1+json","manifests":[manifest_ref]});
    file(
        &mut bundle,
        "oci-layout",
        br#"{"imageLayoutVersion":"1.0.0"}"#,
        0o644,
    )?;
    file(
        &mut bundle,
        "index.json",
        &serde_json::to_vec(&index)?,
        0o644,
    )?;
    // Older Docker engines consume manifest.json. Both formats reference
    // exactly the same two blobs. Do not assign or overwrite a local tag.
    let legacy = json!([{"Config":config_name,"RepoTags":[],"Layers":[layer_name]}]);
    file(
        &mut bundle,
        "manifest.json",
        &serde_json::to_vec(&legacy)?,
        0o644,
    )?;
    let bytes = bundle.into_inner()?;
    // Classic Docker keys by image config, containerd-backed engines can
    // address a manifest or index. All three are part of the same immutable bundle.
    let meta = json!({
        "image":config_ref["digest"],
        "manifest":manifest_ref["digest"],
        "index":digest(&serde_json::to_vec(&index)?),
        "archive":digest(&bytes),
        "bytes":bytes.len()
    });
    Ok((bytes, meta))
}

fn main() -> io::Result<()> {
    let mut args = env::args_os().skip(1);
    let (Some(input), Some(dir), None) = (args.next(), args.next(), args.next()) else {
        return Err(io::Error::other(
            "usage: platter-image EXECUTABLE OUTPUT_DIR",
        ));
    };
    let arch = match env::consts::ARCH {
        "x86_64" => "amd64",
        "aarch64" => "arm64",
        "x86" => "386",
        "powerpc64" if cfg!(target_endian = "little") => "ppc64le",
        "powerpc64" => "ppc64",
        other => other,
    };
    let (archive, metadata) = build(&fs::read(input)?, arch)?;
    let dir = PathBuf::from(dir);
    fs::write(dir.join("platter-net.tar"), archive)?;
    fs::write(dir.join("platter-net.json"), serde_json::to_vec(&metadata)?)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{collections::BTreeMap, io::Read};

    fn contents(bytes: &[u8]) -> BTreeMap<String, Vec<u8>> {
        let mut result = BTreeMap::new();
        for item in tar::Archive::new(bytes).entries().unwrap() {
            let mut entry = item.unwrap();
            let path = entry.path().unwrap().to_str().unwrap().to_owned();
            let mut data = Vec::new();
            entry.read_to_end(&mut data).unwrap();
            assert!(result.insert(path, data).is_none());
        }
        result
    }

    #[test]
    fn the_archive_is_reproducible_and_loads_one_untagged_executable() {
        let sample = b"\x7fELFtest";
        let (bytes, record) = build(sample, "arm64").unwrap();
        assert_eq!(build(sample, "arm64").unwrap().0, bytes);
        assert_eq!(record["archive"], digest(&bytes));
        let files = contents(&bytes);
        let legacy: Value = serde_json::from_slice(&files["manifest.json"]).unwrap();
        assert_eq!(legacy[0]["RepoTags"], json!([]));
        let cfg = &files[legacy[0]["Config"].as_str().unwrap()];
        assert_eq!(record["image"], digest(cfg));
        let parsed: Value = serde_json::from_slice(cfg).unwrap();
        assert_eq!(parsed["architecture"], "arm64");
        assert_eq!(parsed["config"]["User"], "1001:1001");
        let layer = &files[legacy[0]["Layers"][0].as_str().unwrap()];
        assert_eq!(parsed["rootfs"]["diff_ids"][0], digest(layer));
        assert_eq!(
            contents(layer),
            BTreeMap::from([(ENTRY.into(), sample.to_vec())])
        );
        let oci: Value = serde_json::from_slice(&files["index.json"]).unwrap();
        assert_eq!(record["index"], digest(&files["index.json"]));
        assert_eq!(record["manifest"], oci["manifests"][0]["digest"]);
        let path = oci["manifests"][0]["digest"]
            .as_str()
            .unwrap()
            .replace(':', "/");
        let manifest: Value = serde_json::from_slice(&files[&format!("blobs/{path}")]).unwrap();
        assert_eq!(manifest["config"]["digest"], record["image"]);
        assert_eq!(manifest["layers"][0]["digest"], digest(layer));
        assert!(build(b"wrong image", "amd64").is_err());
    }
}
