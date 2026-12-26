//! A verified, anonymous seekable file for one archive at a time.
//! Do not extract files or visit the download links in the index.
use super::{INVALID_INDEX, Metadata};
use crate::{Error, Result};
use flate2::{Decompress, FlushDecompress, Status};
use platter_zip::Directory;
use rawzip::CompressionMethod;
use sha2::{Digest, Sha512};
use std::io::{Read, Seek, Write};

const INDEX: &[u8] = b"modrinth.index.json";
const MAX_ENTRIES: u64 = 16_384;
const MAX_INDEX: u64 = 4 * 1024 * 1024;
const BAD_ARCHIVE: Error = Error::new(
    "service_unavailable",
    "The modpack archive is incomplete or does not match its published checksum.",
);
const TEMP_SPACE: Error = Error::new(
    "service_unavailable",
    "Temporary storage is unavailable for this modpack comparison.",
);

pub(super) fn read_index(input: &mut impl Read, meta: &Metadata) -> Result<Vec<u8>> {
    let mut file = tempfile::tempfile().map_err(|_| TEMP_SPACE)?;
    let mut hash = Sha512::new();
    let mut buffer = vec![0; 64 * 1024];
    let mut body = input.take(meta.size);
    while body.limit() > 0 {
        let count = body.read(&mut buffer).map_err(|_| BAD_ARCHIVE)?;
        if count == 0 {
            return Err(BAD_ARCHIVE);
        }
        hash.update(&buffer[..count]);
        file.write_all(&buffer[..count]).map_err(|_| TEMP_SPACE)?;
    }
    if !format!("{:x}", hash.finalize()).eq_ignore_ascii_case(&meta.sha512) {
        return Err(BAD_ARCHIVE);
    }

    file.rewind().map_err(|_| TEMP_SPACE)?;
    buffer.resize(rawzip::RECOMMENDED_BUFFER_SIZE, 0);
    let zip = Directory::open(file, meta.size, MAX_ENTRIES, meta.size, || true)
        .map_err(|_| INVALID_INDEX)?;
    let mut selected = None;
    let mut entries = zip.entries(&mut buffer);
    let mut local = vec![0; rawzip::RECOMMENDED_BUFFER_SIZE];
    while let Some(entry) = entries.next_entry().map_err(|_| INVALID_INDEX)? {
        if entry.file_path().as_bytes() != INDEX {
            continue;
        }
        // Verify just the unique root index. No override data is decoded.
        if selected.is_some()
            || !matches!(entry.mode().value() & 0o170000, 0 | 0o100000)
            || !(1..=MAX_INDEX).contains(&entry.uncompressed_size_hint())
            || !(1..=2 * MAX_INDEX).contains(&entry.compressed_size_hint())
        {
            return Err(INVALID_INDEX);
        }
        let member = zip.member(&entry, &mut local).map_err(|_| INVALID_INDEX)?;
        selected = Some((
            member,
            entry.compression_method(),
            entry.compressed_size_hint(),
        ));
    }

    let (entry, method, length) = selected.ok_or(INVALID_INDEX)?;
    let mut reader = entry.reader();
    let expected = reader.claim_verifier();
    let mut data = vec![0; length as usize];
    reader.read_exact(&mut data).map_err(|_| INVALID_INDEX)?;
    let index = match method {
        CompressionMethod::STORE => data,
        CompressionMethod::DEFLATE => {
            // The extra byte lets a valid stream terminate even when the
            // declared output fills the entire allowed buffer.
            let mut plain = vec![0; expected.uncompressed_size as usize + 1];
            let mut decoder = Decompress::new(false);
            let status = decoder
                .decompress(&data, &mut plain, FlushDecompress::Finish)
                .map_err(|_| INVALID_INDEX)?;
            if status != Status::StreamEnd || decoder.total_in() != length {
                return Err(INVALID_INDEX);
            }
            plain.truncate(decoder.total_out() as usize);
            plain
        }
        _ => return Err(INVALID_INDEX),
    };
    if index.len() as u64 != expected.uncompressed_size || rawzip::crc32(&index) != expected.crc {
        return Err(INVALID_INDEX);
    }
    Ok(index)
}
