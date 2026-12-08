use std::{fs, path::{Path, PathBuf}};
use serde::{Deserialize, Serialize};
use ts_rs::TS;
use crate::database::{BackupFailurePoint, BackupSummary, BackupToken, DbError, DbResult, ErrorCode, OperationId};
use crate::database::backup::{discover_verified_backups, export_backup_to, export_backup_to_at, publish_backup};
use crate::database::connection::{create_dir_private, open_live_at, open_read_only_at};
use crate::database::manifest::{inspect_schema, validate_manifest, SchemaInspection};
use crate::database::migrations::{migrate_supported, now_iso_utc, FailurePoint, LATEST_SCHEMA_VERSION};
use super::coordinator::ProfileCoordinator;
use super::create::CreateFailurePoint;
use super::journal::{JournalPhase, JournalRecord, JournalStore};
use super::types::{OperationContext, ProfileRecord, ProfileSession, validate_name};

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct RestorePreview {
    pub token: String,
    pub suggested_name: String,
    pub schema_version: i64,
}

pub(super) struct PreviewEntry { pub path: PathBuf, pub digest: blake3::Hash }

fn invalid() -> DbError { DbError::new(ErrorCode::DatabaseInvalid) }
fn preview_digest(path: &Path) -> DbResult<blake3::Hash> {
    Ok(blake3::hash(&fs::read(path).map_err(|_| invalid())?))
}
fn validate_compatible(path: &Path) -> DbResult<i64> {
    let version = match inspect_schema(path) {
        SchemaInspection::Older { version } | SchemaInspection::Current { version } => version,
        SchemaInspection::TooOld { .. } => return Err(DbError::new(ErrorCode::SchemaTooOld)),
        SchemaInspection::Newer { .. } => return Err(DbError::new(ErrorCode::SchemaTooNew)),
        _ => return Err(invalid()),
    };
    validate_manifest(&open_read_only_at(path)?, version)?;
    Ok(version)
}

impl ProfileCoordinator {
    fn preview_root(&self) -> PathBuf { self.paths.data_dir.join("profile-operations/previews") }

    pub(super) fn profile_source(&self, id: &str) -> DbResult<PathBuf> {
        let state = self.state.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        if !state.registry.profiles.iter().any(|profile| profile.id == id) { return Err(DbError::new(ErrorCode::ProfileNotFound)); }
        Ok(self.paths.profile_dir(id)?.join("notchy.db"))
    }

    pub(super) fn labeled_snapshot(&self, id: &str) -> DbResult<PathBuf> {
        let source = self.profile_source(id)?;
        validate_compatible(&source)?;
        let name = {
            let state = self.state.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
            state.registry.profiles.iter().find(|p| p.id == id).ok_or_else(invalid)?.name.clone()
        };
        let root = self.preview_root();
        create_dir_private(&root).map_err(|_| invalid())?;
        let snapshot = root.join(format!("label-{}.sqlite", OperationId::generate().as_str()));
        export_backup_to(&source, &snapshot)?;
        let result = (|| -> DbResult<()> {
            let connection = open_live_at(&snapshot)?;
            connection.execute("INSERT OR REPLACE INTO app_meta (key, value) VALUES ('profile_display_name', ?1)", [&name]).map_err(|_| invalid())?;
            drop(connection);
            validate_compatible(&snapshot)?;
            Ok(())
        })();
        if result.is_err() { let _ = fs::remove_file(&snapshot); }
        result.map(|()| snapshot)
    }

    pub async fn backups(&self, id: &str) -> DbResult<Vec<BackupSummary>> {
        let _permit = self.transition.read().await;
        self.profile_source(id)?;
        let directory = self.paths.profile_dir(id)?.join("backups");
        if !directory.exists() { return Ok(Vec::new()); }
        let mut backups = discover_verified_backups(&directory)?;
        let reset_dir = directory.join("resets");
        if reset_dir.exists() { backups.extend(discover_verified_backups(reset_dir)?); }
        backups.sort_by(|a, b| b.id.cmp(&a.id));
        Ok(backups)
    }

    fn check_current_session(&self, session: &ProfileSession) -> DbResult<()> {
        let state = self.state.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        if state.active.as_ref().is_some_and(|active| active.session == *session) { Ok(()) }
        else { Err(DbError::new(ErrorCode::ProfileSessionExpired)) }
    }

    async fn backup_locked(&self, id: &str) -> DbResult<BackupToken> {
        let snapshot = self.labeled_snapshot(id)?;
        let destination = self.paths.profile_dir(id)?.join("backups");
        let result = publish_backup(&snapshot, &destination, BackupFailurePoint::None);
        let _ = fs::remove_file(snapshot);
        let token = result?;
        self.record_last_backup(id).await?;
        Ok(token)
    }

    /// Settings → Backup reads `last_backup_at` from the active profile. An
    /// inactive profile's database is left byte-for-byte untouched instead:
    /// no executor owns it, and backing it up must not mutate it.
    async fn record_last_backup(&self, id: &str) -> DbResult<()> {
        let manager = {
            let state = self.state.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
            state.active.as_ref().filter(|active| active.session.profile_id == id).map(|active| std::sync::Arc::clone(&active.manager))
        };
        let Some(manager) = manager else { return Ok(()) };
        manager.data_job(|state| crate::database::domains::set_meta(state.connection()?, "last_backup_at", &now_iso_utc())).await
    }

    pub async fn backup(&self, id: &str) -> DbResult<BackupToken> {
        let _permit = self.transition.write().await;
        self.backup_locked(id).await
    }

    pub async fn backup_for_session(&self, session: &ProfileSession) -> DbResult<BackupToken> {
        let _permit = self.transition.write().await;
        self.check_current_session(session)?;
        self.backup_locked(&session.profile_id).await
    }

    pub async fn export_backup(&self, id: &str, destination: &Path) -> DbResult<PathBuf> {
        self.export_backup_with_failpoint(id, destination, BackupFailurePoint::None).await
    }

    fn export_backup_locked(&self, id: &str, destination: &Path, failpoint: BackupFailurePoint) -> DbResult<PathBuf> {
        self.profile_source(id)?;
        self.validate_external_export(destination)?;
        let snapshot = self.labeled_snapshot(id)?;
        let result = export_backup_to_at(&snapshot, destination, failpoint);
        let _ = fs::remove_file(snapshot);
        result
    }

    pub async fn export_backup_with_failpoint(&self, id: &str, destination: &Path, failpoint: BackupFailurePoint) -> DbResult<PathBuf> {
        let _permit = self.transition.write().await;
        self.export_backup_locked(id, destination, failpoint)
    }

    pub async fn export_backup_for_session(&self, session: &ProfileSession, destination: &Path) -> DbResult<PathBuf> {
        let _permit = self.transition.write().await;
        self.check_current_session(session)?;
        self.export_backup_locked(&session.profile_id, destination, BackupFailurePoint::None)
    }

    pub fn validate_external_export(&self, destination: &Path) -> DbResult<()> {
        let absolute = if destination.is_absolute() { destination.to_path_buf() } else { std::env::current_dir().map_err(|_| invalid())?.join(destination) };
        let owned = fs::canonicalize(&self.paths.data_dir).unwrap_or_else(|_| self.paths.data_dir.clone());
        let config = fs::canonicalize(&self.paths.config_dir).unwrap_or_else(|_| self.paths.config_dir.clone());
        let mut existing = absolute.as_path();
        let mut missing = Vec::new();
        while !existing.exists() {
            let name = existing.file_name().ok_or_else(|| DbError::new(ErrorCode::InvalidInput))?;
            missing.push(name.to_owned());
            existing = existing.parent().ok_or_else(|| DbError::new(ErrorCode::InvalidInput))?;
        }
        let mut resolved = fs::canonicalize(existing).map_err(|_| invalid())?;
        for name in missing.iter().rev() { resolved.push(name); }
        if resolved.starts_with(&owned) || resolved.starts_with(&config) { return Err(DbError::new(ErrorCode::ProfileExportUnsafe)); }
        Ok(())
    }

    pub async fn inspect_restore(&self, source: &Path) -> DbResult<RestorePreview> {
        let _permit = self.transition.write().await;
        validate_compatible(source)?;
        let root = self.preview_root();
        create_dir_private(&root).map_err(|_| invalid())?;
        let token = OperationId::generate().as_str().to_owned();
        let path = root.join(format!("{token}.sqlite"));
        export_backup_to(source, &path)?;
        let version = match validate_compatible(&path) {
            Ok(version) => version,
            Err(error) => { let _ = fs::remove_file(&path); return Err(error); }
        };
        let name: Option<String> = open_read_only_at(&path)?.query_row(
            "SELECT value FROM app_meta WHERE key = 'profile_display_name'", [], |row| row.get(0)
        ).ok().and_then(|name: String| validate_name(&name).ok());
        let digest = preview_digest(&path)?;
        self.previews.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).insert(token.clone(), PreviewEntry { path, digest });
        let base_name = name.unwrap_or_else(|| source.file_stem().and_then(|stem| stem.to_str()).and_then(|stem| validate_name(stem).ok()).unwrap_or_else(|| "Recovered profile".into()));
        let existing = self.state.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).registry.profiles.iter().map(|p| p.name.clone()).collect::<Vec<_>>();
        let mut suggested_name = base_name.clone();
        for suffix in 2.. {
            if !existing.iter().any(|name| name == &suggested_name) { break; }
            let ending = format!(" ({suffix})");
            let stem = base_name.chars().take(80 - ending.chars().count()).collect::<String>();
            suggested_name = format!("{stem}{ending}");
        }
        Ok(RestorePreview { token, suggested_name, schema_version: version })
    }

    pub async fn cancel_restore(&self, token: &str) -> DbResult<()> {
        let _permit = self.transition.write().await;
        OperationId::parse(token).map_err(|_| DbError::new(ErrorCode::InvalidUlid))?;
        if let Some(entry) = self.previews.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).remove(token) {
            fs::remove_file(entry.path).map_err(|_| invalid())?;
        }
        Ok(())
    }

    pub async fn restore(&self, token: &str, name: &str, context: &OperationContext) -> DbResult<ProfileRecord> {
        self.restore_with_failpoint(token, name, context, CreateFailurePoint::None).await
    }

    pub async fn restore_with_failpoint(&self, token: &str, name: &str, context: &OperationContext, failpoint: CreateFailurePoint) -> DbResult<ProfileRecord> {
        let name = validate_name(name)?;
        OperationId::parse(&context.operation_id).map_err(|_| DbError::new(ErrorCode::InvalidUlid))?;
        let _permit = self.transition.write().await;
        let journals = JournalStore::new(self.paths.clone());
        if let Some(record) = journals.load(&context.operation_id)? {
            if record.kind != "restore" || record.result.name != name || record.source_token.as_deref() != Some(token) { return Err(DbError::new(ErrorCode::OperationIdConflict)); }
            return self.finish_create(record, failpoint);
        }
        let preview = {
            let previews = self.previews.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
            let entry = previews.get(token).ok_or_else(|| DbError::new(ErrorCode::InvalidInput))?;
            if preview_digest(&entry.path)? != entry.digest { return Err(invalid()); }
            entry.path.clone()
        };
        let version = validate_compatible(&preview)?;
        let target_id = OperationId::generate().as_str().to_owned();
        let stage = journals.stage_dir(&context.operation_id)?;
        journals.ensure_staging_root()?;
        create_dir_private(&stage).map_err(|_| invalid())?;
        let staged_db = stage.join("notchy.db");
        let staged = (|| -> DbResult<()> {
            export_backup_to(&preview, &staged_db)?;
            if version < LATEST_SCHEMA_VERSION { migrate_supported(&staged_db, version, FailurePoint::None)?; }
            crate::database::automatic_backup::bind_automatic_owner(&mut open_live_at(&staged_db)?, &target_id, true)?;
            validate_manifest(&open_read_only_at(&staged_db)?, LATEST_SCHEMA_VERSION)?;
            Ok(())
        })();
        if let Err(error) = staged { let _ = fs::remove_dir_all(&stage); return Err(error); }
        let result = ProfileRecord { id: target_id.clone(), name, created_at: now_iso_utc() };
        let record = JournalRecord {
            operation_id: context.operation_id.clone(), kind: "restore".into(), target_id: target_id.clone(),
            phase: JournalPhase::Prepared,
            staging_path: stage.to_string_lossy().into_owned(),
            target_path: self.paths.profile_dir(&target_id)?.to_string_lossy().into_owned(),
            result, source_token: Some(token.to_owned()),
        };
        journals.save(&record)?;
        let result = self.finish_create(record, failpoint)?;
        if let Some(entry) = self.previews.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).remove(token) {
            let _ = fs::remove_file(entry.path);
        }
        Ok(result)
    }
}
