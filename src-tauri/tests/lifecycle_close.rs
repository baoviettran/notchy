//! Lifecycle close-handshake contract (Task 4).
//!
//! The native half of the awaited close handshake: a CloseRequested stays open
//! until the webview acknowledges after its durable draft flush, and a dead
//! webview cannot wedge the window closed forever.

use std::sync::{Arc, Mutex};

use std::time::{Duration, Instant};

use notchy_lib::lifecycle::CloseHandshake;

#[test]
fn a_close_request_stays_open_until_the_webview_acknowledges() {
	let handshake = Arc::new(Mutex::new(CloseHandshake::default()));
	let now = Instant::now();
	assert!(handshake.lock().unwrap().begin("request-1", "main", now));
	assert_eq!(handshake.lock().unwrap().ack("request-2", now), None, "an unknown request id must not close anything");
	assert_eq!(handshake.lock().unwrap().ack("request-1", now), Some("main".into()), "the awaited ack frees the window");
	assert_eq!(handshake.lock().unwrap().ack("request-1", now), None, "a repeated ack is a no-op");
}

#[test]
fn an_unacknowledged_close_request_expires_with_the_window_still_open() {
	let handshake = Arc::new(Mutex::new(CloseHandshake::default()));
	let started = Instant::now();
	assert!(handshake.lock().unwrap().begin("request-1", "main", started));
	assert!(!handshake.lock().unwrap().expire("request-1", started + Duration::from_secs(9)), "inside the bound the request is still pending");
	assert!(handshake.lock().unwrap().expire("request-1", started + Duration::from_secs(10)), "past the bound the handshake drops");
	assert_eq!(handshake.lock().unwrap().ack("request-1", Instant::now()), None, "nothing hides after the expiry");
}

#[test]
fn a_canceled_close_request_leaves_the_window_open_without_the_issue_resent() {
	let handshake = Arc::new(Mutex::new(CloseHandshake::default()));
	let now = Instant::now();
	assert!(handshake.lock().unwrap().begin("request-1", "main", now));
	assert!(handshake.lock().unwrap().cancel("request-1"));
	assert_eq!(handshake.lock().unwrap().ack("request-1", now), None);
	assert!(!handshake.lock().unwrap().expire("request-1", now + Duration::from_secs(10)));
}
