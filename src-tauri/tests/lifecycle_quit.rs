//! Quit path: a tray/command quit must wait for every draft-bearing webview's
//! awaited handshake to settle (or hit the same bounded timeout) before the
//! process exits, mirroring the window-close handshake.

use notchy_lib::lifecycle::{QuitHandshake, CLOSE_HANDSHAKE_TIMEOUT};
use std::time::{Duration, Instant};

#[test]
fn a_quit_waits_for_every_webview_ack() {
	let mut quit = QuitHandshake::default();
	quit.begin("r-1", Instant::now());
	quit.begin("r-2", Instant::now());
	assert!(!quit.should_exit());

	quit.settle("r-1"); // one webview acknowledged
	assert!(!quit.should_exit());
	assert!(quit.is_pending("r-2"));
	quit.settle("unknown"); // ids that belong to no quit request never trigger the exit
	assert!(!quit.should_exit());

	quit.settle("r-2"); // last ack: only now may the process exit
	assert!(quit.should_exit());
}

#[test]
fn an_unacked_quit_request_expires() {
	let mut quit = QuitHandshake::default();
	let now = Instant::now();
	quit.begin("r-1", now);
	quit.begin("r-2", now + Duration::from_secs(5));
	assert_eq!(quit.expire_all(now + CLOSE_HANDSHAKE_TIMEOUT - Duration::from_secs(1)), 0);
	assert!(!quit.should_exit());
	assert_eq!(quit.expire_all(now + CLOSE_HANDSHAKE_TIMEOUT), 1); // r-1 only
	assert!(!quit.should_exit()); // r-2 is still inside its own bound
	assert_eq!(quit.expire_all(now + Duration::from_secs(5) + CLOSE_HANDSHAKE_TIMEOUT), 1);
	assert!(quit.should_exit()); // every pending quit request is past its bound
}

#[test]
fn a_canceled_quit_request_aborts_the_exit() {
	let mut quit = QuitHandshake::default();
	quit.begin("r-1", Instant::now());
	quit.begin("r-2", Instant::now());
	// The webview answered "keep the window open": the quit aborts instead of exiting.
	quit.abort();
	assert!(!quit.should_exit());
	assert!(quit.is_pending("r-2"));

	quit.settle("r-1");
	quit.settle("r-2"); // a late ack must not resurrect the aborted quit
	assert!(!quit.should_exit());
}
