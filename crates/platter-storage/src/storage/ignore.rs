//! Equivalent to Platter's compileIgnoreMatcher. Patterns without "/" are
//! tested against the basename. Stars never backtrack, even on hostile input.
use crate::{Error, Result};
use std::collections::{HashMap, HashSet};
use std::ops::{BitAnd, BitOr};
use std::path::Path;

pub struct Ignore(Vec<Pattern>);

impl Ignore {
    pub fn new(patterns: Vec<String>) -> Result<Self> {
        // The HTTP schema measures string lengths in UTF-16 code units.
        if patterns.len() > 50 || patterns.iter().any(|s| s.encode_utf16().count() > 200) {
            return Err(Error::REQUEST);
        }
        let mut seen = HashSet::new();
        let patterns = patterns
            .iter()
            .filter(|p| {
                // Only use ECMAScript trim to identify blank patterns. Spaces
                // alongside non-whitespace characters are significant.
                !p.chars()
                    .all(|c| c == '\u{feff}' || c.is_whitespace() && c != '\u{85}')
                    && seen.insert(p.as_str())
            })
            .map(|p| Pattern::compile(p))
            .collect();
        Ok(Self(patterns))
    }

    pub fn matches(&self, path: &Path) -> bool {
        if self.0.is_empty() {
            return false;
        }
        // The walker passes relative paths, never prefixed with "./".
        let path = path.to_string_lossy();
        let basename = path.rsplit('/').next().unwrap_or_default();
        self.0
            .iter()
            .any(|p| p.matches(if p.basename_only { basename } else { &path }))
    }
}

// One bit per token boundary, including the accepting state (max 201).
#[derive(Copy, Clone, Default, PartialEq)]
struct Bits(u128, u128);

impl Bits {
    const START: Self = Self(1, 0);
    fn advance(self) -> Self {
        Self(self.0 << 1, (self.1 << 1) | (self.0 >> 127))
    }
}

impl BitAnd for Bits {
    type Output = Self;
    fn bitand(self, other: Self) -> Self {
        Self(self.0 & other.0, self.1 & other.1)
    }
}

impl BitOr for Bits {
    type Output = Self;
    fn bitor(self, other: Self) -> Self {
        Self(self.0 | other.0, self.1 | other.1)
    }
}

#[derive(Default)]
struct Pattern {
    basename_only: bool,
    suffix: String,
    literals: HashMap<char, Bits>,
    one: Bits,
    globstar: Bits,
    stars: Bits,
    end: Bits,
}

impl Pattern {
    fn compile(pattern: &str) -> Self {
        let mut p = Self {
            basename_only: !pattern.contains('/'),
            suffix: pattern
                .rsplit(['*', '?'])
                .next()
                .unwrap_or_default()
                .to_owned(),
            ..Self::default()
        };
        if p.suffix.len() == pattern.len() {
            return p;
        }
        p.end = Bits::START;
        let mut chars = pattern.chars().peekable();
        while let Some(c) = chars.next() {
            match c {
                '*' => {
                    p.stars = p.stars | p.end;
                    // A run of two or more stars has globstar semantics.
                    while chars.next_if_eq(&'*').is_some() {
                        p.globstar = p.globstar | p.end;
                    }
                }
                '?' => p.one = p.one | p.end,
                literal => {
                    let bits = p.literals.entry(literal).or_default();
                    *bits = *bits | p.end;
                }
            }
            p.end = p.end.advance();
        }
        p
    }

    fn matches(&self, subject: &str) -> bool {
        if self.end == Bits::default() {
            return subject == self.suffix;
        }
        if !subject.ends_with(&self.suffix) {
            return false;
        }
        // Adjacent stars were combined during compilation, so one shift
        // covers all ways to match an empty string.
        let close = |states: Bits| states | (states & self.stars).advance();
        let mut states = close(Bits::START);
        for c in subject.chars() {
            let (one, stay) = if c == '/' {
                (Bits::default(), self.globstar)
            } else {
                (self.one, self.stars)
            };
            let advance = self.literals.get(&c).copied().unwrap_or_default() | one;
            states = close((states & advance).advance() | (states & stay));
            if states == Bits::default() {
                return false;
            }
        }
        states & self.end == self.end
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn semantics_match_js_globs_without_backtracking() {
        let patterns = [
            "**/server.log",
            "cache/**",
            "a/*/c",
            "b/***/c",
            "?.txt",
            " [x] ",
            "\u{feff}",
            "*.jar",
            "*.jar",
        ];
        let Ok(ignore) = Ignore::new(patterns.map(str::to_string).into()) else {
            panic!()
        };
        for subject in [
            "x/y/server.log",
            "cache/x/y",
            "a/b/c",
            "b/foo/bar/c",
            "a/🐈.txt",
            " [x] ",
            "mods/mod.jar",
        ] {
            assert!(ignore.matches(Path::new(subject)), "{subject}");
        }
        for subject in [
            "server.log",
            "cache",
            "a/b/d/c",
            "b/c",
            "[x]",
            "\u{feff}",
            "éé.txt",
            "a/b/.txt",
        ] {
            assert!(!ignore.matches(Path::new(subject)), "{subject}");
        }
        assert!(Pattern::compile(&"?".repeat(200)).matches(&"🐈".repeat(200)));
        assert!(
            Pattern::compile(&format!("{}*abc", "a".repeat(127)))
                .matches(&format!("{}abc", "a".repeat(145)))
        );
        assert!(!Pattern::compile(&format!("{}b?", "**a".repeat(66))).matches(&"a".repeat(4096)));
        assert!(Ignore::new(vec!["🐈".repeat(101)]).is_err());
        assert!(Ignore::new(vec!["🐈".repeat(100)]).is_ok());
        assert!(Ignore::new(vec![String::new(); 51]).is_err());
    }
}
