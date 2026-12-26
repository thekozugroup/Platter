//! A verified, anonymous seekable file for one archive at a time.
//! Do not extract files or visit the download links in the index.
use super::{INVALID_INDEX, Metadata};
use crate::{Error, Result};
use flate2::{Decompress, FlushDecompress, Status};
use platter_zip::Directory;
use rawzip::{CompressionMethod, Crc32, FileReader, ZipEntry};
use sha2::{Digest, Sha512};
use std::io::{BufRead, BufReader, Read, Seek, Write};
use std::time::Instant;

const INDEX: &[u8] = b"modrinth.index.json";
const MAX_ENTRIES: u64 = 16_384;
const MAX_INDEX: u64 = 4 * 1024 * 1024;
const BAD_ARCHIVE: Error = Error::new(
    "service_unavailable",
    "The modpack archive is incomplete or does not match its published checksum.",
)
.pack_check(crate::PackCheck::Integrity);
const TEMP_SPACE: Error = Error::new(
    "service_unavailable",
    "Temporary storage is unavailable for this modpack comparison.",
)
.pack_check(crate::PackCheck::Scratch);

pub(super) fn receive(input: &mut impl Read, meta: &Metadata) -> Result<Directory> {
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
    Directory::open(file, meta.size, MAX_ENTRIES, meta.size, || true).map_err(|_| INVALID_INDEX)
}

pub(super) fn read_index(zip: &Directory) -> Result<Vec<u8>> {
    let mut buffer = vec![0; rawzip::RECOMMENDED_BUFFER_SIZE];
    let mut selected = None;
    let mut entries = zip.entries(&mut buffer);
    let mut local = vec![0; rawzip::RECOMMENDED_BUFFER_SIZE];
    while let Some(entry) = entries.next_entry().map_err(|_| INVALID_INDEX)? {
        if entry.file_path().as_bytes() != INDEX {
            continue;
        }
        // The root index must be unique, regular and bounded.
        if selected.is_some()
            || !matches!(entry.mode().value() & 0o170000, 0 | 0o100000)
            || !(1..=MAX_INDEX).contains(&entry.uncompressed_size_hint())
            || !(1..=2 * MAX_INDEX).contains(&entry.compressed_size_hint())
        {
            return Err(INVALID_INDEX);
        }
        let member = zip.member(&entry, &mut local).map_err(|_| INVALID_INDEX)?;
        selected = Some((member, entry.compression_method()));
    }

    let (entry, method) = selected.ok_or(INVALID_INDEX)?;
    let mut index = Vec::with_capacity(entry.reader().claim_verifier().uncompressed_size as usize);
    Decoder::new()
        .visit(&entry, method, None, |part| index.extend_from_slice(part))
        .ok_or(INVALID_INDEX)?;
    Ok(index)
}

/// One bounded buffer for either index bytes or a digest, with strict
/// stream termination and no allocation proportional to an override.
pub(super) struct Decoder {
    deflate: Decompress,
    block: Vec<u8>,
}

impl Decoder {
    pub(super) fn new() -> Self {
        Self {
            deflate: Decompress::new(false),
            block: vec![0; 64 * 1024],
        }
    }

    /// The caller bounds the declared decoded size before visiting. Reject
    /// any excess immediately, even if the compressed stream has more data.
    pub(super) fn visit(
        &mut self,
        member: &ZipEntry<'_, FileReader>,
        method: CompressionMethod,
        deadline: Option<Instant>,
        mut consume: impl FnMut(&[u8]),
    ) -> Option<()> {
        let raw = member.reader();
        let expected = raw.claim_verifier();
        let (start, end) = member.compressed_data_range();
        let mut input = BufReader::new(raw);
        let mut remaining = expected.uncompressed_size;
        let mut crc = Crc32::new();
        self.deflate.reset(false);
        loop {
            // Check progress even on compressed blocks with no output.
            if deadline.is_some_and(|end| Instant::now() >= end) {
                return None;
            }
            let chunk = input.fill_buf().ok()?;
            let (plain, used, done) = match method {
                CompressionMethod::STORE => (chunk, chunk.len(), chunk.is_empty()),
                CompressionMethod::DEFLATE => {
                    let decoder = &mut self.deflate;
                    let before = decoder.total_in();
                    let written = decoder.total_out();
                    // Allow one extra byte to detect excess, including on empty files.
                    let limit = self.block.len().min(remaining as usize + 1);
                    let status = decoder
                        .decompress(chunk, &mut self.block[..limit], FlushDecompress::None)
                        .ok()?;
                    let done = status == Status::StreamEnd;
                    if done && decoder.total_in() != end.checked_sub(start)? {
                        return None;
                    }
                    let bytes = &self.block[..(decoder.total_out() - written) as usize];
                    (bytes, (decoder.total_in() - before) as usize, done)
                }
                _ => return None,
            };
            remaining = remaining.checked_sub(plain.len() as u64)?;
            crc.update(plain);
            consume(plain);
            if done {
                return (remaining == 0 && crc.checksum() == expected.crc).then_some(());
            }
            if used == 0 && plain.is_empty() {
                return None;
            }
            input.consume(used);
        }
    }
}
