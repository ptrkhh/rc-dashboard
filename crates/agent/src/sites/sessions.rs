//! The one-use codes and the sessions that let a browser into one site.

use crate::auth::session::new_sid;
use std::collections::HashMap;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::Duration;
use tokio::time::Instant;

/// Whether the sign-in behind a site session still stands.
pub type Live = Arc<dyn Fn() -> bool + Send + Sync>;
pub const CODE_LIFE: Duration = Duration::from_secs(60);

/// What a code or a session opens, and on whose sign-in.
struct Entry {
    origin: String,
    live: Live,
}

#[derive(Default)]
struct Maps {
    /// By code, with when it expires.
    codes: HashMap<String, (Entry, Instant)>,
    /// By session id.
    sessions: HashMap<String, Entry>,
}

#[derive(Default)]
pub struct SiteSessions {
    maps: Mutex<Maps>,
    /// The sites served at a port of their own, and that port; see `front::own_port`.
    pub own_ports: Mutex<HashMap<u16, u16>>,
}

impl SiteSessions {
    fn lock(&self) -> MutexGuard<'_, Maps> {
        self.maps.lock().unwrap_or_else(PoisonError::into_inner)
    }

    pub fn code(&self, origin: &str, live: Live) -> String {
        let code = new_sid();
        let now = Instant::now();
        let mut maps = self.lock();
        maps.codes.retain(|_, (_, until)| *until > now);
        // shortcut: where the dashboard asks for no sign-in these stay until the agent restarts, give them an age when their number matters
        maps.sessions.retain(|_, s| (s.live)());
        maps.codes.insert(code.clone(), (Entry { origin: origin.into(), live }, now + CODE_LIFE));
        code
    }

    /// The new session's id. The code is spent whatever the answer.
    pub fn redeem(&self, code: &str, origin: &str) -> Option<String> {
        let mut maps = self.lock();
        let (entry, until) = maps.codes.remove(code)?;
        if until <= Instant::now() || entry.origin != origin || !(entry.live)() {
            return None;
        }
        let sid = new_sid();
        maps.sessions.insert(sid.clone(), entry);
        Some(sid)
    }

    pub fn live(&self, sid: &str, origin: &str) -> Option<Live> {
        let mut maps = self.lock();
        let entry = maps.sessions.get(sid)?;
        if !(entry.live)() {
            maps.sessions.remove(sid);
            return None;
        }
        (entry.origin == origin).then(|| Arc::clone(&entry.live))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicBool, Ordering};

    const A: &str = "http://5173.localhost:8080";
    const B: &str = "http://8888.localhost:8080";

    fn signed_in() -> Live {
        Arc::new(|| true)
    }

    #[tokio::test(start_paused = true)]
    async fn a_code_works_once_for_its_own_site_within_a_minute() {
        let s = SiteSessions::default();
        let code = s.code(A, signed_in());
        tokio::time::advance(CODE_LIFE - Duration::from_secs(1)).await;
        let sid = s.redeem(&code, A).expect("still within the minute");
        assert!(sid != code && s.live(&sid, A).is_some());
        assert!(s.live(&code, A).is_none(), "a code is not a session");
        assert_eq!(s.redeem(&code, A), None, "a code works once");

        let code = s.code(A, signed_in());
        tokio::time::advance(CODE_LIFE).await;
        assert_eq!(s.redeem(&code, A), None, "a minute is all it has");

        let code = s.code(A, signed_in());
        assert_eq!(s.redeem(&code, B), None);
        assert_eq!(s.redeem(&code, A), None, "a try at another site spends it too");

        s.code(A, signed_in());
        tokio::time::advance(CODE_LIFE).await;
        s.code(A, signed_in());
        assert_eq!(s.lock().codes.len(), 1, "expired codes are dropped");
    }

    #[test]
    fn a_session_ends_with_the_sign_in_behind_it() {
        let s = SiteSessions::default();
        let on = Arc::new(AtomicBool::new(true));
        let live: Live = {
            let on = Arc::clone(&on);
            Arc::new(move || on.load(Ordering::SeqCst))
        };
        let sid = s.redeem(&s.code(A, Arc::clone(&live)), A).unwrap();
        let other = s.redeem(&s.code(A, Arc::clone(&live)), A).unwrap();
        let pending = s.code(A, live);
        assert!(s.live(&sid, A).is_some_and(|l| l()));

        on.store(false, Ordering::SeqCst);
        assert!(s.live(&sid, A).is_none());
        assert_eq!(s.redeem(&pending, A), None);

        on.store(true, Ordering::SeqCst);
        assert!(s.live(&sid, A).is_none(), "once ended, forgotten");
        assert_eq!(s.redeem(&pending, A), None, "spent by the refused try");

        on.store(false, Ordering::SeqCst);
        s.code(B, signed_in());
        assert!(!s.lock().sessions.contains_key(&other), "a new code drops the sessions that ended");
    }

    #[test]
    fn a_session_for_one_site_opens_no_other() {
        let s = SiteSessions::default();
        let sid = s.redeem(&s.code(A, signed_in()), A).unwrap();
        assert!(s.live(&sid, B).is_none());
        assert!(s.live(&sid, A).is_some(), "asking for another site does not end it");
        assert!(s.live("", A).is_none());
    }
}
