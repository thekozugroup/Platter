use platter_zip::{Directory, Error};
use std::io::{Read, Write};

// One stored byte, a streaming data descriptor, an ordinary 32-bit central
// record. Like Python's force_zip64, a writer may reserve 64-bit local sizes
// for data whose final size turns out to fit in a 32-bit central record.
fn fixture(wide: bool, signed: bool) -> Vec<u8> {
    let mut bytes = vec![0; 30];
    bytes[..4].copy_from_slice(b"PK\x03\x04");
    bytes[4] = if wide { 45 } else { 20 };
    bytes[6] = 8;
    bytes[26] = 1;
    bytes.push(b'a');
    if wide {
        bytes[18..26].fill(255);
        bytes[28] = 20;
        bytes.extend_from_slice(&[1, 0, 16, 0]);
        bytes.extend_from_slice(&[0; 16]);
    }
    bytes.push(b'x');
    let crc = rawzip::crc32(b"x").to_le_bytes();
    if signed {
        bytes.extend_from_slice(b"PK\x07\x08");
    }
    bytes.extend_from_slice(&crc);
    for _ in 0..2 {
        bytes.extend_from_slice(&1u64.to_le_bytes()[..if wide { 8 } else { 4 }]);
    }
    let mut central = [0; 46];
    central[..4].copy_from_slice(b"PK\x01\x02");
    central[6] = bytes[4];
    central[8] = 8;
    central[16..20].copy_from_slice(&crc);
    central[20] = 1;
    central[24] = 1;
    central[28] = 1;
    let mut end = [0; 22];
    end[..4].copy_from_slice(b"PK\x05\x06");
    end[8] = 1;
    end[10] = 1;
    end[12] = 47;
    end[16] = bytes.len() as u8;
    bytes.extend_from_slice(&central);
    bytes.push(b'a');
    bytes.extend_from_slice(&end);
    bytes
}

fn open(bytes: &[u8], entries: u64, metadata: u64, connected: bool) -> Result<Directory, Error> {
    let mut file = tempfile::tempfile().unwrap();
    file.write_all(bytes).unwrap();
    Directory::open(file, bytes.len() as u64, entries, metadata, || connected)
}

fn read(bytes: &[u8]) -> Result<Vec<u8>, Error> {
    let zip = open(bytes, 1, bytes.len() as u64, true)?;
    let mut scratch = vec![0; rawzip::RECOMMENDED_BUFFER_SIZE];
    let mut entries = zip.entries(&mut scratch);
    let record = entries.next_entry().unwrap().unwrap();
    let entry = zip.member(&record, &mut [0; 256])?;
    let mut data = Vec::new();
    entry
        .verifying_reader(entry.reader())
        .read_to_end(&mut data)
        .unwrap();
    Ok(data)
}

#[test]
fn stored_files_can_retain_info_zip_compression_hints() {
    for hint in [2, 4, 6] {
        let mut bytes = fixture(false, true);
        let central = bytes.len() - 69; // 47-byte central record and 22-byte EOCD.
        bytes[6] |= hint;
        assert!(read(&bytes).is_err()); // Local and central flags must still agree.
        bytes[central + 8] |= hint;
        assert_eq!(read(&bytes).unwrap(), b"x");
    }
}

#[test]
fn descriptors_with_and_without_signatures_use_exact_record_boundaries() {
    for wide in [false, true] {
        for signed in [false, true] {
            let bytes = fixture(wide, signed);
            assert_eq!(read(&bytes).unwrap(), b"x");
            let start = if wide { 52 } else { 32 };
            for offset in start..bytes.len() - 69 {
                let mut corrupt = bytes.clone();
                corrupt[offset] ^= 0x01;
                assert!(
                    read(&corrupt).is_err(),
                    "accepted changed descriptor at {offset}"
                );
            }
        }
    }
}

#[test]
fn local_headers_are_not_authoritative_over_a_conflicting_central_record() {
    for offset in [6, 8, 14, 18, 22, 30, 35, 43] {
        let mut bytes = fixture(true, true);
        bytes[offset] ^= 2;
        assert!(
            read(&bytes).is_err(),
            "accepted altered local field at {offset}"
        );
    }
    for extra in [0x000du16, 0x756e, 0x9901, 0x7075] {
        let mut bytes = fixture(true, true);
        bytes[31..33].copy_from_slice(&extra.to_le_bytes());
        assert!(read(&bytes).is_err());
    }
}

#[test]
fn bounded_central_scan_and_metadata_use_all_header_and_descriptor_bytes() {
    let bytes = fixture(false, true);
    let overhead = bytes.len() as u64 - 1;
    assert_eq!(
        open(&bytes, 1, overhead, true).unwrap().metadata(),
        overhead
    );
    assert_eq!(open(&bytes, 0, overhead, true).err(), Some(Error::Limit));
    assert_eq!(
        open(&bytes, 1, overhead - 1, true).err(),
        Some(Error::Limit)
    );
    assert_eq!(
        open(&bytes, 1, overhead, false).err(),
        Some(Error::Cancelled)
    );
}

#[test]
fn every_extracted_member_must_start_on_disk_zero() {
    for disk in [1u16, 256, u16::MAX] {
        let mut bytes = fixture(false, true);
        let central = bytes.len() - 69;
        bytes[central + 34..central + 36].copy_from_slice(&disk.to_le_bytes());
        assert!(read(&bytes).is_err());
    }
}

#[test]
fn single_disk_end_records_must_point_at_the_real_directory() {
    let mut bytes = fixture(false, true);
    let at = bytes.len() - 22;
    for field in [4, 6, 8, 10, 12, 16] {
        let mut bad = bytes.clone();
        bad[at + field] ^= 1;
        assert!(
            read(&bad).is_err(),
            "accepted damaged classic field {field}"
        );
    }
    let mut end = bytes.split_off(at);
    let mut extended = [0; 56];
    extended[..4].copy_from_slice(b"PK\x06\x06");
    extended[4] = 44;
    extended[12] = 45;
    extended[14] = 45;
    extended[24] = 1;
    extended[32] = 1;
    extended[40..44].copy_from_slice(&end[12..16]);
    extended[48..52].copy_from_slice(&end[16..20]);
    let mut locator = [0; 20];
    locator[..4].copy_from_slice(b"PK\x06\x07");
    locator[8..16].copy_from_slice(&(at as u64).to_le_bytes());
    locator[16] = 1;
    end[8..20].fill(255);
    bytes.extend_from_slice(&extended);
    bytes.extend_from_slice(&locator);
    bytes.extend_from_slice(&end);
    assert_eq!(read(&bytes).unwrap(), b"x");
    for field in [4, 16, 20, 24, 32, 40, 48, 56 + 4, 56 + 8, 56 + 16] {
        let mut bad = bytes.clone();
        bad[at + field] ^= 1;
        assert!(read(&bad).is_err(), "accepted damaged ZIP64 field {field}");
    }
}
