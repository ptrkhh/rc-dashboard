use std::{
    collections::HashMap,
    sync::{Arc, Mutex, MutexGuard, PoisonError},
};

use cdash_tunnel::{REPLACED, UNKNOWN_KEY};
use tokio::sync::{oneshot, Semaphore};
use tokio_yamux::Control;

use crate::directory::Directory;

struct Live {
    gen: u64,
    key: String,
    control: Control,
    /// One permit per stream open through this tunnel.
    streams: Arc<Semaphore>,
    /// One permit per stream a site of this computer holds, on top of its `streams` one.
    sites: Arc<Semaphore>,
    close: oneshot::Sender<u16>,
}

#[derive(Default)]
struct State {
    next_gen: u64,
    live: HashMap<String, Live>,
    /// The label the account service last said each tunnel key owns. It lets a key
    /// the relay has already seen back in while the service is down.
    known: HashMap<String, String>,
}

/// The live tunnel of each address, newest wins, and the keys the relay has seen.
#[derive(Default)]
pub struct Tunnels(Mutex<State>);

impl Tunnels {
    fn state(&self) -> MutexGuard<'_, State> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// A tunnel already there is told it was `REPLACED`. `streams` is how many streams
    /// may be open through this one at once, `sites` how many of those for its websites.
    /// Returns this one's generation.
    pub fn insert(&self, label: &str, key: &str, control: Control, close: oneshot::Sender<u16>, streams: usize, sites: usize) -> u64 {
        let mut state = self.state();
        state.next_gen += 1;
        let gen = state.next_gen;
        let (streams, sites) = (Arc::new(Semaphore::new(streams)), Arc::new(Semaphore::new(sites)));
        let live = Live { gen, key: key.into(), control, streams, sites, close };
        if let Some(old) = state.live.insert(label.into(), live) {
            let _ = old.close.send(REPLACED);
        }
        gen
    }

    /// The live tunnel's control, its streams and its sites' share of them.
    pub fn get(&self, label: &str) -> Option<(Control, Arc<Semaphore>, Arc<Semaphore>)> {
        self.state().live.get(label).map(|l| (l.control.clone(), l.streams.clone(), l.sites.clone()))
    }

    /// Only while `gen` is the live one: an old tunnel ending must not unregister its successor.
    pub fn remove(&self, label: &str, gen: u64) {
        let mut state = self.state();
        if state.live.get(label).is_some_and(|l| l.gen == gen) {
            state.live.remove(label);
        }
    }

    pub fn remember(&self, key: &str, label: &str) {
        self.state().known.insert(key.into(), label.into());
    }

    pub fn remembered(&self, key: &str) -> Option<String> {
        self.state().known.get(key).cloned()
    }

    /// The service says `key` owns nothing (or another address): drop it from memory and
    /// end its live tunnel, at once, with `UNKNOWN_KEY`.
    pub fn forget(&self, key: &str) {
        let mut state = self.state();
        state.known.remove(key);
        for (_, live) in state.live.extract_if(|_, l| l.key == key) {
            let _ = live.close.send(UNKNOWN_KEY);
        }
    }

    /// Asks the service again about every live tunnel. The same address: keep. Another
    /// address, or none: `forget`. No answer: keep, an outage drops nothing.
    pub async fn recheck(&self, dir: &Directory) {
        // The pairs are copied out first: the lock is never held across a lookup.
        let pairs: Vec<(String, String)> =
            self.state().live.iter().map(|(label, l)| (l.key.clone(), label.clone())).collect();
        // shortcut: one lookup at a time; batch them if one relay holds thousands of computers
        for (key, label) in pairs {
            match dir.address_for(&key).await {
                Ok(Some(now)) if now == label => {}
                Ok(_) => self.forget(&key),
                Err(_) => {}
            }
        }
    }
}
