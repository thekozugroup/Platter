//! Single-directory listing. Filter, partition, then sniff only the page
//! the caller requested. No recursive scans or concurrent file opens.
use super::{
    DIRECTORY, LIMIT, MAX_DEPTH, MAX_ENTRIES, MAX_METADATA, REGULAR, caller_connected,
    open_if_present,
};
use crate::{Error, Result};
use rustix::fs::{self, AtFlags, Dir, FileType, Mode, OFlags, Stat};
use rustix::io::Errno;
use serde::{Deserialize, Serialize};
use std::cmp::Ordering;
use std::fs::File;
use std::os::unix::fs::FileExt;
use std::path::PathBuf;

const MISSING: Error = Error::new("not_found", "That folder could not be found.");
const INVALID: Error = Error::new("bad_request", "That path is not a safe server folder.");
const MAX_RELATIVE: usize = 1024; // UTF-16 units, matching serverPathSchema.
const MAX_OUTPUT: usize = 8 * 1024 * 1024;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Options {
    root: PathBuf,
    directory: String,
    search: String,
    sort: Sort,
    direction: Direction,
    offset: usize,
    limit: usize,
    max_edit_bytes: u64,
    binary_extensions: Vec<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
enum Sort {
    Name,
    Size,
    Modified,
}

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
enum Direction {
    Asc,
    Desc,
}

#[derive(Serialize)]
pub(crate) struct Page {
    total: usize,
    unavailable: usize,
    entries: Vec<Entry>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Entry {
    name: Box<str>,
    r#type: Kind,
    size_bytes: u64,
    mode: String,
    modified_ms: i64,
    editable: bool,
}

#[derive(Serialize, Copy, Clone, PartialEq)]
#[serde(rename_all = "lowercase")]
enum Kind {
    File,
    Directory,
    Symlink,
}

struct Candidate {
    name: Box<str>,
    folded: Box<str>,
    kind: Kind,
    inode: u64,
    size: u64,
    modified: i64,
    mode: u16,
}

impl Options {
    fn folder(&self) -> Result<File> {
        let absolute = self
            .root
            .to_str()
            .and_then(|s| s.strip_prefix('/'))
            .ok_or(Error::REQUEST)?;
        let invalid = |part: &str| matches!(part, "" | "." | "..");
        if absolute.split('/').any(invalid)
            || (!self.directory.is_empty() && self.directory.split('/').any(invalid))
            || self.directory.split('/').count() > MAX_DEPTH
            || self.offset > MAX_ENTRIES as usize
            || !((1..=200).contains(&self.limit) || self.limit == 4096 && self.offset == 0)
            || self.search.encode_utf16().count() > 128
            || self.search.contains('\0')
            || self.max_edit_bytes > 8 * 1024 * 1024
            || self.binary_extensions.len() > 128
            || self.binary_extensions.iter().any(|s| {
                !(2..=32).contains(&s.len())
                    || !s.starts_with('.')
                    || s.contains(['/', '\\', '\0'])
                    || *s != s.to_lowercase()
            })
            || self.directory.encode_utf16().count() > MAX_RELATIVE
            || self.directory.contains(['\\', '\0'])
            || absolute.contains('\0')
        {
            return Err(Error::REQUEST);
        }
        let mut folder = open_if_present(&self.root, DIRECTORY)
            .map_err(|err| match err.code {
                "bad_request" | "conflict" => INVALID,
                _ => err,
            })?
            .ok_or(MISSING)?;
        if self.directory.is_empty() {
            return Ok(folder);
        }
        let device = fs::fstat(&folder)?.st_dev;
        for part in self.directory.split('/') {
            folder = fs::openat(&folder, part, DIRECTORY, Mode::empty())
                .map_err(|err| match err {
                    Errno::NOENT => MISSING,
                    Errno::NOTDIR | Errno::LOOP | Errno::NAMETOOLONG => INVALID,
                    other => other.into(),
                })?
                .into();
            if fs::fstat(&folder)?.st_dev != device || mount_root(&folder)? {
                return Err(INVALID);
            }
        }
        Ok(folder)
    }

    fn compare(&self, a: &Candidate, b: &Candidate) -> Ordering {
        // Directories stay at the top even when sorting newest or largest first.
        let group = (b.kind == Kind::Directory).cmp(&(a.kind == Kind::Directory));
        let name =
            || natural(a.folded.as_bytes(), b.folded.as_bytes()).then_with(|| a.name.cmp(&b.name));
        group
            .then_with(|| {
                let primary = match self.sort {
                    Sort::Name => name(),
                    Sort::Size => a.size.cmp(&b.size),
                    Sort::Modified => a.modified.cmp(&b.modified),
                };
                match self.direction {
                    Direction::Asc => primary,
                    Direction::Desc => primary.reverse(),
                }
            })
            .then_with(name)
    }
}

fn mount_root(_file: &File) -> Result<bool> {
    #[cfg(target_os = "linux")]
    return Ok(
        fs::statx(_file, "", AtFlags::EMPTY_PATH, fs::StatxFlags::MNT_ID)?
            .stx_attributes
            .contains(fs::StatxAttributes::MOUNT_ROOT),
    );
    #[cfg(target_os = "macos")]
    Ok(false)
}

// Compare runs by significant digit count and then value, without parsing
// unbounded numbers. The original filename resolves case and zero-padding ties.
fn natural(mut a: &[u8], mut b: &[u8]) -> Ordering {
    fn number(bytes: &[u8]) -> (&[u8], &[u8]) {
        let digits = bytes.iter().take_while(|b| b.is_ascii_digit()).count();
        let zeros = bytes[..digits].iter().take_while(|b| **b == b'0').count();
        (&bytes[zeros..digits], &bytes[digits..])
    }
    while let (Some(left), Some(right)) = (a.first(), b.first()) {
        if left.is_ascii_digit() && right.is_ascii_digit() {
            let (x, rest_a) = number(a);
            let (y, rest_b) = number(b);
            let order = x.len().cmp(&y.len()).then_with(|| x.cmp(y));
            if order != Ordering::Equal {
                return order;
            }
            a = rest_a;
            b = rest_b;
        } else if left == right {
            a = &a[1..];
            b = &b[1..];
        } else {
            return left.cmp(right);
        }
    }
    a.len().cmp(&b.len())
}

impl Candidate {
    fn new(name: &str, folded: String, info: Stat, parent: &Stat) -> Option<Self> {
        if info.st_dev != parent.st_dev || !(0..(1 << 53)).contains(&info.st_size) {
            return None;
        }
        let kind = match FileType::from_raw_mode(info.st_mode) {
            FileType::RegularFile if info.st_nlink == 1 => Kind::File,
            FileType::Directory => Kind::Directory,
            FileType::Symlink => Kind::Symlink,
            _ => return None,
        };
        let modified =
            i128::from(info.st_mtime) * 1000 + i128::from(info.st_mtime_nsec) / 1_000_000;
        // Keep dates representable as a four-digit-year ISO timestamp.
        if !(-62_167_219_200_000..=253_402_300_799_999).contains(&modified) {
            return None;
        }
        Some(Self {
            name: name.into(),
            folded: folded.into(),
            kind,
            inode: info.st_ino,
            size: info.st_size as u64,
            modified: modified as i64,
            mode: (u64::from(info.st_mode) & 0o7777) as u16,
        })
    }

    fn entry(self, folder: &File, parent: &Stat, options: &Options) -> Result<Option<Entry>> {
        let binary = self.folded.rfind('.').is_some_and(|index| {
            options
                .binary_extensions
                .iter()
                .any(|ext| *ext == self.folded[index..])
        });
        let editable = if self.kind == Kind::File && !binary && self.size <= options.max_edit_bytes
        {
            let Some(editable) = self.sniff(folder, parent)? else {
                return Ok(None);
            };
            editable
        } else {
            false
        };
        Ok(Some(Entry {
            name: self.name,
            r#type: self.kind,
            size_bytes: self.size,
            mode: format!("{:04o}", self.mode),
            modified_ms: self.modified,
            editable,
        }))
    }

    fn sniff(&self, folder: &File, parent: &Stat) -> Result<Option<bool>> {
        // A game may replace an entry after stat. O_NONBLOCK prevents a
        // newly created FIFO hanging the worker. Never read a changed inode.
        let file = match fs::openat(folder, &*self.name, REGULAR | OFlags::NOCTTY, Mode::empty()) {
            Ok(fd) => File::from(fd),
            Err(Errno::ACCESS | Errno::PERM) => return Ok(Some(false)),
            Err(Errno::NOENT | Errno::LOOP | Errno::NXIO | Errno::STALE) => return Ok(None),
            Err(err) => return Err(err.into()),
        };
        let actual = fs::fstat(&file)?;
        if FileType::from_raw_mode(actual.st_mode) != FileType::RegularFile
            || actual.st_dev != parent.st_dev
            || actual.st_ino != self.inode
            || actual.st_nlink != 1
            || actual.st_size as u64 != self.size
            || mount_root(&file)?
        {
            return Ok(None);
        }
        let mut prefix = [0; 512];
        let count = file.read_at(&mut prefix, 0)?;
        let bytes = &prefix[..count];
        let controls = bytes
            .iter()
            .filter(|&&b| b < 7 || (14..32).contains(&b))
            .count();
        Ok(Some(!bytes.contains(&0) && controls * 10 <= count * 3))
    }
}

pub(super) fn read(options: Options) -> Result<Page> {
    let folder = options.folder()?;
    let parent = fs::fstat(&folder)?;
    let prefix =
        options.directory.encode_utf16().count() + usize::from(!options.directory.is_empty());
    let search = options.search.to_lowercase();
    let mut page = Page {
        total: 0,
        unavailable: 0,
        entries: Vec::new(),
    };
    let mut rows = Vec::new();
    let mut metadata = 0;
    let keep = options.offset + options.limit;
    let compare = |a: &Candidate, b: &Candidate| options.compare(a, b);
    let mut scanned = 0;
    for entry in Dir::read_from(&folder)? {
        let entry = entry?;
        let raw = entry.file_name();
        if matches!(raw.to_bytes(), b"." | b"..") {
            continue;
        }
        if scanned == MAX_ENTRIES {
            return Err(LIMIT);
        }
        if scanned % 4096 == 0 {
            caller_connected()?;
        }
        scanned += 1;
        let Ok(name) = raw.to_str() else {
            page.unavailable += 1;
            continue;
        };
        let folded = name.to_lowercase();
        if !folded.contains(&search) {
            continue;
        }
        if name.contains('\\') || prefix + name.encode_utf16().count() > MAX_RELATIVE {
            page.unavailable += 1;
            continue;
        }
        let info = match fs::statat(&folder, raw, AtFlags::SYMLINK_NOFOLLOW) {
            Ok(info) => info,
            Err(Errno::NOENT | Errno::ACCESS | Errno::PERM | Errno::STALE) => {
                page.unavailable += 1;
                continue;
            }
            Err(err) => return Err(err.into()),
        };
        let Some(row) = Candidate::new(name, folded, info, &parent) else {
            page.unavailable += 1;
            continue;
        };
        metadata += size_of::<Candidate>() + row.name.len() + row.folded.len();
        if metadata > MAX_METADATA as usize {
            return Err(LIMIT);
        }
        page.total += 1;
        rows.push(row);
        // Discard rows beyond this page in batches. An early page in a
        // million-entry directory needs only a few thousand rows in memory.
        if rows.len() >= keep + keep.max(4096) {
            rows.select_nth_unstable_by(keep, compare);
            rows.truncate(keep);
        }
    }
    if options.offset >= rows.len() {
        return Ok(page);
    }
    if rows.len() > keep {
        rows.select_nth_unstable_by(keep, compare);
        rows.truncate(keep);
    }
    if options.offset > 0 {
        rows.select_nth_unstable_by(options.offset, compare);
    }
    rows[options.offset..].sort_unstable_by(compare);

    let mut budget = 128; // Envelope and counts. Worst JSON escape is six bytes.
    for row in rows.into_iter().skip(options.offset) {
        budget += 160 + 6 * row.name.len();
        if budget > MAX_OUTPUT {
            return Err(LIMIT);
        }
        if let Some(entry) = row.entry(&folder, &parent, &options)? {
            page.entries.push(entry);
        } else {
            page.unavailable += 1;
            page.total -= 1;
        }
    }
    Ok(page)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::symlink;

    #[test]
    fn never_sniff_changed_links_replaced_files_or_a_fifo() {
        let tmp = tempfile::tempdir().unwrap();
        let folder = File::open(tmp.path()).unwrap();
        let path = tmp.path().join("entry");
        let saved = tmp.path().join("old");
        std::fs::write(&path, b"old").unwrap();
        let parent = fs::fstat(&folder).unwrap();
        let info = fs::statat(&folder, "entry", AtFlags::SYMLINK_NOFOLLOW).unwrap();
        let row = Candidate::new("entry", "entry".into(), info, &parent).unwrap();
        let sniff = || row.sniff(&folder, &parent).ok().unwrap();
        assert_eq!(sniff(), Some(true));
        std::fs::hard_link(&path, &saved).unwrap();
        assert_eq!(sniff(), None);
        std::fs::remove_file(&path).unwrap();
        assert_eq!(sniff(), None);
        std::fs::write(&path, b"new").unwrap();
        assert_eq!(sniff(), None);
        std::fs::remove_file(&path).unwrap();
        symlink(&saved, &path).unwrap();
        assert_eq!(sniff(), None);
        std::fs::remove_file(&path).unwrap();
        fs::mkfifoat(&folder, "entry", Mode::RWXU).unwrap();
        assert_eq!(sniff(), None);
    }

    #[test]
    fn numeric_order_is_total_even_for_huge_padded_runs() {
        let names = [
            "0",
            "00",
            "00a",
            "02",
            "2",
            "2.02",
            "2.2",
            "2.10",
            "10",
            "999999999999999999999999999",
            "1000000000000000000000000000",
            "a",
            "a2",
            "a10",
            "é",
        ];
        for (i, a) in names.iter().enumerate() {
            for (j, b) in names.iter().enumerate() {
                assert_eq!(
                    natural(a.as_bytes(), b.as_bytes()).then(a.cmp(b)),
                    i.cmp(&j),
                    "{a}, {b}"
                );
            }
        }
    }
}
