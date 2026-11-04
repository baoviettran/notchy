//! Awaited close handshake between the native window and its webview: the
//! webview persists durable drafts and then acknowledges; a dead webview can
//! only delay the close for the bounded lifetime of one pending request.

use std::collections::HashMap;
use std::time::{Duration, Instant};

use serde::Serialize;
use tauri::{AppHandle, Manager, State};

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

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CloseRequestedEvent {
    pub request_id: String,
}

#[tauri::command]
pub fn app_close_ack(
    app: AppHandle,
    handshake: State<'_, Arc<Mutex<CloseHandshake>>>,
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
}

#[tauri::command]
pub fn app_close_cancel(
    handshake: State<'_, Arc<Mutex<CloseHandshake>>>,
    request_id: String,
) {
    handshake.lock().expect("close handshake mutex").cancel(&request_id);
}

/// Spawns the sweeper thread that bounds outstanding handshakes.
pub fn spawn_close_handshake_sweeper(handshake: Arc<Mutex<CloseHandshake>>) {
    std::thread::Builder::new()
        .name("close-handshake-sweeper".into())
        .spawn(move || loop {
            std::thread::sleep(Duration::from_secs(1));
            handshake.lock().expect("close handshake mutex").expire_all(Instant::now());
        })
        .ok();
}
