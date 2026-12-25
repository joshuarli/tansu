use std::fs;
use std::path::{Path, PathBuf};

use crate::history::write_bytes_atomic;
use crate::{Error, Result};

pub fn hash_of(bytes: &[u8]) -> String {
    blake3::hash(bytes).to_hex().to_string()
}

pub fn is_hash(value: &str) -> bool {
    value.len() == 64 && value.bytes().all(|byte| byte.is_ascii_hexdigit())
}

pub fn blob_path(root: &Path, hash: &str) -> Result<PathBuf> {
    if !is_hash(hash) {
        return Err(Error::BadRequest("invalid blob hash".to_string()));
    }
    Ok(root.join(&hash[..2]).join(hash))
}

pub fn put(root: &Path, bytes: &[u8]) -> Result<String> {
    let hash = hash_of(bytes);
    let path = blob_path(root, &hash)?;
    if path.exists() {
        return Ok(hash);
    }
    write_bytes_atomic(&path, bytes)?;
    Ok(hash)
}

pub fn get(root: &Path, hash: &str) -> Result<Vec<u8>> {
    let path = blob_path(root, hash)?;
    let bytes = fs::read(&path)?;
    if hash_of(&bytes) != hash {
        return Err(Error::Internal(format!("blob {hash} failed integrity check")));
    }
    Ok(bytes)
}

pub fn contains(root: &Path, hash: &str) -> bool {
    blob_path(root, hash).is_ok_and(|path| path.exists())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn put_is_content_addressed_and_get_verifies() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("blobs");
        let hash = put(&root, b"hello").unwrap();
        assert_eq!(hash, hash_of(b"hello"));
        assert_eq!(put(&root, b"hello").unwrap(), hash);
        assert!(contains(&root, &hash));
        assert_eq!(get(&root, &hash).unwrap(), b"hello");
        let path = blob_path(&root, &hash).unwrap();
        assert!(path.starts_with(root.join(&hash[..2])));
    }

    #[test]
    fn get_rejects_corrupt_blob() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("blobs");
        let hash = put(&root, b"hello").unwrap();
        fs::write(blob_path(&root, &hash).unwrap(), b"tampered").unwrap();
        assert!(get(&root, &hash).is_err());
    }
}
