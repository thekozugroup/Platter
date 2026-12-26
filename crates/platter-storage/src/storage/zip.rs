//! File browser only. ZIP's directory may list files in any order. Validate
//! exact record boundaries before decoding each stream into the private Stage.
use super::{
    CORRUPT, LIMIT, MAX_ENTRIES, MAX_METADATA, Stage, UNSAFE, archive, browser, caller_connected,
    compressed_limit,
};
use crate::{Error, Result};
use flate2::{Decompress, FlushDecompress, Status};
use platter_zip::Directory;
use rawzip::CompressionMethod;
use rawzip::time::{UtcDateTime, ZipDateTimeKind};
use std::fs::File;
use std::io::{self, BufRead, BufReader, Read};
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

const UNSUPPORTED: Error = Error::new(
    "bad_request",
    "Choose an unencrypted ZIP with stored or deflated files and folders.",
);

impl From<platter_zip::Error> for Error {
    fn from(error: platter_zip::Error) -> Self {
        match error {
            platter_zip::Error::Corrupt => CORRUPT,
            platter_zip::Error::Unsupported => UNSUPPORTED,
            platter_zip::Error::Unsafe => UNSAFE,
            platter_zip::Error::Limit => LIMIT,
            platter_zip::Error::Cancelled => Error::new("conflict", "Extraction was cancelled."),
        }
    }
}

fn path(bytes: &[u8], destination: &Path) -> Result<PathBuf> {
    let name = std::str::from_utf8(bytes).map_err(|_| UNSAFE)?;
    let text = name.strip_suffix('/').unwrap_or(name);
    let text = text.strip_prefix("./").unwrap_or(text);
    if text.is_empty()
        || text.contains([':', '\\'])
        || text.chars().any(char::is_control)
        || text.split('/').any(|p| matches!(p, "" | "." | ".."))
    {
        return Err(UNSAFE);
    }
    let relative = archive::relative(text.as_bytes())?;
    browser::validate(&destination.join(&relative))?;
    Ok(relative)
}

fn mode(attributes: u32, directory: bool) -> u32 {
    let unix = attributes >> 16;
    if unix != 0 {
        unix & 0o777
    } else if directory {
        0o755
    } else if attributes & 1 != 0 {
        0o444
    } else {
        0o644
    }
}

fn modified(time: ZipDateTimeKind) -> Option<SystemTime> {
    // DOS timestamps carry no time zone. Interpret them consistently in UTC.
    let utc = UtcDateTime::from_components(
        time.year(),
        time.month(),
        time.day(),
        time.hour(),
        time.minute(),
        time.second(),
        time.nanosecond(),
    )?;
    UNIX_EPOCH.checked_add(Duration::new(
        utc.to_unix().try_into().ok()?,
        utc.nanosecond(),
    ))
}

// Read exactly one raw deflate stream. A short input is not a successful
// EOF, even if the author supplied a matching CRC for a partial payload.
struct Deflated<'a, R> {
    reader: BufReader<R>,
    decoder: &'a mut Decompress,
    expected: u64,
    finished: bool,
}

impl<R: Read> Read for Deflated<'_, R> {
    fn read(&mut self, output: &mut [u8]) -> io::Result<usize> {
        if output.is_empty() || self.finished {
            return Ok(0);
        }
        let invalid = || io::Error::from(io::ErrorKind::InvalidData);
        loop {
            let bytes = self.reader.fill_buf()?;
            let before = self.decoder.total_in();
            let written = self.decoder.total_out();
            let status = self
                .decoder
                .decompress(bytes, output, FlushDecompress::None)
                .map_err(|_| invalid())?;
            let consumed = (self.decoder.total_in() - before) as usize;
            let produced = (self.decoder.total_out() - written) as usize;
            self.reader.consume(consumed);
            // Stage also polls on output. A long sequence of empty DEFLATE
            // blocks can consume megabytes of input without emitting a byte.
            const PROGRESS: u64 = 16 * 1024 * 1024;
            if before / PROGRESS != self.decoder.total_in() / PROGRESS {
                caller_connected().map_err(|_| io::Error::other("Extraction cancelled"))?;
            }
            if status == Status::StreamEnd {
                if self.decoder.total_in() != self.expected {
                    return Err(invalid());
                }
                self.finished = true;
            }
            if produced > 0 || self.finished {
                return Ok(produced);
            }
            if consumed == 0 {
                return Err(invalid());
            }
        }
    }
}

pub(super) fn extract(file: File, destination: &Path, stage: &mut Stage) -> Result<()> {
    let size = file.metadata()?.len();
    if size > compressed_limit(stage.max_bytes) {
        return Err(LIMIT);
    }
    let zip = Directory::open(file, size, MAX_ENTRIES, MAX_METADATA, || {
        caller_connected().is_ok()
    })?;
    stage.metadata(zip.metadata())?;
    let mut central = vec![0; rawzip::RECOMMENDED_BUFFER_SIZE];
    let mut entries = zip.entries(&mut central);
    let mut local_buffer = vec![0; rawzip::RECOMMENDED_BUFFER_SIZE];
    let mut decoder = Decompress::new(false);
    let mut expansion = size.saturating_mul(1100).saturating_add(16 * 1024 * 1024);
    let mut count = 0u64;
    while let Some(record) = entries.next_entry().map_err(|_| CORRUPT)? {
        if count.is_multiple_of(4096) {
            caller_connected()?;
        }
        count += 1;
        if count > zip.count() {
            return Err(CORRUPT);
        }
        let method = record.compression_method();
        let plain = record.uncompressed_size_hint();
        if plain > expansion {
            return Err(LIMIT);
        }
        expansion -= plain;
        let relative = path(record.file_path().as_bytes(), destination)?;
        let member = zip.member(&record, &mut local_buffer)?;
        let mode = mode(record.external_attributes(), record.is_dir());
        let modified = modified(record.last_modified());
        let mut raw = member.reader();
        let mut deflated;
        let input: &mut dyn Read = if method == CompressionMethod::DEFLATE {
            decoder.reset(false);
            deflated = Deflated {
                reader: BufReader::new(&mut raw),
                decoder: &mut decoder,
                expected: record.compressed_size_hint(),
                finished: false,
            };
            &mut deflated
        } else {
            &mut raw
        };
        let mut verified = member.verifying_reader(input);
        if record.is_dir() {
            stage.directory(&relative, mode, modified, false)?;
        } else {
            stage.file(&relative, plain, mode, modified, &mut verified)?;
        }
        // Stage reads exactly the claimed length. Force the end marker,
        // including for directories and empty files, before publication.
        if verified.read(&mut [0]).map_err(|_| CORRUPT)? != 0 {
            return Err(CORRUPT);
        }
    }
    if count != zip.count() {
        return Err(CORRUPT);
    }
    Ok(())
}
