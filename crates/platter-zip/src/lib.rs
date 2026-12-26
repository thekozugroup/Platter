//! Checked ZIP record boundaries for Platter's read-only archive consumers.
//! Read only the central directory on open. Local headers and descriptors
//! are checked on demand. Callers must validate paths before filesystem use,
//! enforce their own expansion limits, and verify decoded length and CRC.
use rawzip::extra_fields::{ExtraFieldId as Id, ExtraFields};
use rawzip::{
    CompressionMethod, FileReader, ReaderAt, ZipArchive, ZipEntries, ZipEntry, ZipFileHeaderRecord,
};
use std::fs::File;

#[derive(Debug, PartialEq, Eq)]
pub enum Error {
    Corrupt,
    Unsupported,
    Unsafe,
    Limit,
    Cancelled,
}
use Error::{Corrupt, Limit, Unsafe, Unsupported};
type Result<T> = std::result::Result<T, Error>;

pub struct Directory {
    zip: ZipArchive<FileReader>,
    offsets: Vec<u64>,
    metadata: u64,
}

impl Directory {
    /// A million entries cost at most 8 MiB of offsets. The caller sets a
    /// tighter cap for smaller formats and can cancel long directory scans.
    pub fn open(
        file: File,
        size: u64,
        max_entries: u64,
        max_metadata: u64,
        mut connected: impl FnMut() -> bool,
    ) -> Result<Self> {
        let mut buffer = vec![0; rawzip::RECOMMENDED_BUFFER_SIZE];
        let zip = ZipArchive::from_file(file, &mut buffer).map_err(|_| Corrupt)?;
        let count = zip.entries_hint();
        if zip.end_offset() != size || count == 0 {
            return Err(Corrupt);
        }
        let directory_bytes = size.checked_sub(zip.directory_offset()).ok_or(Corrupt)?;
        if count > max_entries.min(1_000_000) || directory_bytes > max_metadata {
            return Err(Limit);
        }
        if count * 46 > directory_bytes {
            return Err(Corrupt);
        }
        let mut offsets = Vec::with_capacity(count as usize + 1);
        let mut entries = zip.entries(&mut buffer);
        let mut metadata = size;
        while let Some(entry) = entries.next_entry().map_err(|_| Corrupt)? {
            if offsets.len().is_multiple_of(4096) && !connected() {
                return Err(Error::Cancelled);
            }
            if offsets.len() as u64 >= count
                || entry.local_header_offset() >= zip.directory_offset()
            {
                return Err(Corrupt);
            }
            metadata = metadata
                .checked_sub(entry.compressed_size_hint())
                .ok_or(Corrupt)?;
            offsets.push(entry.local_header_offset());
        }
        if offsets.len() as u64 != count || metadata < directory_bytes {
            return Err(Corrupt);
        }
        check_end(&zip, entries.next_offset())?;
        if metadata > max_metadata {
            return Err(Limit);
        }
        offsets.sort_unstable();
        if offsets.first() != Some(&0) || offsets.windows(2).any(|s| s[0] == s[1]) {
            return Err(Corrupt);
        }
        offsets.push(zip.directory_offset());
        Ok(Self {
            zip,
            offsets,
            metadata,
        })
    }

    /// Total header, descriptor and directory bytes, excluding compressed payloads.
    pub fn metadata(&self) -> u64 {
        self.metadata
    }
    pub fn count(&self) -> u64 {
        self.zip.entries_hint()
    }
    pub fn entries<'a, 'b>(&'a self, buffer: &'b mut [u8]) -> ZipEntries<'a, 'b, FileReader> {
        self.zip.entries(buffer)
    }

    /// Verify one member, including the boundary before the next local record.
    /// No prefixes, gaps, overlapping payloads, encryption or links are supported.
    pub fn member(
        &self,
        record: &ZipFileHeaderRecord<'_>,
        buffer: &mut [u8],
    ) -> Result<ZipEntry<'_, FileReader>> {
        let zip = &self.zip;
        let starts = &self.offsets;
        let method = record.compression_method();
        let flags = record.flags();
        // Compression hints (bits 1/2), data descriptor (3) and UTF-8 (11).
        if flags.bits() & !0x080e != 0
            || !matches!(
                method,
                CompressionMethod::STORE | CompressionMethod::DEFLATE
            )
        {
            return Err(Unsupported);
        }
        let length = record.compressed_size_hint();
        let plain = record.uncompressed_size_hint();
        // Info-ZIP may retain compression hints on tiny files it ultimately
        // stores uncompressed. The local flags and both lengths must still agree.
        if (method == CompressionMethod::STORE && length != plain)
            || (record.is_dir() && plain != 0)
        {
            return Err(Corrupt);
        }
        let name = record.file_path().as_bytes();
        check_type(record.external_attributes(), record.is_dir())?;
        // rawzip keeps the starting disk private. Require disk zero in the
        // fixed central header even when the archive advertises one disk.
        let at = record
            .central_directory_offset()
            .checked_add(34)
            .ok_or(Corrupt)?;
        let mut disk = [0; 2];
        zip.get_ref()
            .read_exact_at(&mut disk, at)
            .map_err(|_| Corrupt)?;
        if disk != [0; 2] {
            return Err(Corrupt);
        }
        let central64 = extras(record.extra_fields(), name)?;
        let member = zip.get_entry(record.wayfinder()).map_err(|_| Corrupt)?;
        let offset = record.local_header_offset();
        let index = starts.binary_search(&offset).map_err(|_| Corrupt)?;
        let boundary = *starts.get(index + 1).ok_or(Corrupt)?;
        let (_, end) = member.compressed_data_range();
        let trailing = boundary.checked_sub(end).ok_or(Corrupt)?;
        descriptor(zip.get_ref(), end, trailing, record)?;

        let local = member.local_header(buffer).map_err(|_| Corrupt)?;
        if local.flags() != flags
            || local.compression_method() != method
            || local.file_path().as_bytes() != name
        {
            return Err(Corrupt);
        }
        let local64 = extras(local.extra_fields(), name)?;
        let placeholder = |value: u64, expected: u64| {
            value == expected || (flags.has_data_descriptor() && value == 0)
        };
        // A non-seekable writer can reserve *both* 64-bit sizes in the
        // local header, then fit the final sizes into ordinary 32-bit
        // central fields. An offset-only ZIP64 extra isn't this signal.
        if let Some(sizes) = local64 {
            if sizes.len() != 16
                || (trailing != 0 && trailing < 20)
                || !placeholder(
                    u64::from_le_bytes(sizes[..8].try_into().map_err(|_| Corrupt)?),
                    plain,
                )
                || !placeholder(
                    u64::from_le_bytes(sizes[8..].try_into().map_err(|_| Corrupt)?),
                    length,
                )
            {
                return Err(Corrupt);
            }
        } else if trailing >= 20 && (central64.is_none() || plain.max(length) < u64::from(u32::MAX))
        {
            return Err(Corrupt);
        }
        if !placeholder(local.crc32().into(), record.crc32().into())
            || !placeholder(local.compressed_size_hint(), length)
            || !placeholder(local.uncompressed_size_hint(), plain)
        {
            return Err(Corrupt);
        }
        Ok(member)
    }
}
// rawzip can repair a broken directory offset when opening self-extracting
// archives. We require a single disk, no prelude and consistent declarations.
// ZIP64 may use all-ones sentinels in the corresponding classic fields.
fn check_end(zip: &ZipArchive<FileReader>, end: u64) -> Result<()> {
    let mut trailer = [0; 22];
    zip.get_ref()
        .read_exact_at(&mut trailer, zip.eocd_offset())
        .map_err(|_| Corrupt)?;
    let extended = end < zip.eocd_offset();
    let matches = |field: &[u8], expected: u64| {
        (extended && field.iter().all(|b| *b == 255))
            || (expected < (1u64 << (field.len() * 8))
                && field == &expected.to_le_bytes()[..field.len()])
    };
    let bytes = end.checked_sub(zip.directory_offset()).ok_or(Corrupt)?;
    if end > zip.eocd_offset()
        || trailer[4..8] != [0; 4]
        || !matches(&trailer[8..10], zip.entries_hint())
        || !matches(&trailer[10..12], zip.entries_hint())
        || !matches(&trailer[12..16], bytes)
        || !matches(&trailer[16..20], zip.directory_offset())
    {
        return Err(Corrupt);
    }
    if extended {
        // The ZIP64 record starts immediately after the directory. Do not
        // accept a repaired offset in the larger record either.
        let mut record = [0; 56];
        zip.get_ref()
            .read_exact_at(&mut record, end)
            .map_err(|_| Corrupt)?;
        let mut locator = [0; 20];
        let at = zip.eocd_offset().checked_sub(20).ok_or(Corrupt)?;
        zip.get_ref()
            .read_exact_at(&mut locator, at)
            .map_err(|_| Corrupt)?;
        let length = at
            .checked_sub(end)
            .and_then(|n| n.checked_sub(12))
            .ok_or(Corrupt)?;
        if record[..4] != *b"PK\x06\x06"
            || length < 44
            || record[4..12] != length.to_le_bytes()
            || locator[..8] != *b"PK\x06\x07\0\0\0\0"
            || locator[8..16] != end.to_le_bytes()
            || locator[16..20] != 1u32.to_le_bytes()
            || record[16..24] != [0; 8]
            || record[24..32] != zip.entries_hint().to_le_bytes()
            || record[32..40] != zip.entries_hint().to_le_bytes()
            || record[40..48] != bytes.to_le_bytes()
            || record[48..56] != zip.directory_offset().to_le_bytes()
        {
            return Err(Corrupt);
        }
    }
    Ok(())
}

fn extras<'a>(mut fields: ExtraFields<'a>, name: &[u8]) -> Result<Option<&'a [u8]>> {
    let mut zip64 = None;
    let mut alternate = false;
    for (kind, data) in fields.by_ref() {
        match kind {
            Id::ZIP64 if zip64.is_none() && matches!(data.len(), 8 | 12 | 16 | 20 | 24 | 28) => {
                zip64 = Some(data)
            }
            Id::EXTENDED_TIMESTAMP
            | Id::NTFS
            | Id::INFO_ZIP_UNIX_ORIGINAL
            | Id::INFO_ZIP_UNIX
            | Id::INFO_ZIP_UNIX_UID_GID
            | Id::INFO_ZIP_UNICODE_COMMENT
            | Id::JAVA_JAR => {}
            // Never let a secondary spelling replace a validated name.
            Id::INFO_ZIP_UNICODE_PATH
                if !alternate
                    && data.first() == Some(&1)
                    && data.get(1..5) == Some(&rawzip::crc32(name).to_le_bytes())
                    && data.get(5..) == Some(name) =>
            {
                alternate = true
            }
            // Includes encryption, Unix link records and resource forks.
            _ => return Err(Unsupported),
        }
    }
    if !fields.remaining_bytes().is_empty() {
        return Err(Corrupt);
    }
    Ok(zip64)
}

fn check_type(attributes: u32, directory: bool) -> Result<()> {
    let unix = attributes >> 16;
    let kind = unix & 0o170000;
    let expected = if directory { 0o040000 } else { 0o100000 };
    // Inspect the raw type even when the creator OS isn't Unix. A trailing
    // slash must never transform a symlink or device into a directory.
    if (kind != 0 && kind != expected)
        || attributes & 0x408 != 0
        || (!directory && attributes & 0x10 != 0)
    {
        return Err(Unsafe);
    }
    Ok(())
}

// A streaming ZIP writer can omit the signature and can emit 64-bit sizes
// even for short files. The next record establishes the unambiguous width.
fn descriptor(
    reader: &FileReader,
    start: u64,
    len: u64,
    entry: &ZipFileHeaderRecord<'_>,
) -> Result<()> {
    if !entry.flags().has_data_descriptor() {
        return if len == 0 { Ok(()) } else { Err(Corrupt) };
    }
    let mut bytes = [0; 24];
    if !matches!(len, 12 | 16 | 20 | 24) {
        return Err(Corrupt);
    }
    let data = &mut bytes[..len as usize];
    reader.read_exact_at(data, start).map_err(|_| Corrupt)?;
    let data = if matches!(len, 16 | 24) {
        data.strip_prefix(b"PK\x07\x08").ok_or(Corrupt)?
    } else {
        &data[..]
    };
    if data[..4] != entry.crc32().to_le_bytes() {
        return Err(Corrupt);
    }
    let width = (data.len() - 4) / 2;
    for (field, size) in data[4..]
        .chunks_exact(width)
        .zip([entry.compressed_size_hint(), entry.uncompressed_size_hint()])
    {
        if (width == 4 && size > u64::from(u32::MAX)) || field != &size.to_le_bytes()[..width] {
            return Err(Corrupt);
        }
    }
    Ok(())
}
