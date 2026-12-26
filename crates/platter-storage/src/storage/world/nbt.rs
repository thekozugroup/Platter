//! Big-endian Java file NBT. Walk a bounded byte slice and skip unrelated
//! payloads in place. Never build a tree or allocate from a declared length.
//! Only the exact Data and Data.Version compounds supply report fields.
use super::{CHANGED, Report, Result, caller_connected};

const DEPTH: usize = 64;
const TAGS: usize = 262_144;

#[derive(Clone, Copy)]
enum Scope {
    Root,
    Data,
    Version,
    Skip,
}

#[derive(Default)]
struct Fields<'a> {
    data: bool,
    version: bool,
    data_version: Option<i32>,
    id: Option<i32>,
    snapshot: Option<u8>,
    name: Option<&'a [u8]>,
    series: Option<&'a [u8]>,
}

struct Reader<'a> {
    bytes: &'a [u8],
    tags: usize,
    fields: Fields<'a>,
}

impl<'a> Reader<'a> {
    fn take(&mut self, n: usize) -> Result<&'a [u8]> {
        let (head, tail) = self.bytes.split_at_checked(n).ok_or(CHANGED)?;
        self.bytes = tail;
        Ok(head)
    }
    fn byte(&mut self) -> Result<u8> {
        Ok(self.take(1)?[0])
    }
    fn int(&mut self) -> Result<i32> {
        Ok(i32::from_be_bytes(
            self.take(4)?.try_into().map_err(|_| CHANGED)?,
        ))
    }
    fn count(&mut self) -> Result<usize> {
        usize::try_from(self.int()?).map_err(|_| CHANGED)
    }
    fn string(&mut self) -> Result<&'a [u8]> {
        let len = u16::from_be_bytes(self.take(2)?.try_into().map_err(|_| CHANGED)?);
        self.take(usize::from(len))
    }
    fn account(&mut self, depth: usize) -> Result<()> {
        if self.tags >= TAGS || depth > DEPTH {
            return Err(CHANGED);
        }
        if self.tags.is_multiple_of(4096) {
            caller_connected()?
        }
        self.tags += 1;
        Ok(())
    }

    fn compound(&mut self, scope: Scope, depth: usize) -> Result<()> {
        loop {
            let kind = self.byte()?;
            if kind == 0 {
                return Ok(());
            }
            self.account(depth + 1)?;
            let key = self.string()?;
            // Validate key bytes before matching. In particular an overlong
            // encoding could otherwise shadow a literal key in Java.
            if key.len() > 1024 || std::str::from_utf8(key).is_err() {
                return Err(CHANGED);
            }
            match (scope, key) {
                (Scope::Root, b"Data") => {
                    if kind != 10 || self.fields.data {
                        return Err(CHANGED);
                    }
                    self.fields.data = true;
                    self.compound(Scope::Data, depth + 1)?;
                }
                (Scope::Data, b"Version") => {
                    if kind != 10 || self.fields.version {
                        return Err(CHANGED);
                    }
                    self.fields.version = true;
                    self.compound(Scope::Version, depth + 1)?;
                }
                (Scope::Data, b"DataVersion") => {
                    if kind != 3 || self.fields.data_version.is_some() {
                        return Err(CHANGED);
                    }
                    self.fields.data_version = Some(self.int()?);
                }
                (Scope::Version, b"Id") => {
                    if kind != 3 || self.fields.id.is_some() {
                        return Err(CHANGED);
                    }
                    self.fields.id = Some(self.int()?);
                }
                (Scope::Version, b"Snapshot") => {
                    if kind != 1 || self.fields.snapshot.is_some() {
                        return Err(CHANGED);
                    }
                    self.fields.snapshot = Some(self.byte()?);
                }
                (Scope::Version, b"Name") => {
                    if kind != 8 || self.fields.name.is_some() {
                        return Err(CHANGED);
                    }
                    self.fields.name = Some(self.string()?);
                }
                (Scope::Version, b"Series") => {
                    if kind != 8 || self.fields.series.is_some() {
                        return Err(CHANGED);
                    }
                    self.fields.series = Some(self.string()?);
                }
                _ => self.skip(kind, depth + 1)?,
            }
        }
    }

    fn skip(&mut self, kind: u8, depth: usize) -> Result<()> {
        match kind {
            // Byte, Short, Int, Long, Float, Double
            1..=6 => {
                self.take([1, 2, 4, 8, 4, 8][usize::from(kind) - 1])?;
            }
            // Byte array, Int array, Long array
            7 | 11 | 12 => {
                let width = match kind {
                    7 => 1,
                    11 => 4,
                    _ => 8,
                };
                let n = self.count()?.checked_mul(width).ok_or(CHANGED)?;
                self.take(n)?;
            }
            8 => {
                self.string()?;
            }
            9 => {
                let inner = self.byte()?;
                let count = self.count()?;
                if inner > 12 || (inner == 0 && count != 0) || count > TAGS - self.tags {
                    return Err(CHANGED);
                }
                for _ in 0..count {
                    self.account(depth + 1)?;
                    self.skip(inner, depth + 1)?;
                }
            }
            10 => self.compound(Scope::Skip, depth)?,
            _ => return Err(CHANGED),
        }
        Ok(())
    }
}

// Never echo launcher branding, mod labels, weekly snapshots, arbitrary
// numeric strings or content from another save format.
fn release(name: &str) -> bool {
    let mut parts = name.split('.');
    let Some(major) = parts.next() else {
        return false;
    };
    let part = |s: &str| {
        (1..=3).contains(&s.len())
            && (s == "0" || !s.starts_with('0'))
            && s.bytes().all(|c| c.is_ascii_digit())
    };
    (major == "1" || (major.len() == 2 && major.as_bytes()[0] >= b'2' && part(major)))
        && parts.next().is_some_and(part)
        && parts.next().is_none_or(part)
        && parts.next().is_none()
}

pub(super) fn parse(bytes: &[u8]) -> Result<Report> {
    let mut reader = Reader {
        bytes,
        tags: 0,
        fields: Fields::default(),
    };
    if reader.byte()? != 10 || !reader.string()?.is_empty() {
        return Err(CHANGED);
    }
    reader.account(1)?;
    reader.compound(Scope::Root, 1)?;
    let fields = reader.fields;
    if !fields.data || !reader.bytes.is_empty() {
        return Err(CHANGED);
    }
    let (Some(id), Some(data_version), Some(name), Some(snapshot)) =
        (fields.id, fields.data_version, fields.name, fields.snapshot)
    else {
        return Ok(Report::Unsupported);
    };
    if id <= 0 || id != data_version || snapshot > 1 {
        return Err(CHANGED);
    }
    let version = std::str::from_utf8(name).map_err(|_| CHANGED)?;
    if snapshot != 0 || fields.series.is_some_and(|s| s != b"main") || !release(version) {
        return Ok(Report::Unsupported);
    }
    Ok(Report::Known {
        version: version.to_owned(),
        data_version,
    })
}
