//! Platform-aware file-system durability primitives.
//!
//! Backup publication and restore replacement share three primitives — a
//! durable rename, a file flush, and a parent-directory flush — whose correct
//! mechanism differs by OS. Each boundary (backup → `DatabaseInvalid`,
//! restore → `RestoreFailed`) maps these results to its own stable error
//! envelope, so this module returns plain `io::Result` and never fabricates
//! domain errors.
//!
//! Windows note: there is no directory-flush API — `FlushFileBuffers` is
//! documented to fail on a directory handle. Directory-entry durability there
//! comes from `MoveFileExW` with `MOVEFILE_WRITE_THROUGH`, which returns only
//! once the move is on disk. That guarantee is bound to the rename, so the
//! Windows `sync_directory` is a no-op rather than a call that can only fail.

use std::io;
use std::path::Path;

/// Rename `from` over `to`, with a durability guarantee for the destination's
/// directory entry on platforms that provide one.
pub fn rename_durable(from: &Path, to: &Path) -> io::Result<()> {
    platform::rename_durable(from, to)
}

/// Flush the directory containing `path`, so a completed rename is durable.
pub fn sync_parent_directory(path: &Path) -> io::Result<()> {
    let dir = path.parent().ok_or_else(|| {
        io::Error::new(
            io::ErrorKind::NotFound,
            "path has no parent directory to flush",
        )
    })?;
    platform::sync_directory(dir)
}

/// Flush a file's contents to stable storage.
pub fn sync_file(path: &Path) -> io::Result<()> {
    std::fs::OpenOptions::new().write(true).open(path)?.sync_all()
}

#[cfg(unix)]
mod platform {
    use std::io;
    use std::path::Path;

    pub(super) fn rename_durable(from: &Path, to: &Path) -> io::Result<()> {
        std::fs::rename(from, to)
    }

    pub(super) fn sync_directory(dir: &Path) -> io::Result<()> {
        std::fs::File::open(dir)?.sync_all()
    }
}

#[cfg(windows)]
mod platform {
    use std::io;
    use std::os::windows::ffi::OsStrExt;
    use std::path::Path;

    const MOVEFILE_REPLACE_EXISTING: u32 = 0x1;
    const MOVEFILE_WRITE_THROUGH: u32 = 0x8;
    // Pin the SDK values (winbase.h): 0x4 is MOVEFILE_DELAY_UNTIL_REBOOT, and
    // requesting it makes MoveFileExW "succeed" without moving the file.
    const _: () = assert!(MOVEFILE_REPLACE_EXISTING == 0x1);
    const _: () = assert!(MOVEFILE_WRITE_THROUGH == 0x8);

    #[link(name = "kernel32")]
    extern "system" {
        fn MoveFileExW(
            lpexistingfilename: *const u16,
            lpfnewfilename: *const u16,
            dwflags: u32,
        ) -> i32;
    }

    fn wide(path: &Path) -> Vec<u16> {
        path.as_os_str().encode_wide().chain(Some(0)).collect()
    }

    pub(super) fn rename_durable(from: &Path, to: &Path) -> io::Result<()> {
        let from = wide(from);
        let to = wide(to);
        let ok = unsafe {
            MoveFileExW(
                from.as_ptr(),
                to.as_ptr(),
                MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH,
            )
        };
        if ok != 0 {
            Ok(())
        } else {
            Err(io::Error::last_os_error())
        }
    }

    pub(super) fn sync_directory(_dir: &Path) -> io::Result<()> {
        // No directory flush exists on Windows; durability is provided by the
        // MOVEFILE_WRITE_THROUGH rename. See the module documentation.
        Ok(())
    }
}
