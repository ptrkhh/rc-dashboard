//! Sessions of visitors who came through the relay: in memory like password
//! sessions, but 30 days, and each remembers the account sign-in behind it so
//! a check-in can drop the ones whose sign-in has ended.

use crate::auth::session::new_sid;
use std::collections::{HashMap, HashSet};
use std::sync::Mutex;
use std::time::{Duration, Instant};

pub const ACCOUNT_SESSION_TTL: Duration = Duration::from_secs(30 * 24 * 60 * 60);

struct Grant {
    expires: Instant,
    /// The account sign-in this session was opened with.
    signin: String,
    /// Whole unix seconds, from the account service's clock.
    issued_at: i64,
}

#[derive(Default)]
pub struct AccountSessions {
    map: Mutex<HashMap<String, Grant>>,
}

impl AccountSessions {
    fn lock(&self) -> std::sync::MutexGuard<'_, HashMap<String, Grant>> {
        self.map.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub fn mint(&self, signin: &str, issued_at: i64) -> String {
        self.mint_until(signin, issued_at, Instant::now() + ACCOUNT_SESSION_TTL)
    }

    fn mint_until(&self, signin: &str, issued_at: i64, expires: Instant) -> String {
        let sid = new_sid();
        self.lock().insert(
            sid.clone(),
            Grant {
                expires,
                signin: signin.to_string(),
                issued_at,
            },
        );
        sid
    }

    pub fn is_valid(&self, sid: &str) -> bool {
        !sid.is_empty()
            && self
                .lock()
                .get(sid)
                .is_some_and(|g| g.expires > Instant::now())
    }

    pub fn revoke(&self, sid: &str) {
        self.lock().remove(sid);
    }

    /// The sign-ins behind the live sessions, each once.
    pub fn signins(&self) -> Vec<String> {
        let now = Instant::now();
        let all: HashSet<String> = self
            .lock()
            .values()
            .filter(|g| g.expires > now)
            .map(|g| g.signin.clone())
            .collect();
        all.into_iter().collect()
    }

    /// Drops the sessions whose sign-in is in `ended`, and those issued at or
    /// before `valid_from` ("sign out everywhere"). Both times are whole
    /// seconds from the database clock, so `<=` is deliberate: a sign-in made
    /// in the same second as the sign-out cannot be told from one before it.
    /// Returns how many went.
    pub fn drop_ended(&self, ended: &[String], valid_from: i64) -> usize {
        let mut map = self.lock();
        let before = map.len();
        map.retain(|_, g| !ended.contains(&g.signin) && g.issued_at > valid_from);
        before - map.len()
    }

    pub fn clear(&self) {
        self.lock().clear();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_session_is_valid_until_revoked_or_cleared() {
        let s = AccountSessions::default();
        let sid = s.mint("s1", 100);
        assert_eq!(sid.len(), 43, "the same format as a password session's id");
        assert!(s.is_valid(&sid));
        assert!(!s.is_valid("other") && !s.is_valid(""));
        s.revoke(&sid);
        assert!(!s.is_valid(&sid));
        let a = s.mint("s1", 100);
        let b = s.mint("s2", 100);
        s.clear();
        assert!(!s.is_valid(&a) && !s.is_valid(&b));
        assert!(s.signins().is_empty());
    }

    #[test]
    fn the_lifetime_is_thirty_days() {
        assert_eq!(ACCOUNT_SESSION_TTL, Duration::from_secs(2_592_000));
        let s = AccountSessions::default();
        let sid = s.mint_until("s1", 1, Instant::now() - Duration::from_secs(1));
        assert!(
            !s.is_valid(&sid),
            "an expired session does not open anything"
        );
        assert!(s.signins().is_empty(), "and its sign-in is not asked about");
    }

    #[test]
    fn signins_lists_each_one_once() {
        let s = AccountSessions::default();
        for (signin, at) in [("s1", 1), ("s1", 2), ("s2", 3)] {
            s.mint(signin, at);
        }
        let mut got = s.signins();
        got.sort();
        assert_eq!(got, ["s1", "s2"]);
    }

    #[test]
    fn drop_ended_drops_by_signin_and_by_the_cutoff_and_counts() {
        let s = AccountSessions::default();
        let a = s.mint("s1", 100);
        let b = s.mint("s1", 200);
        let c = s.mint("s2", 100);
        let d = s.mint("s3", 150);
        assert_eq!(
            s.drop_ended(&[], 0),
            0,
            "nothing ended, nothing before the cutoff"
        );
        assert!([&a, &b, &c, &d].iter().all(|x| s.is_valid(x)));

        // s2 ended; and `a` was issued in the second of the cutoff, which is dropped too.
        assert_eq!(s.drop_ended(&["s2".to_string()], 100), 2);
        assert!(!s.is_valid(&a) && !s.is_valid(&c));
        assert!(s.is_valid(&b) && s.is_valid(&d));

        assert_eq!(s.drop_ended(&[], 149), 0, "149 is before 150: kept");
        assert_eq!(s.drop_ended(&[], 150), 1, "150 is the same second: dropped");
        assert!(!s.is_valid(&d) && s.is_valid(&b));

        // An ended sign-in takes all its sessions; a name that is not there takes none.
        s.mint("s1", 300);
        assert_eq!(s.drop_ended(&["nobody".to_string()], 0), 0);
        assert_eq!(s.drop_ended(&["s1".to_string()], 0), 2);
        assert!(s.signins().is_empty());
    }
}
