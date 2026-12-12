use std::fmt::Write as _;

pub fn source_hash(content: &str) -> String {
    format!("blake3-v3:{}", digest(normalize_lf(content).as_bytes()))
}

pub fn disk_hash(bytes: &[u8]) -> String {
    format!("blake3-v2:{}", digest(bytes))
}

pub fn normalize_lf(content: &str) -> String {
    content.replace("\r\n", "\n").replace('\r', "\n")
}

fn digest(bytes: &[u8]) -> String {
    hex(&blake3::hash(bytes))
}

fn hex(hash: &blake3::Hash) -> String {
    let mut hex = String::with_capacity(64);
    for byte in hash.as_bytes() {
        write!(&mut hex, "{byte:02x}").expect("writing to String cannot fail");
    }
    hex
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FileDigest {
    pub disk_hash: String,
    pub source_hash: Option<String>,
}

#[derive(Debug, Default)]
pub struct FileHasher {
    disk: blake3::Hasher,
    source: blake3::Hasher,
    skip_lf: bool,
    invalid_utf8: bool,
    incomplete_char: Vec<u8>,
}

impl FileHasher {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn update(&mut self, chunk: &[u8]) {
        self.disk.update(chunk);
        if !self.invalid_utf8 {
            self.validate_utf8(chunk);
        }
        self.update_source(chunk);
    }

    pub fn finish(self) -> FileDigest {
        let valid = !self.invalid_utf8 && self.incomplete_char.is_empty();
        FileDigest {
            disk_hash: format!("blake3-v2:{}", hex(&self.disk.finalize())),
            source_hash: valid.then(|| format!("blake3-v3:{}", hex(&self.source.finalize()))),
        }
    }

    fn update_source(&mut self, chunk: &[u8]) {
        if !self.skip_lf && !chunk.contains(&b'\r') {
            self.source.update(chunk);
            return;
        }
        let mut normalized = Vec::with_capacity(chunk.len());
        for &byte in chunk {
            match byte {
                b'\n' if self.skip_lf => self.skip_lf = false,
                b'\r' => {
                    normalized.push(b'\n');
                    self.skip_lf = true;
                }
                _ => {
                    self.skip_lf = false;
                    normalized.push(byte);
                }
            }
        }
        self.source.update(&normalized);
    }

    fn validate_utf8(&mut self, chunk: &[u8]) {
        let mut rest = chunk;
        while !self.incomplete_char.is_empty() {
            let Some((&byte, tail)) = rest.split_first() else {
                return;
            };
            rest = tail;
            self.incomplete_char.push(byte);
            match std::str::from_utf8(&self.incomplete_char) {
                Ok(_) => self.incomplete_char.clear(),
                Err(error) if error.error_len().is_some() => {
                    self.invalid_utf8 = true;
                    return;
                }
                Err(_) => {}
            }
        }
        if let Err(error) = std::str::from_utf8(rest) {
            if error.error_len().is_some() {
                self.invalid_utf8 = true;
            } else {
                self.incomplete_char.extend_from_slice(&rest[error.valid_up_to()..]);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn source_hash_normalizes_line_endings_and_keeps_the_bom() {
        assert_eq!(
            source_hash("\u{feff}a\nb\nc\nd"),
            source_hash("\u{feff}a\r\nb\rc\nd")
        );
        assert_ne!(source_hash("a"), source_hash("\u{feff}a"));
        assert_eq!(
            source_hash("hello\n"),
            "blake3-v3:8e4c7c1b99dbfd50e7a95185fead5ee1448fa904a2fdd778eaf5f2dbfd629a99"
        );
    }

    fn streamed(chunks: &[&[u8]]) -> FileDigest {
        let mut hasher = FileHasher::new();
        for chunk in chunks {
            hasher.update(chunk);
        }
        hasher.finish()
    }

    #[test]
    fn streamed_digest_matches_whole_buffer_hashes_at_every_split() {
        let bytes = "\u{feff}# T\u{e9}st \u{1f600}\r\nline\rtwo\r\n\r\n\rend\r".as_bytes();
        let whole = FileDigest {
            disk_hash: disk_hash(bytes),
            source_hash: Some(source_hash(std::str::from_utf8(bytes).unwrap())),
        };
        for first in 0..=bytes.len() {
            for second in first..=bytes.len() {
                let chunks = [&bytes[..first], &bytes[first..second], &bytes[second..]];
                assert_eq!(streamed(&chunks), whole, "split at {first} and {second}");
            }
        }
        for size in 1..=5 {
            let chunks: Vec<&[u8]> = bytes.chunks(size).collect();
            assert_eq!(streamed(&chunks), whole, "chunk size {size}");
        }
    }

    #[test]
    fn streamed_digest_has_no_source_hash_for_invalid_utf8() {
        let invalid: [&[u8]; 4] = [b"a\xff", b"\xc3", b"\xe2\x82", b"ok\xf0\x9f\x98"];
        for bytes in invalid {
            for split in 0..=bytes.len() {
                let digest = streamed(&[&bytes[..split], &bytes[split..]]);
                assert_eq!(digest.source_hash, None, "{bytes:?} split at {split}");
                assert_eq!(digest.disk_hash, disk_hash(bytes));
            }
        }
        assert_eq!(streamed(&[b"\xe2\x82", b"\x41"]).source_hash, None);
        assert_eq!(streamed(&[]).source_hash, Some(source_hash("")));
    }

    #[test]
    fn disk_hash_uses_blake3_over_exact_bytes() {
        assert_eq!(
            disk_hash(b"hello\n"),
            "blake3-v2:8e4c7c1b99dbfd50e7a95185fead5ee1448fa904a2fdd778eaf5f2dbfd629a99"
        );
        assert_ne!(disk_hash(b"hello\n"), disk_hash(b"hello\r\n"));
    }
}
