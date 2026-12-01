//! Awaited close handshake between the native window and its webview: the
//! webview persists durable drafts and then acknowledges; a dead webview can
//! only delay the close for the bounded lifetime of one pending request.

use std::collections::HashMap;
use std::time::{Duration, Instant};

use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, State};

use std::sync::{Arc, Mutex};

/// How long the webview has to finish its draft flush before the close stays
/// unprocessed and the window remains open.
pub const CLOSE_HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(10);

#[derive(Debug, Default)]
pub struct CloseHandshake {
    pending: HashMap<String, PendingClose>,
}

#[derive(Debug)]
struct PendingClose {
    label: String,
    started: Instant,
}

impl CloseHandshake {
    /// Registers a close request for later ack; false when already pending.
    pub fn begin(&mut self, request_id: &str, label: &str, now: Instant) -> bool {
        if self.pending.contains_key(request_id) {
            return false;
        }
        self.pending.insert(
            request_id.to_string(),
            PendingClose { label: label.to_string(), started: now },
        );
        true
    }

    /// The awaited ack frees the window and yields the label that asked to close.
    pub fn ack(&mut self, request_id: &str, _now: Instant) -> Option<String> {
        self.pending.remove(request_id).map(|pending| pending.label)
    }

    /// Drops one request still pending past the bound; the window stays open.
    pub fn expire(&mut self, request_id: &str, now: Instant) -> bool {
        let timed_out = matches!(
            self.pending.get(request_id),
            Some(pending) if now.duration_since(pending.started) >= CLOSE_HANDSHAKE_TIMEOUT
        );
        if timed_out {
            self.pending.remove(request_id);
        }
        timed_out
    }

    /// The webview answered "keep the window open".
    pub fn cancel(&mut self, request_id: &str) -> bool {
        self.pending.remove(request_id).is_some()
    }

    /// Sweeps every expired pending request.
    pub fn expire_all(&mut self, now: Instant) -> usize {
        let expired: Vec<String> = self
            .pending
            .iter()
            .filter(|(_, pending)| now.duration_since(pending.started) >= CLOSE_HANDSHAKE_TIMEOUT)
            .map(|(id, _)| id.clone())
            .collect();
        for id in &expired {
            self.pending.remove(id);
        }
        expired.len()
    }

    #[allow(dead_code)]
    pub fn is_pending(&self, request_id: &str) -> bool {
        self.pending.contains_key(request_id)
    }
}

/// Quit-scoped view over the same awaited handshake: a quit stays pending
/// until every emitting webview settles its request (ack or cancel) or the
/// sweeper expires it, and only then may the process exit.
#[derive(Debug, Default)]
pub struct QuitHandshake {
    pending: HashMap<String, Instant>,
    active: bool,
}

impl QuitHandshake {
    /// Arms the quit with one pending close request; false when already tracked.
    pub fn begin(&mut self, request_id: &str, now: Instant) -> bool {
        if self.pending.contains_key(request_id) {
            return false;
        }
        self.active = true;
        self.pending.insert(request_id.to_string(), now);
        true
    }

    /// True while a quit is armed and every request has settled.
    pub fn should_exit(&self) -> bool {
        self.active && self.pending.is_empty()
    }

    /// Removes one request; returns true when it was still pending.
    pub fn settle(&mut self, request_id: &str) -> bool {
        self.pending.remove(request_id).is_some()
    }

    /// True while the quit still waits on at least one request.
    pub fn is_empty(&self) -> bool {
        self.pending.is_empty()
    }

    /// A webview chose to keep its window open: the quit aborts instead of exiting.
    pub fn abort(&mut self) {
        self.active = false;
    }

    /// Drops every request past the bound; returns how many expired.
    pub fn expire_all(&mut self, now: Instant) -> usize {
        let expired: Vec<String> = self
            .pending
            .iter()
            .filter(|(_, started)| now.duration_since(**started) >= CLOSE_HANDSHAKE_TIMEOUT)
            .map(|(id, _)| id.clone())
            .collect();
        for id in &expired {
            self.pending.remove(id);
        }
        expired.len()
    }

    #[allow(dead_code)]
    pub fn is_pending(&self, request_id: &str) -> bool {
        self.pending.contains_key(request_id)
    }
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CloseRequestedEvent {
    pub request_id: String,
}

/// Ask a window's webview to flush durable drafts before its close completes.
/// Returns the registered request id, or None when the fallback hid the window
/// (no managed handshake state) — such windows cannot join an awaited quit.
pub fn begin_close_handshake(app: &AppHandle, label: &str) -> Option<String> {
    let request_id = ulid::Ulid::generate().to_string();
    let guard = app
        .try_state::<Arc<Mutex<CloseHandshake>>>()
        .is_some_and(|handshake| {
            handshake
                .lock()
                .expect("close handshake mutex")
                .begin(&request_id, label, Instant::now())
        });
    if guard {
        let _ = app.emit_to(label, "app:close-requested", CloseRequestedEvent { request_id: request_id.clone() });
        Some(request_id)
    } else if let Some(window) = app.get_webview_window(label) {
        let _ = window.hide();
        None
    } else {
        None
    }
}

/// Quit through the same awaited handshake: every live draft-bearing window is
/// asked to flush, and the process exits only once all requests settle or the
/// sweeper expires them. A webview that answers "keep the window open" aborts.
pub fn begin_quit(app: &AppHandle) {
    let Some(state) = app.try_state::<Arc<Mutex<QuitHandshake>>>() else {
        app.exit(0);
        return;
    };
    let mut quit = state.lock().expect("close handshake mutex");
    *quit = QuitHandshake::default();
    for label in ["main", "quick-add"] {
        if app.get_webview_window(label).is_none() { continue; }
        if let Some(request_id) = begin_close_handshake(app, label) {
            quit.begin(&request_id, Instant::now());
        }
    }
    if quit.is_empty() {
        // No window joined the handshake: nothing can hold the exit hostage.
        drop(quit);
        app.exit(0);
    }
}

/// Acks also settle a pending quit; the exit happens once the last one lands.
fn settle_quit(app: &AppHandle, quit: &State<'_, Arc<Mutex<QuitHandshake>>>, request_id: &str) {
    let should_exit = {
        let mut quit = quit.lock().expect("close handshake mutex");
        quit.settle(request_id);
        quit.should_exit()
    };
    if should_exit {
        app.exit(0);
    }
}

#[tauri::command]
pub fn app_close_ack(
    app: AppHandle,
    handshake: State<'_, Arc<Mutex<CloseHandshake>>>,
    quit: State<'_, Arc<Mutex<QuitHandshake>>>,
    request_id: String,
) {
    let label = handshake.lock().expect("close handshake mutex").ack(&request_id, Instant::now());
    if let Some(label) = label {
        // The emit-time `Instant` unknown here is not a problem: ack only acts
        // on a still-pending request and expiry leaves nothing to free.
        if let Some(window) = app.get_webview_window(&label) {
            let _ = window.hide();
        }
    }
    settle_quit(&app, &quit, &request_id);
}

#[tauri::command]
pub fn app_close_cancel(
    handshake: State<'_, Arc<Mutex<CloseHandshake>>>,
    quit: State<'_, Arc<Mutex<QuitHandshake>>>,
    request_id: String,
) {
    handshake.lock().expect("close handshake mutex").cancel(&request_id);
    // A webview that keeps its window open aborts a pending quit instead of exiting.
    quit.lock().expect("close handshake mutex").abort();
}

/// Spawns the sweeper thread that bounds outstanding handshakes, including an
/// armed quit whose webviews never answered inside the timeout.
pub fn spawn_close_handshake_sweeper(
    handshake: Arc<Mutex<CloseHandshake>>,
    quit: Arc<Mutex<QuitHandshake>>,
    app: AppHandle,
) {
    std::thread::Builder::new()
        .name("close-handshake-sweeper".into())
        .spawn(move || loop {
            std::thread::sleep(Duration::from_secs(1));
            let now = Instant::now();
            handshake.lock().expect("close handshake mutex").expire_all(now);
            let should_exit = {
                let mut quit = quit.lock().expect("close handshake mutex");
                quit.expire_all(now);
                quit.should_exit()
            };
            if should_exit {
                app.exit(0);
                return;
            }
        })
        .ok();
}
