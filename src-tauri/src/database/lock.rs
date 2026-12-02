//! Authoritative OS lockfile.
//!
//! Acquired once per process, before any SQLite connection opens, and held for
//! the `DatabaseManager` lifetime. On Unix this is an exclusive advisory lock
//! (`flock` via fs2); the kernel releases it automatically on process exit, so
//! a crashed process never leaves a stale lock behind.

use std::fs::OpenOptions;
use std::path::{Path, PathBuf};

use crate::database::connection::{create_dir_private, set_private_file_permissions};
use crate::database::error::{DbError, DbResult, ErrorCode};

/// A held exclusive OS lock on the authoritative lockfile.
pub struct ProcessLock {
    _file: std::fs::File,
    _path: PathBuf,
}

impl ProcessLock {
    /// Acquire an exclusive lock on `path`, creating the file if absent.
    ///
    /// Fails closed with [`ErrorCode::DatabaseLocked`] when another process
    /// already holds the lock. The caller must treat a failed acquire as "do
    /// not open SQLite".
    pub fn acquire(path: &Path) -> DbResult<ProcessLock> {
        let parent = path
            .parent()
            .ok_or_else(|| DbError::new(ErrorCode::DatabaseInvalid))?;
        create_dir_private(parent).map_err(|_| DbError::new(ErrorCode::DatabaseInvalid))?;

        let file = OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .open(path)
            .map_err(|_| DbError::new(ErrorCode::DatabaseLocked))?;

        set_private_file_permissions(path).map_err(|_| DbError::new(ErrorCode::DatabaseLocked))?;

        use fs2::FileExt;
        try_lock_retrying(|| file.try_lock_exclusive())
            .map_err(|_| DbError::new(ErrorCode::DatabaseLocked))?;

        Ok(ProcessLock {
            _file: file,
            _path: path.to_path_buf(),
        })
    }
}

/// Retry a lock-acquisition syscall interrupted by a signal.
///
/// `flock` returns `EINTR` when a signal arrives before the lock is taken;
/// treating that as contention would report `DatabaseLocked` for a lock that
/// is actually free. Every other error — `WouldBlock` in particular — is real
/// contention and must fail closed immediately.
fn try_lock_retrying(mut attempt: impl FnMut() -> std::io::Result<()>) -> std::io::Result<()> {
    const MAX_INTERRUPTED_ATTEMPTS: usize = 8;
    let mut interrupted = 0;
    loop {
        match attempt() {
            Err(error)
                if error.kind() == std::io::ErrorKind::Interrupted
                    && interrupted < MAX_INTERRUPTED_ATTEMPTS =>
            {
                interrupted += 1;
            }
            result => return result,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn retries_an_interrupted_lock_attempt() {
        let mut calls = 0;
        try_lock_retrying(|| {
            calls += 1;
            if calls < 3 {
                Err(std::io::Error::from(std::io::ErrorKind::Interrupted))
            } else {
                Ok(())
            }
        })
        .unwrap();
        assert_eq!(calls, 3);
    }

    #[test]
    fn contention_is_not_retried() {
        let mut calls = 0;
        let result = try_lock_retrying(|| {
            calls += 1;
            Err(std::io::Error::from(std::io::ErrorKind::WouldBlock))
        });
        assert!(result.is_err());
        assert_eq!(calls, 1);
    }
}
