#[cfg(not(test))]
use crate::Result;
#[cfg(any(test, feature = "failure-points"))]
use crate::Error;

/// A step of a write that tests can interrupt.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum FailurePoint {
    AcceptConnection,
    IntentCommitted,
    SnapshotWritePermissionDenied,
    SnapshotWritten,
    CatalogTransitionCommitted,
    VisibleFileStorageFull,
    VisibleFileReplaced,
    DirectorySynced,
    CompletionCommitted,
    BeforeEventPublish,
    AfterEventPublish,
    Reconciled,
    ResponseReady,
}

#[cfg(not(any(test, feature = "failure-points")))]
#[inline]
pub(crate) fn check(_point: FailurePoint) -> Result<()> {
    Ok(())
}

/// The file that `TANSU_FAILURE_POINT_FILE` names holds the next point to fail at. Reaching it
/// removes the file, then ends the process unless the point stands for an error from the disk.
#[cfg(all(feature = "failure-points", not(test)))]
pub(crate) fn check(point: FailurePoint) -> Result<()> {
    let Some(path) = std::env::var_os("TANSU_FAILURE_POINT_FILE") else {
        return Ok(());
    };
    if std::fs::read_to_string(&path).is_ok_and(|wanted| wanted.trim() == format!("{point:?}")) {
        std::fs::remove_file(&path)?;
        return match error_at(point) {
            error @ Error::Io(_) => Err(error),
            _ => std::process::abort(),
        };
    }
    Ok(())
}

/// How far `TANSU_CLOCK_OFFSET_MS` moves the clock.
#[cfg(all(feature = "failure-points", not(test)))]
pub(crate) fn clock_offset_ms() -> i64 {
    static OFFSET: std::sync::LazyLock<i64> = std::sync::LazyLock::new(|| {
        std::env::var("TANSU_CLOCK_OFFSET_MS").map_or(0, |value| {
            value.parse().expect("TANSU_CLOCK_OFFSET_MS is a whole number of milliseconds")
        })
    });
    *OFFSET
}

#[cfg(not(all(feature = "failure-points", not(test))))]
#[inline]
pub(crate) fn clock_offset_ms() -> i64 {
    0
}

#[cfg(any(test, feature = "failure-points"))]
fn error_at(point: FailurePoint) -> Error {
    match point {
        FailurePoint::AcceptConnection => Error::Io(std::io::Error::new(
            std::io::ErrorKind::ConnectionAborted,
            "injected accept failure",
        )),
        FailurePoint::SnapshotWritePermissionDenied => Error::Io(std::io::Error::new(
            std::io::ErrorKind::PermissionDenied,
            "injected snapshot permission failure",
        )),
        FailurePoint::VisibleFileStorageFull => Error::Io(std::io::Error::new(
            std::io::ErrorKind::StorageFull,
            "injected visible file storage failure",
        )),
        _ => Error::Internal(format!("injected failure at {point:?}")),
    }
}

#[cfg(test)]
pub(crate) use injected::{check, inject, is_armed};

#[cfg(test)]
mod injected {
    use std::cell::Cell;

    use super::{FailurePoint, error_at};
    use crate::Result;

    thread_local! {
        static NEXT_FAILURE: Cell<Option<FailurePoint>> = const { Cell::new(None) };
    }

    pub(crate) fn inject(point: FailurePoint) {
        NEXT_FAILURE.with(|next| {
            assert!(next.replace(Some(point)).is_none());
        });
    }

    pub(crate) fn check(point: FailurePoint) -> Result<()> {
        NEXT_FAILURE.with(|next| {
            if next.get() != Some(point) {
                return Ok(());
            }
            next.set(None);
            Err(error_at(point))
        })
    }

    pub(crate) fn is_armed() -> bool {
        NEXT_FAILURE.with(|next| next.get().is_some())
    }
}
