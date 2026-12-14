use super::cache::mtime_ms;
use super::ctx::Ctx;
use super::fsio::read_if;
use super::sessions::{claude_name, transcript_file, Resumable};
use super::summaries::SummaryCache;
use crate::parse::history::HistoryGroup;
use crate::parse::search::Query;
use crate::parse::transcript::{parse_transcript, typed_messages};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use tokio::io::AsyncReadExt;

/// A claude session's branch sits in its first rows, so a head is enough.
const HEAD_BYTES: u64 = 64 * 1024;

/// `(mtime_ms, len)`: a value is reused only while both still match.
type Stamp = (f64, u64);
type Seen<T> = Mutex<HashMap<PathBuf, (Stamp, T)>>;

/// The text search matches against, read once per file version. A std `Mutex`
/// guards each map, never held across an `await`.
// shortcut: entries are never evicted; bounded by the sessions on disk. Add eviction if memory shows up.
#[derive(Default)]
pub struct SearchCache {
    branches: Seen<Option<String>>,
    typed: Seen<Arc<[String]>>,
    pastes: Mutex<HashMap<PathBuf, Option<String>>>,
}

fn recall<T: Clone>(seen: &Seen<T>, file: &Path, stamp: Stamp) -> Option<T> {
    let map = seen.lock().unwrap_or_else(|e| e.into_inner());
    map.get(file).filter(|(s, _)| *s == stamp).map(|(_, v)| v.clone())
}

fn remember<T>(seen: &Seen<T>, file: &Path, stamp: Stamp, value: T) {
    seen.lock().unwrap_or_else(|e| e.into_inner()).insert(file.to_path_buf(), (stamp, value));
}

async fn stamp(file: &Path) -> Option<Stamp> {
    let md = tokio::fs::metadata(file).await.ok()?;
    Some((mtime_ms(&md), md.len()))
}

/// At most the first `HEAD_BYTES`, cut back to the last whole line when the file goes on.
async fn read_head(file: &Path) -> Option<String> {
    let mut buf = Vec::new();
    tokio::fs::File::open(file).await.ok()?.take(HEAD_BYTES).read_to_end(&mut buf).await.ok()?;
    if buf.len() as u64 == HEAD_BYTES {
        buf.truncate(buf.iter().rposition(|&b| b == b'\n').map_or(0, |i| i + 1));
    }
    Some(String::from_utf8_lossy(&buf).into_owned())
}

impl SearchCache {
    /// The git branch a Claude session ran on.
    pub async fn branch(&self, file: &Path) -> Option<String> {
        let stamp = stamp(file).await?;
        if let Some(hit) = recall(&self.branches, file, stamp) {
            return hit;
        }
        let branch = read_head(file).await.and_then(|head| parse_transcript(&head).branch);
        remember(&self.branches, file, stamp, branch.clone());
        branch
    }

    /// Every message the person typed in a Codex or OpenCode session; empty when unreadable.
    pub async fn typed(&self, file: &Path) -> Arc<[String]> {
        let Some(stamp) = stamp(file).await else { return Arc::default() };
        if let Some(hit) = recall(&self.typed, file, stamp) {
            return hit;
        }
        // An unreadable file is remembered as empty too, until its stamp changes.
        let typed: Arc<[String]> = read_if(file).await.map(|text| typed_messages(&text).into()).unwrap_or_default();
        remember(&self.typed, file, stamp, Arc::clone(&typed));
        typed
    }

    /// A pasted text by its content hash. Paste files are named by their hash, so
    /// the first answer, a missing file included, is the answer for good.
    pub async fn paste(&self, claude_dir: &Path, hash: &str) -> Option<String> {
        if hash.is_empty() || hash.len() > 64 || !hash.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')) {
            return None;
        }
        let file = claude_dir.join("paste-cache").join(format!("{hash}.txt"));
        if let Some(hit) = self.pastes.lock().unwrap_or_else(|e| e.into_inner()).get(&file) {
            return hit.clone();
        }
        let text = read_if(&file).await;
        self.pastes.lock().unwrap_or_else(|e| e.into_inner()).insert(file, text.clone());
        text
    }
}

/// A session that matches a query, and the line of it to show.
pub struct Hit {
    pub line: Option<String>,
}

/// The project folder as a card shows it: the last component of its path.
pub(crate) fn folder(dir: Option<&str>) -> &str {
    dir.and_then(|d| Path::new(d).file_name()).and_then(|n| n.to_str()).unwrap_or("")
}

/// Every word must be found in the card's fields, the saved summary or something typed.
fn judge(q: &Query, fields: &[&str], typed: &[&str], summary: Option<&str>) -> Option<Hit> {
    if !q.matches(fields.iter().chain(typed).copied().chain(summary)) {
        return None;
    }
    let line = q.match_line(typed.iter().copied()).or_else(|| summary.and_then(|s| q.match_line([s])));
    Some(Hit { line })
}

/// Reads only what is cached or saved: no transcript is parsed and no summary job is queued.
pub async fn claude_hit(ctx: &Arc<Ctx>, q: &Query, g: &HistoryGroup) -> Option<Hit> {
    let file = transcript_file(ctx, g);
    let name = SummaryCache::saved_name(ctx, claude_name(ctx, g).await, Some(&file)).await;
    let branch = ctx.search.branch(&file).await;
    let summary = SummaryCache::saved_summary(ctx, &file).await;
    let mut typed: Vec<String> = g.typed.clone();
    for hash in &g.paste_hashes {
        typed.extend(ctx.search.paste(&ctx.claude_dir, hash).await.filter(|t| !t.is_empty()));
    }
    let typed: Vec<&str> = typed.iter().map(String::as_str).collect();
    judge(q, &[&name, folder(g.cwd.as_deref()), branch.as_deref().unwrap_or("")], &typed, summary.as_deref())
}

/// `claude_hit` for a Codex or OpenCode session, whose text is in `s.source_file`.
pub async fn other_hit(ctx: &Arc<Ctx>, q: &Query, s: &Resumable) -> Option<Hit> {
    let source = s.source_file.as_deref().filter(|p| p.is_absolute());
    let name = match &s.display_name {
        Some(name) => Some(SummaryCache::saved_name(ctx, name.clone(), source).await),
        None => None,
    };
    let (read, summary) = match source {
        Some(file) => (ctx.search.typed(file).await, SummaryCache::saved_summary(ctx, file).await),
        None => (Arc::default(), None),
    };
    let typed: Vec<&str> = read.iter().chain(&s.prompts).map(String::as_str).collect();
    let fields = [name.as_deref().unwrap_or(""), folder(s.dir.as_deref()), s.branch.as_deref().unwrap_or("")];
    judge(q, &fields, &typed, summary.as_deref())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::collect::cache::tests::filetime_set;
    use std::io::Write;
    use std::path::{Path, PathBuf};

    fn tempdir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("cdash-search-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn ask(t: &str) -> String {
        format!(
            r#"{{"type":"event_msg","payload":{{"type":"item_completed","item":{{"type":"UserMessage","content":[{{"type":"input_text","text":"{t}"}}]}}}}}}"#
        ) + "\n"
    }

    fn branch_row(b: &str) -> String {
        format!(r#"{{"type":"user","gitBranch":"{b}","message":{{"content":"hi"}}}}"#) + "\n"
    }

    fn append(f: &Path, text: &str) {
        std::fs::OpenOptions::new().append(true).open(f).unwrap().write_all(text.as_bytes()).unwrap();
    }

    /// Rewrite `f` and put its old mtime back, so only a length change can tell the cache.
    fn rewrite_keeping_mtime(f: &Path, text: &str) {
        let stamp = std::fs::metadata(f).unwrap().modified().unwrap();
        std::fs::write(f, text).unwrap();
        filetime_set(f, stamp);
    }

    #[tokio::test]
    async fn an_unchanged_file_is_not_read_again() {
        let dir = tempdir("unchanged");
        let (codex, claude) = (dir.join("codex.jsonl"), dir.join("claude.jsonl"));
        std::fs::write(&codex, ask("one")).unwrap();
        std::fs::write(&claude, branch_row("feat/a")).unwrap();
        let cache = SearchCache::default();
        assert_eq!(&*cache.typed(&codex).await, ["one"]);
        assert_eq!(cache.branch(&claude).await.as_deref(), Some("feat/a"));

        rewrite_keeping_mtime(&codex, &ask("two"));
        rewrite_keeping_mtime(&claude, &branch_row("feat/b"));
        assert_eq!(&*cache.typed(&codex).await, ["one"]);
        assert_eq!(cache.branch(&claude).await.as_deref(), Some("feat/a"));

        append(&codex, &ask("three"));
        append(&claude, &branch_row("feat/c"));
        assert_eq!(&*cache.typed(&codex).await, ["two", "three"]);
        assert_eq!(cache.branch(&claude).await.as_deref(), Some("feat/b"));
    }

    #[tokio::test]
    async fn a_paste_is_read_from_paste_cache_only_for_a_plain_hex_hash() {
        let dir = tempdir("paste");
        std::fs::create_dir_all(dir.join("paste-cache")).unwrap();
        std::fs::write(dir.join("paste-cache/0123456789abcdef.txt"), "the codec notes").unwrap();
        std::fs::write(dir.join("paste-cache/ABCDEF.txt"), "upper").unwrap();
        std::fs::write(dir.join("secret.txt"), "secret").unwrap();
        let cache = SearchCache::default();
        assert_eq!(cache.paste(&dir, "0123456789abcdef").await.as_deref(), Some("the codec notes"));
        let long = "a".repeat(65);
        for bad in ["../secret", "..%2Fsecret", "0123/4567", "ABCDEF", "", long.as_str()] {
            assert_eq!(cache.paste(&dir, bad).await, None, "{bad}");
        }
    }

    #[tokio::test]
    async fn the_branch_is_read_from_the_first_64_kib_only() {
        let dir = tempdir("head");
        let pad = format!("{}\n", "x".repeat(70 * 1024));
        let (early, late) = (dir.join("early.jsonl"), dir.join("late.jsonl"));
        std::fs::write(&early, branch_row("feat/early") + &pad).unwrap();
        std::fs::write(&late, pad + &branch_row("feat/late")).unwrap();
        let cache = SearchCache::default();
        assert_eq!(cache.branch(&early).await.as_deref(), Some("feat/early"));
        assert_eq!(cache.branch(&late).await, None);
    }

    #[tokio::test]
    async fn a_file_that_cannot_be_read_has_no_text() {
        let cache = SearchCache::default();
        let gone = Path::new("/no/such/cdash-search.jsonl");
        assert!(cache.typed(gone).await.is_empty());
        assert_eq!(cache.branch(gone).await, None);
    }
}
