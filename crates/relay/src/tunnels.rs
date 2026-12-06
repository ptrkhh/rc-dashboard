use std::{
    collections::HashMap,
    sync::{Mutex, MutexGuard, PoisonError},
};

use cdash_tunnel::REPLACED;
use tokio::sync::oneshot;
use tokio_yamux::Control;

struct Live {
    gen: u64,
    // The re-check of live tunnels reads it.
    #[allow(dead_code)]
    key: String,
    control: Control,
    close: oneshot::Sender<u16>,
}

#[derive(Default)]
struct State {
    next_gen: u64,
    live: HashMap<String, Live>,
}

/// The live tunnel of each address, newest wins.
#[derive(Default)]
pub struct Tunnels(Mutex<State>);

impl Tunnels {
    fn state(&self) -> MutexGuard<'_, State> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// A tunnel already there is told it was `REPLACED`. Returns this one's generation.
    pub fn insert(&self, label: &str, key: &str, control: Control, close: oneshot::Sender<u16>) -> u64 {
        let mut state = self.state();
        state.next_gen += 1;
        let gen = state.next_gen;
        let live = Live { gen, key: key.into(), control, close };
        if let Some(old) = state.live.insert(label.into(), live) {
            let _ = old.close.send(REPLACED);
        }
        gen
    }

    pub fn get(&self, label: &str) -> Option<Control> {
        self.state().live.get(label).map(|l| l.control.clone())
    }

    /// Only while `gen` is the live one: an old tunnel ending must not unregister its successor.
    pub fn remove(&self, label: &str, gen: u64) {
        let mut state = self.state();
        if state.live.get(label).is_some_and(|l| l.gen == gen) {
            state.live.remove(label);
        }
    }
}
