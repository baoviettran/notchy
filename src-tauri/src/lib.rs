#![allow(clippy::too_many_arguments, clippy::useless_format, clippy::unnecessary_sort_by, clippy::suspicious_open_options)]
// from_str: MetaKey::from_str is intentional, not std::str::FromStr
#![allow(clippy::should_implement_trait)]

pub mod database;
pub mod lifecycle;
pub mod profiles;

use std::sync::Mutex;
use lifecycle::{app_close_ack, app_close_cancel};

use tauri::{
    Manager,
    menu::{Menu, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
};

use database::commands::*;
use profiles::commands::*;
use profiles::paths::ProfilePaths;
use profiles::coordinator::ProfileCoordinator;
use std::sync::Arc;
use tauri::Emitter;

/// Quick-capture window. `true` registers the global shortcut, the tray
/// "Quick Add" item, and tray-left-click capture. Set to `false` to disable
/// the feature entirely (the hidden window stays in the config, just
/// unreachable).
const QUICK_ADD_ENABLED: bool = true;

fn show_quick_add(app: &tauri::AppHandle) {
    if let Some(w) = app.get_webview_window("quick-add") {
        let _ = w.show();
        let _ = w.set_focus();
    }
}

fn show_main(app: &tauri::AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.show();
        let _ = w.set_focus();
    }
}

/// Ask a window's webview to flush durable drafts before its close completes.
/// Without a live handshake the window hides immediately (sudden-death path).
fn begin_close_handshake(app: &tauri::AppHandle, label: &str) {
    let request_id = ulid::Ulid::generate().to_string();
    let guard = app
        .try_state::<Arc<std::sync::Mutex<lifecycle::CloseHandshake>>>()
        .is_some_and(|handshake| {
            handshake
                .lock()
                .expect("close handshake mutex")
                .begin(&request_id, label, std::time::Instant::now())
        });
    if guard {
        let _ = app.emit_to(label, "app:close-requested", lifecycle::CloseRequestedEvent { request_id });
    } else if let Some(w) = app.get_webview_window(label) {
        let _ = w.hide();
    }
}

#[tauri::command]
fn quit_app(app: tauri::AppHandle) {
    app.exit(0);
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_log::Builder::new().build())
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .invoke_handler(tauri::generate_handler![
            quit_app,
            profiles_bootstrap,
            profiles_load,
            profile_window_ready,
            profile_prepare_transition,
            profile_ack_transition,
            profile_cancel_transition,
            profile_paths,
            profile_discover_backups,
            profile_create,
            profile_rename,
            profile_activate,
            profile_backup,
            profile_export_backup,
            profile_inspect_restore,
            profile_cancel_restore,
            profile_restore,
            profile_reset,
            profile_delete,
            app_preferences_set,
            // Lifecycle commands
            app_close_ack,
            app_close_cancel,
            // Account commands
            account_list,
            account_get,
            account_get_balance,
            account_get_balance_as_of,
            account_create,
            account_update,
            account_delete,
            account_restore,
            // Transaction commands
            transaction_list,
            transaction_get,
            draft_list,
            draft_get,
            draft_baseline,
            draft_claim,
            draft_release,
            draft_upsert,
            draft_discard,
            draft_submit,
            transaction_create,
            transaction_create_batch,
            transaction_update,
            transaction_delete,
            transaction_restore,
            transaction_duplicate,
            transaction_frequent,
            transaction_delete_many,
            transaction_set_tag_many,
            transaction_set_account_many,
            // Category commands
            category_list_buckets,
            category_create_bucket,
            category_rename_bucket,
            category_set_rollover_enabled,
            category_delete_bucket,
            category_list_tags,
            category_create_tag,
            category_rename_tag,
            category_move_tag,
            category_get_tag_transaction_info,
            category_delete_tag,
            // Budget commands
            budget_get_for_month,
            budget_get_spent_for_bucket,
            budget_get_rolled_over,
            budget_get_to_budget,
            budget_set_allocation,
            budget_copy_from_previous_month,
            budget_has_allocations,
            // Goal commands
            goal_list,
            goal_get,
            goal_create,
            goal_update,
            goal_delete,
            goal_restore,
            // Rule commands
            rule_list,
            rule_list_all,
            rule_create,
            rule_update,
            rule_delete,
            rule_upsert_learned,
            // Meta commands
            meta_get,
            meta_set,
            meta_delete,
            meta_is_first_run_complete,
            meta_get_locale,
            meta_get_currency,
            meta_is_tour_complete,
            meta_set_tour_complete,
            meta_set_first_run_complete,
            meta_get_default_quick_account,
            meta_set_default_quick_account,
            meta_clear_default_quick_account,
            // Debt commands
            debt_list,
            debt_write_off,
            // Reconciliation commands
            reconciliation_get_history,
            reconciliation_reconcile,
            // Report commands
            report_get_overview,
            report_get_trend,
            report_get_comparison,
            report_get_category_trend,
            report_get_stacked_category_series,
            report_get_year_over_year,
            report_get_net_worth_series,
            // Backup commands
            backup_automatic_status,
            backup_automatic_set_enabled,
            backup_automatic_check,
            backup_create,
            backup_export_sqlite,
            backup_export_csv,
            // Schedule commands
            schedule_post_due,
            schedule_list,
            schedule_list_due,
            schedule_create,
            schedule_update,
            schedule_delete,
            schedule_mark_posted,
            schedule_mark_errored,
        ])
        .plugin({
            let mut builder = tauri_plugin_global_shortcut::Builder::new();
            if QUICK_ADD_ENABLED {
                builder = builder
                    .with_shortcut("CmdOrCtrl+Shift+N")
                    .unwrap()
                    .with_handler(|app, _shortcut, event| {
                        if event.state == tauri_plugin_global_shortcut::ShortcutState::Pressed {
                            show_quick_add(app);
                        }
                    });
            }
            builder.build()
        })
        .setup(|app| {
            // Install the coordinator before webviews request profile bootstrap.
            let data_dir = app.path().app_data_dir().expect("failed to resolve app data dir");
            let config_dir = app.path().app_config_dir().expect("failed to resolve app config dir");
            let paths = ProfilePaths::new(config_dir, data_dir);
            let coordinator = ProfileCoordinator::open(paths)
                .expect("failed to open profile registry");
            app.manage(coordinator);

            // Awaited close handshake: the webview flushes durable drafts first.
            let close_handshake = Arc::new(Mutex::new(lifecycle::CloseHandshake::default()));
            app.manage(close_handshake.clone());
            lifecycle::spawn_close_handshake_sweeper(close_handshake);

            // A hidden webview remains a participant; only actual destruction releases it.
            for window in app.webview_windows().into_values() {
                let app_handle = app.handle().clone();
                let label = window.label().to_owned();
                window.on_window_event(move |event| {
                    if let tauri::WindowEvent::Destroyed = event {
                        if let Some(coordinator) = app_handle.try_state::<Arc<ProfileCoordinator>>() {
                            if let Some(ready) = coordinator.window_closed(&label) {
                                let _ = app_handle.emit_to("main", "profile:transition-ready", ready);
                            }
                        }
                    }
                });
            }

            let show = MenuItem::with_id(app, "show", "Show Notchy", true, None::<&str>)?;
            let quit = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?;
            let menu = if QUICK_ADD_ENABLED {
                let quick_add = MenuItem::with_id(app, "quick_add", "Quick Add", true, None::<&str>)?;
                Menu::with_items(app, &[&quick_add, &show, &quit])?
            } else {
                Menu::with_items(app, &[&show, &quit])?
            };

            // Hide-to-tray: the main window hides instead of closing, so the
            // tray "Show Notchy" item has something to restore. Without this,
            // clicking Show after closing the window does nothing because the
            // window no longer exists.
            if let Some(main) = app.get_webview_window("main") {
                let app_handle = app.handle().clone();
                main.on_window_event(move |event| {
                    if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                        api.prevent_close();
                        // Awaited handshake: the window stays open until the
                        // webview flushes its drafts and acks (or the
                        // sweeper's bound expires with it still open).
                        begin_close_handshake(&app_handle, "main");
                    }
                });
            }

            // Quick Add closes go through the same awaited handshake instead
            // of destroying the window with a pending draft in flight.
            if let Some(quick_add) = app.get_webview_window("quick-add") {
                let app_handle = app.handle().clone();
                quick_add.on_window_event(move |event| {
                    if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                        api.prevent_close();
                        begin_close_handshake(&app_handle, "quick-add");
                    }
                });
            }

            TrayIconBuilder::with_id("main-tray")
                .icon(app.default_window_icon().unwrap().clone())
                .menu(&menu)
                .show_menu_on_left_click(false)
                .on_menu_event(|app, event| match event.id.as_ref() {
                    "quick_add" => show_quick_add(app),
                    "show" => show_main(app),
                    "quit" => app.exit(0),
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = event
                    {
                        if QUICK_ADD_ENABLED {
                            show_quick_add(tray.app_handle());
                        } else {
                            show_main(tray.app_handle());
                        }
                    }
                })
                .build(app)?;

            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
