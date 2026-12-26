//! When each running session was last opened, kept across restarts in `$CLAUDE_DIR/cdash-opened.json`.

use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

const FILE: &str = "cdash-opened.json";

#[derive(Serialize, Deserialize)]
struct Saved {
    since: f64,
    opened: HashMap<String, f64>,
}

impl Saved {
    fn write(&self, file: &Path) -> std::io::Result<()> {
        let tmp = file.with_extension("json.tmp");
        std::fs::write(&tmp, serde_json::to_string(self)?)?;
        std::fs::rename(&tmp, file)
    }
}

pub struct Opened {
    file: PathBuf,
    saved: Mutex<Saved>,
}

impl Opened {
    /// A missing or unreadable file starts over at `now` and is written at once.
    pub fn load(claude_dir: &Path, now: f64) -> Opened {
        let file = claude_dir.join(FILE);
        let read = std::fs::read_to_string(&file).ok().and_then(|json| serde_json::from_str(&json).ok());
        let saved = read.unwrap_or_else(|| {
            let fresh = Saved { since: now, opened: HashMap::new() };
            let _ = fresh.write(&file); // the next `mark` writes it again, and reports why it cannot
            fresh
        });
        Opened { file, saved: Mutex::new(saved) }
    }

    /// When `name` was last opened; `since` when it never was.
    pub fn at(&self, name: &str) -> f64 {
        let saved = self.saved.lock().unwrap_or_else(|e| e.into_inner());
        saved.opened.get(name).copied().unwrap_or(saved.since)
    }

    // shortcut: every session leaves one line for good, and every change rewrites the file with a blocking write under the lock on an async thread; prune if it ever grows
    pub fn mark(&self, name: &str, now: f64) -> std::io::Result<()> {
        let mut saved = self.saved.lock().unwrap_or_else(|e| e.into_inner());
        saved.opened.insert(name.to_owned(), now);
        saved.write(&self.file)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::chat::tmux_io::tests::tempfile_path;

    #[test]
    fn a_first_run_counts_everything_as_opened_and_a_restart_remembers() {
        let d = tempfile_path("opened");
        std::fs::create_dir_all(&d).unwrap();
        let o = Opened::load(&d, 100.0);
        assert_eq!(o.at("cdash-a"), 100.0);
        o.mark("cdash-a", 200.0).unwrap();
        let again = Opened::load(&d, 900.0);
        assert_eq!((again.at("cdash-a"), again.at("cdash-b")), (200.0, 100.0), "the first run's time stays");
    }

    #[test]
    fn a_damaged_file_is_a_first_run() {
        let d = tempfile_path("opened-bad");
        std::fs::create_dir_all(&d).unwrap();
        for damaged in ["{\"since\":", "null", "{\"since\":1}"] {
            std::fs::write(d.join("cdash-opened.json"), damaged).unwrap();
            assert_eq!(Opened::load(&d, 500.0).at("cdash-a"), 500.0, "{damaged}");
            assert_eq!(Opened::load(&d, 900.0).at("cdash-a"), 500.0, "{damaged}: and it was written again");
        }
    }
}
