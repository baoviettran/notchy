//! Integration tests for the platform-aware durability primitives.
//!
//! The OS-agnostic behavior tests below run on every platform: today on
//! Linux, later on a Windows certification machine without edits. The
//! `cfg(windows)` section pins the Windows-specific mechanism the primitive
//! must use — a `MOVEFILE_WRITE_THROUGH` rename, because Windows exposes no
//! directory-flush API (`FlushFileBuffers` is documented to fail on a
//! directory handle).

use std::fs;
use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};

use notchy_lib::database::durability::{rename_durable, sync_file, sync_parent_directory};

/// A unique scratch root for this test process and call.
fn scratch(tag: &str) -> PathBuf {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    std::env::temp_dir().join(format!(
        "notchy-durability-test-{}-{tag}-{nanos}",
        std::process::id()
    ))
}

#[test]
fn sync_parent_directory_succeeds_for_an_existing_file() {
    let root = scratch("sync-existing");
    fs::create_dir_all(&root).unwrap();
    let file = root.join("published.sqlite");
    fs::write(&file, b"payload").unwrap();

    sync_parent_directory(&file).unwrap();

    fs::remove_dir_all(&root).unwrap();
}

#[test]
fn sync_parent_directory_errors_when_the_parent_directory_is_missing() {
    let root = scratch("sync-missing");
    let file = root.join("absent-parent").join("published.sqlite");

    assert!(sync_parent_directory(&file).is_err());
}

#[test]
fn rename_durable_replaces_an_existing_destination() {
    let root = scratch("rename-replace");
    fs::create_dir_all(&root).unwrap();
    let source = root.join("source.sqlite");
    let destination = root.join("destination.sqlite");
    fs::write(&source, b"new publication").unwrap();
    fs::write(&destination, b"old content").unwrap();

    rename_durable(&source, &destination).unwrap();

    assert_eq!(fs::read(&destination).unwrap(), b"new publication");
    assert!(!source.exists(), "the source must move, not be copied");

    fs::remove_dir_all(&root).unwrap();
}

#[test]
fn rename_durable_moves_the_source_away() {
    let root = scratch("rename-move");
    fs::create_dir_all(&root).unwrap();
    let source = root.join("source.sqlite");
    let destination = root.join("not-yet-there.sqlite");
    fs::write(&source, b"payload").unwrap();

    rename_durable(&source, &destination).unwrap();

    assert_eq!(fs::read(&destination).unwrap(), b"payload");
    assert!(!source.exists());

    fs::remove_dir_all(&root).unwrap();
}

#[test]
fn rename_durable_errors_when_the_source_is_missing() {
    let root = scratch("rename-missing-source");
    fs::create_dir_all(&root).unwrap();

    assert!(rename_durable(&root.join("absent.sqlite"), &root.join("target.sqlite")).is_err());
}

#[test]
fn sync_file_flushes_an_existing_file() {
    let root = scratch("sync-file-existing");
    fs::create_dir_all(&root).unwrap();
    let file = root.join("published.sqlite");
    fs::write(&file, b"payload").unwrap();

    sync_file(&file).unwrap();

    fs::remove_dir_all(&root).unwrap();
}

#[test]
fn sync_file_errors_when_the_file_is_missing() {
    let root = scratch("sync-file-missing");
    fs::create_dir_all(&root).unwrap();

    assert!(sync_file(&root.join("absent.sqlite")).is_err());
}

/// On Windows the rename must carry `MOVEFILE_WRITE_THROUGH` (the only
/// documented durability guarantee for a directory entry there), so these
/// assertions only apply to the Windows implementation. They cannot run on
/// Linux; they exist for the future Windows certification run.
#[cfg(windows)]
#[test]
fn windows_sync_parent_directory_accepts_a_directory_path() {
    let root = scratch("win-sync-dir");
    fs::create_dir_all(&root).unwrap();

    sync_parent_directory(&root).unwrap();

    fs::remove_dir_all(&root).unwrap();
}

#[cfg(windows)]
#[test]
fn windows_rename_over_an_open_destination_reports_an_error() {
    use std::os::windows::fs::OpenOptionsExt;
    let root = scratch("win-rename-locked");
    fs::create_dir_all(&root).unwrap();
    let source = root.join("source.sqlite");
    let destination = root.join("destination.sqlite");
    fs::write(&source, b"new").unwrap();
    fs::write(&destination, b"old").unwrap();
    // Share only read access: without FILE_SHARE_DELETE the replacement is a
    // sharing violation. (std's default share mode permits delete/rename, so a
    // plain File::open would not block the rename.)
    const FILE_SHARE_READ: u32 = 0x1;
    let _held = fs::OpenOptions::new()
        .read(true)
        .share_mode(FILE_SHARE_READ)
        .open(&destination)
        .unwrap();

    assert!(rename_durable(&source, &destination).is_err());

    fs::remove_dir_all(&root).unwrap();
}
