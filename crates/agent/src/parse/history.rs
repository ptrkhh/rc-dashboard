use serde::Deserialize;
use serde_json::Value;
use std::collections::HashMap;

const STOPWORDS: &[&str] = &[
    "continue", "resume", "exit", "usage", "ok", "yes", "no", "quit", "y", "n",
];

pub fn usable_prompts(displays: &[String]) -> Vec<String> {
    displays
        .iter()
        .filter(|d| {
            let t = d.trim();
            !t.is_empty()
                && !t.starts_with('/')
                && !STOPWORDS.contains(&t.to_lowercase().as_str())
        })
        .cloned()
        .collect()
}

#[derive(Debug, Clone, PartialEq)]
pub struct HistoryGroup {
    pub sid: String,
    pub cwd: Option<String>,
    /// Every folder it was used in, the last one last.
    pub folders: Vec<String>,
    pub ts: f64,
    pub prompts: Vec<String>,
    /// Every non-blank message typed, oldest first, each followed by the text of its inline pastes.
    pub typed: Vec<String>,
    /// `contentHash` of each text paste whose text history.jsonl does not hold.
    pub paste_hashes: Vec<String>,
}

/// Parse newline-delimited JSON, silently skipping malformed lines.
/// Mirrors `parseLines` in `lib/sessions.js:10-17`.
pub(crate) fn parse_lines<T: for<'de> Deserialize<'de>>(text: &str) -> Vec<T> {
    text.lines()
        .filter(|l| !l.trim().is_empty())
        .filter_map(|l| serde_json::from_str::<T>(l).ok())
        .collect()
}

/// The length of the `[Pasted text #N …]` or `[Image #N]` placeholder that `s` starts with.
fn placeholder_len(s: &str) -> Option<usize> {
    let body = s.strip_prefix("[Pasted text #").or_else(|| s.strip_prefix("[Image #"))?;
    let tail = body.trim_start_matches(|c: char| c.is_ascii_digit());
    if tail.len() == body.len() {
        return None;
    }
    let end = tail.find([']', '\n'])?;
    tail[end..].starts_with(']').then(|| s.len() - tail.len() + end + 1)
}

/// `display` without its paste placeholders: they stand for text that is searched on its own.
fn without_placeholders(display: &str) -> String {
    let (mut out, mut rest) = (String::new(), display);
    while let Some(at) = rest.find('[') {
        out.push_str(&rest[..at]);
        rest = &rest[at..];
        if let Some(n) = placeholder_len(rest) {
            rest = &rest[n..];
            // A space on both sides of the gap would leave two.
            if out.ends_with(' ') && rest.starts_with(' ') {
                rest = &rest[1..];
            }
        } else {
            out.push('[');
            rest = &rest[1..];
        }
    }
    out.push_str(rest);
    out.trim().to_string()
}

pub fn group_history(jsonl: &str) -> Vec<HistoryGroup> {
    struct Acc {
        sid: String,
        cwd: Option<String>,
        folders: Vec<String>,
        ts: f64,
        displays: Vec<String>,
        typed: Vec<String>,
        paste_hashes: Vec<String>,
    }

    let mut by_sid: HashMap<String, Acc> = HashMap::new();
    let mut order: Vec<String> = Vec::new();

    for e in parse_lines::<Value>(jsonl) {
        // Mirrors Node's `if (!e.sessionId) continue` — missing, null, and
        // empty-string session ids are all treated as falsy and skipped.
        let sid = match e.get("sessionId").and_then(|v| v.as_str()) {
            Some(s) if !s.is_empty() => s.to_string(),
            _ => continue,
        };
        // Wrong-typed fields are treated as absent for that field only —
        // never a reason to drop the whole line (unlike a strict struct
        // deserialize, which would fail the entry entirely).
        let project = e.get("project").and_then(|v| v.as_str()).map(|s| s.to_string());
        // Extract timestamp leniently: accept JSON numbers (both int and float),
        // or strings that parse as f64. Anything else contributes 0.0.
        let timestamp = e.get("timestamp")
            .and_then(|v| v.as_f64())
            .or_else(|| e.get("timestamp").and_then(|v| v.as_str()).and_then(|s| s.parse::<f64>().ok()))
            .unwrap_or(0.0);
        let display = e.get("display").and_then(|v| v.as_str()).map(|s| s.to_string());

        let acc = by_sid.entry(sid.clone()).or_insert_with(|| {
            order.push(sid.clone());
            Acc { sid: sid.clone(), cwd: None, folders: Vec::new(), ts: 0.0, displays: Vec::new(), typed: Vec::new(), paste_hashes: Vec::new() }
        });
        // Node: `g.cwd = e.project ?? g.cwd` — only replaces when present.
        // Note "" is a valid project/cwd value, distinct from absent.
        if let Some(folder) = project {
            if acc.folders.last() != Some(&folder) {
                acc.folders.retain(|f| *f != folder);
                acc.folders.push(folder.clone());
            }
            acc.cwd = Some(folder);
        }
        acc.ts = f64::max(acc.ts, timestamp);
        if let Some(d) = display {
            if !d.trim().is_empty() {
                let text = without_placeholders(&d);
                if !text.is_empty() {
                    acc.typed.push(text);
                }
                let pastes = e.get("pastedContents").and_then(|v| v.as_object()).into_iter().flat_map(|m| m.values());
                for p in pastes.filter(|p| p.get("type").and_then(|t| t.as_str()) == Some("text")) {
                    match (p.get("content").and_then(|c| c.as_str()), p.get("contentHash").and_then(|h| h.as_str())) {
                        (Some(text), _) => acc.typed.push(text.to_string()),
                        (None, Some(hash)) => acc.paste_hashes.push(hash.to_string()),
                        (None, None) => {}
                    }
                }
            }
            acc.displays.push(d);
        }
    }

    let mut groups: Vec<HistoryGroup> = order
        .into_iter()
        .filter_map(|sid| by_sid.remove(&sid))
        .map(|a| {
            let usable = usable_prompts(&a.displays);
            let start = usable.len().saturating_sub(3);
            HistoryGroup { sid: a.sid, cwd: a.cwd, folders: a.folders, ts: a.ts, prompts: usable[start..].to_vec(), typed: a.typed, paste_hashes: a.paste_hashes }
        })
        .collect();

    groups.sort_by(|a, b| b.ts.partial_cmp(&a.ts).unwrap_or(std::cmp::Ordering::Equal));
    groups
}

#[cfg(test)]
mod tests {
    use super::*;

    fn s(v: &[&str]) -> Vec<String> {
        v.iter().map(|x| x.to_string()).collect()
    }

    #[test]
    fn usable_prompts_filters_junk() {
        let input = s(&["/model", "", "ok", "YES", "fix the auth bug", "continue", "add tests"]);
        assert_eq!(usable_prompts(&input), s(&["fix the auth bug", "add tests"]));
    }

    #[test]
    fn group_history_groups_sorts_and_keeps_last_three() {
        let jsonl = [
            r#"{"sessionId":"a","project":"/x","timestamp":100,"display":"first prompt"}"#,
            r#"{"sessionId":"b","project":"/y","timestamp":300,"display":"other session"}"#,
            r#"{"sessionId":"a","project":"/x","timestamp":200,"display":"p2"}"#,
            r#"{"sessionId":"a","project":"/x","timestamp":250,"display":"p3"}"#,
            r#"{"sessionId":"a","project":"/x","timestamp":260,"display":"p4"}"#,
            "not json — must be skipped",
        ]
        .join("\n");

        let g = group_history(&jsonl);
        assert_eq!(g[0].sid, "b");
        assert_eq!(g[1].sid, "a");
        assert_eq!(g[1].ts, 260.0);
        assert_eq!(g[1].cwd.as_deref(), Some("/x"));
        assert_eq!(g[1].prompts, s(&["p2", "p3", "p4"]));
    }

    #[test]
    fn group_history_keeps_every_folder_of_a_session_the_last_one_last() {
        let line = |dir: &str| format!("{{\"sessionId\":\"a\",\"project\":\"{dir}\",\"timestamp\":1}}\n");
        let g = &group_history(&["/a", "/b", "/b", "/c", "/a"].map(line).concat())[0];
        assert_eq!((g.folders.clone(), g.cwd.as_deref()), (s(&["/b", "/c", "/a"]), Some("/a")));
    }

    #[test]
    fn group_history_keeps_every_session() {
        // Resume looks a sid up here, so a cap would strand every session past
        // it: listed by "Show more", then refused as unknown.
        let jsonl: String = (0..70)
            .map(|i| format!("{{\"sessionId\":\"s{i}\",\"project\":\"/x\",\"timestamp\":{i},\"display\":\"p\"}}\n"))
            .collect();
        assert_eq!(group_history(&jsonl).len(), 70);
    }

    #[test]
    fn group_history_skips_entries_without_a_session_id() {
        let jsonl = r#"{"project":"/x","timestamp":100,"display":"orphan"}"#;
        assert!(group_history(jsonl).is_empty());
    }

    #[test]
    fn group_history_tolerates_wrongly_typed_display() {
        // display:5 is not a string; the entry must still be grouped, and
        // cwd/ts still applied — only the display itself is dropped.
        let jsonl = r#"{"sessionId":"a","project":"/x","timestamp":9,"display":5}"#;
        let g = group_history(jsonl);
        assert_eq!(g.len(), 1);
        assert_eq!(g[0].sid, "a");
        assert_eq!(g[0].cwd.as_deref(), Some("/x"));
        assert_eq!(g[0].ts, 9.0);
        assert!(g[0].prompts.is_empty());
    }

    #[test]
    fn group_history_skips_empty_string_session_id() {
        let jsonl = r#"{"sessionId":"","project":"/x","timestamp":9.0,"display":"hi"}"#;
        assert!(group_history(jsonl).is_empty());
    }

    #[test]
    fn group_history_keeps_empty_string_project_as_cwd() {
        // "" is a legitimate cwd value, distinct from an absent project.
        let jsonl = r#"{"sessionId":"a","project":"","timestamp":9.0,"display":"hi"}"#;
        let g = group_history(jsonl);
        assert_eq!(g.len(), 1);
        assert_eq!(g[0].cwd.as_deref(), Some(""));
    }

    #[test]
    fn group_history_stable_sorts_equal_timestamps() {
        let jsonl = [
            r#"{"sessionId":"first","project":"/x","timestamp":5.0,"display":"a"}"#,
            r#"{"sessionId":"second","project":"/y","timestamp":5.0,"display":"b"}"#,
        ]
        .join("\n");

        let g = group_history(&jsonl);
        assert_eq!(g[0].sid, "first");
        assert_eq!(g[1].sid, "second");
    }

    #[test]
    fn group_history_accepts_float_timestamp() {
        // JSON floats like 100.5 must be honored as 100.5, not truncated to 0.
        let jsonl = r#"{"sessionId":"a","project":"/x","timestamp":100.5,"display":"test"}"#;
        let g = group_history(jsonl);
        assert_eq!(g.len(), 1);
        assert_eq!(g[0].ts, 100.5);
    }

    #[test]
    fn group_history_accepts_numeric_string_timestamp() {
        // Numeric strings like "12345" must be parsed and honored as 12345.0.
        let jsonl = r#"{"sessionId":"a","project":"/x","timestamp":"12345","display":"test"}"#;
        let g = group_history(jsonl);
        assert_eq!(g.len(), 1);
        assert_eq!(g[0].ts, 12345.0);
    }

    fn entry(ts: u64, display: &str, pastes: serde_json::Value) -> String {
        serde_json::json!({
            "sessionId": "s", "project": "/p", "timestamp": ts, "display": display, "pastedContents": pastes,
        }).to_string()
    }

    #[test]
    fn typed_keeps_every_message_and_its_pastes() {
        let hist = [
            entry(1, "first", serde_json::json!({})),
            entry(2, "/review [Pasted text #1 +3 lines] and below it", serde_json::json!({
                "1": {"id": 1, "type": "text", "content": "inline paste"},
                "2": {"id": 2, "type": "text", "contentHash": "0123456789abcdef"},
                "3": {"id": 3, "type": "image", "content": "iVBORw0KGgo"},
            })),
            entry(3, "   ", serde_json::json!({})),
            entry(4, "yes", serde_json::json!({})),
        ].join("\n");
        let g = &group_history(&hist)[0];
        assert_eq!(g.typed, ["first", "/review and below it", "inline paste", "yes"]);
        assert_eq!(g.paste_hashes, ["0123456789abcdef"]);
    }

    #[test]
    fn an_image_placeholder_is_not_typed_text() {
        let hist = entry(1, "[Image #1] what is this", serde_json::json!({}));
        let g = &group_history(&hist)[0];
        assert_eq!(g.typed, ["what is this"]);
        assert_eq!(g.prompts, ["[Image #1] what is this"], "the cards keep the placeholder");
    }

    #[test]
    fn a_display_of_only_a_placeholder_adds_nothing_but_its_paste_hash() {
        let hist = entry(1, "[Pasted text #2 +40 lines]", serde_json::json!({
            "2": {"id": 2, "type": "text", "contentHash": "fedcba9876543210"},
        }));
        let g = &group_history(&hist)[0];
        assert!(g.typed.is_empty());
        assert_eq!(g.paste_hashes, ["fedcba9876543210"]);
    }

    #[test]
    fn only_a_whole_placeholder_is_removed() {
        for kept in ["[Image #] x", "[Image #1 x", "[Image #1\nx]", "[Pasted text #a]", "a [b] c"] {
            assert_eq!(without_placeholders(kept), kept);
        }
        assert_eq!(without_placeholders("a [Image #1]\n[Pasted text #22 +9 lines]b"), "a \nb");
    }
}
