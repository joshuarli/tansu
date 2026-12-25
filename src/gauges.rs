use std::fs;
use std::path::Path;
use std::sync::mpsc::{self, RecvTimeoutError, Sender};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use crate::api_types::SourceHealth;
use crate::app::App;
use crate::catalog::now_ms;
use crate::vault::VaultRuntime;
use crate::{Result, telemetry};

const FIRST_AFTER: Duration = Duration::from_secs(60);
const EVERY: Duration = Duration::from_secs(6 * 60 * 60);

/// Reports how large the stored data is and how current each source is, until dropped.
pub struct Gauges {
    stop: Option<Sender<()>>,
    worker: Option<JoinHandle<()>>,
}

impl Gauges {
    pub fn start(app: App) -> Result<Self> {
        let (stop, stopped) = mpsc::channel();
        let worker = thread::Builder::new().name("tansu-gauges".to_string()).spawn(move || {
            let mut wait = FIRST_AFTER;
            while stopped.recv_timeout(wait) == Err(RecvTimeoutError::Timeout) {
                for vault in app.open_vaults() {
                    report(&vault);
                }
                wait = EVERY;
            }
        })?;
        Ok(Self { stop: Some(stop), worker: Some(worker) })
    }
}

impl Drop for Gauges {
    fn drop(&mut self) {
        drop(self.stop.take());
        if let Some(worker) = self.worker.take() {
            let _ = worker.join();
        }
    }
}

pub fn report(vault: &VaultRuntime) {
    let started = Instant::now();
    match vault.stored_bytes() {
        Ok(stored) => telemetry::record("storage.measure", "ok", elapsed_ms(started), stored),
        Err(_) => telemetry::record_failure("storage.measure", "storage.unreadable", elapsed_ms(started), []),
    }
    let started = Instant::now();
    let Ok(list) = vault.sources() else {
        telemetry::record_failure("source.check", "source.unreadable", elapsed_ms(started), []);
        return;
    };
    let now = now_ms();
    for source in list.sources {
        let age = source.last_success_at_ms.map(|at| ("age_ms", now.saturating_sub(at).max(0) as u64));
        match source.health {
            SourceHealth::Healthy => telemetry::record("source.check", "ok", 0, age),
            SourceHealth::Failing { .. } => telemetry::record_failure("source.check", "source.failing", 0, age),
            SourceHealth::Overdue { .. } => telemetry::record_failure("source.check", "source.overdue", 0, age),
        }
    }
}

fn elapsed_ms(started: Instant) -> u64 {
    started.elapsed().as_millis() as u64
}

/// The size of the files under `path`. Files that vanish meanwhile count as nothing.
pub(crate) fn bytes_under(path: &Path) -> std::io::Result<u64> {
    let metadata = match fs::symlink_metadata(path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(0),
        Err(error) => return Err(error),
    };
    if !metadata.is_dir() {
        return Ok(metadata.len());
    }
    let entries = match fs::read_dir(path) {
        Ok(entries) => entries,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(0),
        Err(error) => return Err(error),
    };
    entries.map(|entry| bytes_under(&entry?.path())).sum()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_size_counts_nested_files_and_neither_follows_links_nor_needs_the_path() {
        let dir = tempfile::tempdir().unwrap();
        fs::create_dir_all(dir.path().join("a/b")).unwrap();
        fs::write(dir.path().join("a/one"), [0; 10]).unwrap();
        fs::write(dir.path().join("a/b/two"), [0; 5]).unwrap();
        fs::write(dir.path().join("outside"), [0; 1000]).unwrap();
        let plain = bytes_under(&dir.path().join("a")).unwrap();
        assert_eq!(plain, 15);
        std::os::unix::fs::symlink(dir.path(), dir.path().join("a/loop")).unwrap();
        assert!(bytes_under(&dir.path().join("a")).unwrap() < 1000);
        assert_eq!(bytes_under(&dir.path().join("missing")).unwrap(), 0);
    }
}
