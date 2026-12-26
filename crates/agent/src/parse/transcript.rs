use super::history::{parse_lines, usable_prompts};
use serde_json::Value;
use std::io::BufRead;

/// A past Claude session counts from this many replies on; with fewer it is an abandoned start.
pub const REPLIES_MIN: u32 = 3;

#[derive(Debug, Clone, PartialEq, Default)]
pub struct Transcript {
    pub branch: Option<String>,
    /// Recent Codex user messages; Claude previews come from history.jsonl.
    pub prompts: Vec<String>,
    pub assistant_count: u32,
    pub last_assistant_text: Option<String>,
    /// Full model id of the last assistant turn that named a real one, and that
    /// same turn's effort (`None` on models with no effort setting).
    pub model: Option<String>,
    pub effort: Option<String>,
    /// Epoch ms of the newest `timestamp` among the parsed records. A file's
    /// mtime is no proof of conversation activity (background tools re-stamp
    /// it); the records' own timestamps are.
    pub last_ts_ms: Option<f64>,
}

/// Transcript records stamp RFC 3339 strings; anything else is treated as absent.
pub(crate) fn timestamp_ms(v: &Value) -> Option<f64> {
    let t = time::OffsetDateTime::parse(v.as_str()?, &time::format_description::well_known::Rfc3339).ok()?;
    Some(t.unix_timestamp_nanos() as f64 / 1e6)
}

/// What `assistant_count` counts.
fn is_reply(e: &Value) -> bool {
    e.get("type").and_then(Value::as_str) == Some("assistant")
}

/// The records of a transcript, read one line at a time: it can be hundreds of MB. A line that is no JSON, or no text, is skipped.
fn records(mut transcript: impl BufRead) -> impl Iterator<Item = Value> {
    let mut line = Vec::new();
    std::iter::from_fn(move || loop {
        line.clear();
        if !transcript.read_until(b'\n', &mut line).is_ok_and(|n| n > 0) {
            return None;
        }
        if let Ok(e) = serde_json::from_slice(&line) {
            return Some(e);
        }
    })
}

/// Whether a transcript has `REPLIES_MIN` replies. Reads no further than the last of them.
pub fn enough_replies(transcript: impl BufRead) -> bool {
    let min = REPLIES_MIN as usize;
    records(transcript).filter(is_reply).take(min).count() == min
}

/// Parse a session transcript (newline-delimited JSON) into summary fields.
/// Mirrors `parseTranscript` in `lib/sessions.js:35-47`.
///
/// Fields are extracted leniently from each parsed line: a wrongly-typed
/// field is treated as absent for that field only, never as a reason to
/// drop the whole entry (only entries that are not valid JSON at all are
/// skipped, by `records`).
pub fn parse_transcript_lines(transcript: impl BufRead) -> Transcript {
    let mut t = Transcript::default();

    for e in records(transcript) {
        if let Some(ms) = e.get("timestamp").and_then(timestamp_ms) {
            t.last_ts_ms = Some(t.last_ts_ms.map_or(ms, |cur| cur.max(ms)));
        }

        if t.branch.is_none() {
            if let Some(b) = e.get("gitBranch").and_then(|v| v.as_str()) {
                if !b.is_empty() && b != "HEAD" {
                    t.branch = Some(b.to_string());
                }
            }
        }

        if e.get("type").and_then(Value::as_str) == Some("response_item")
            && e.pointer("/payload/type").and_then(Value::as_str) == Some("message")
            && e.pointer("/payload/role").and_then(Value::as_str) == Some("user")
        {
            if let Some(content) = e.pointer("/payload/content").and_then(Value::as_array) {
                let text = content.iter()
                    .filter(|part| part.get("type").and_then(Value::as_str) == Some("input_text"))
                    .filter_map(|part| part.get("text").and_then(Value::as_str))
                    .collect::<Vec<_>>().join("\n");
                t.prompts.push(text);
            }
        }

        if is_reply(&e) {
            t.assistant_count += 1;
            // `<synthetic>` marks a placeholder turn (an error, a local command), not a model.
            if let Some(m) = e.pointer("/message/model").and_then(|v| v.as_str()) {
                if m != "<synthetic>" {
                    t.model = Some(m.to_string());
                    t.effort = e.get("effort").and_then(|v| v.as_str()).map(str::to_string);
                }
            }
            let text = e
                .get("message")
                .and_then(|m| m.get("content"))
                .and_then(|c| c.as_array())
                .and_then(|items| {
                    items
                        .iter()
                        .find(|c| c.get("type").and_then(|v| v.as_str()) == Some("text"))
                })
                .and_then(|c| c.get("text"))
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty());
            // Node only assigns when a text part exists, so a tool-only
            // assistant turn leaves the previous value in place.
            if let Some(txt) = text {
                t.last_assistant_text = Some(txt.to_string());
            }
        }
    }

    t.prompts = usable_prompts(&t.prompts);
    t.prompts.drain(..t.prompts.len().saturating_sub(3));
    t
}

pub fn parse_transcript(jsonl: &str) -> Transcript {
    parse_transcript_lines(jsonl.as_bytes())
}

/// What a person typed in a session, in order: the rows `conversation()` in
/// `summary.mjs` hands to `typed()`, without its `notAPrompt` filter. Codex's
/// `response_item` rows are never read, because they carry AGENTS.md.
pub fn typed_messages(jsonl: &str) -> Vec<String> {
    let said = |content: &Value| match content {
        Value::String(s) => s.clone(),
        Value::Array(parts) => parts.iter()
            .filter(|p| matches!(p.get("type").and_then(Value::as_str), Some("text" | "input_text" | "output_text")))
            .filter_map(|p| p.get("text").and_then(Value::as_str))
            .collect::<Vec<_>>().join("\n"),
        _ => String::new(),
    };
    // Claude marks every user turn that is not the person's with an `origin` of its own.
    let human = |e: &Value| e.pointer("/origin/kind").is_none_or(|k| k.is_null() || k == "human");
    let flag = |e: &Value, k: &str| e.get(k).and_then(Value::as_bool) == Some(true);
    parse_lines::<Value>(jsonl).iter().filter_map(|e| {
        let content = match e.get("type").and_then(Value::as_str)? {
            "event_msg" if e.pointer("/payload/type").and_then(Value::as_str) == Some("item_completed")
                && e.pointer("/payload/item/type").and_then(Value::as_str) == Some("UserMessage") =>
                e.pointer("/payload/item/content")?,
            "user" if !flag(e, "isMeta") && !flag(e, "isCompactSummary") && human(e) => e.pointer("/message/content")?,
            _ => return None,
        };
        let text = said(content).trim().to_string();
        (!text.is_empty()).then_some(text)
    }).collect()
}

/// Parse an `.rc` file's JSON body, extracting the bridge session id.
/// Mirrors `parseRcFile` in `lib/sessions.js:49-51`.
///
/// JS is `JSON.parse(jsonText).bridgeSessionId ?? null`: `??` only
/// substitutes for `null`/`undefined`, so any other JSON scalar (a number,
/// a bool) survives as a real value. That value later gets template-
/// interpolated into a URL by `rcLinkFor` (`lib/collect.js:87-91`), and JS
/// template interpolation stringifies whatever it's given. So we mirror
/// that stringification here rather than requiring a JSON string — do not
/// "simplify" this back to `.as_str()`, that would silently drop non-string
/// ids and break the "Open in Claude" link for them.
pub fn parse_rc_file(json: &str) -> Option<String> {
    let v = serde_json::from_str::<Value>(json).ok()?.get("bridgeSessionId")?.clone();
    match v {
        Value::Null => None,
        Value::String(s) => Some(s),
        Value::Number(n) => Some(n.to_string()),
        Value::Bool(b) => Some(b.to_string()),
        Value::Array(_) | Value::Object(_) => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Read;

    #[test]
    fn typed_messages_reads_codex_and_opencode_user_text() {
        let lines = [
            r#"{"type":"event_msg","payload":{"type":"item_completed","item":{"type":"UserMessage","content":[{"type":"input_text","text":"codex ask"},{"type":"image","url":"x"}]}}}"#,
            r#"{"type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"AGENTS.md says"}]}}"#,
            r#"{"type":"user","message":{"content":"opencode ask"}}"#,
            r#"{"type":"user","isMeta":true,"message":{"content":"meta row"}}"#,
            r#"{"type":"user","origin":{"kind":"hook"},"message":{"content":"hook row"}}"#,
            r#"{"type":"user","isCompactSummary":true,"message":{"content":"compacted summary"}}"#,
            r#"{"type":"user","message":{"content":"   "}}"#,
            r#"{"type":"assistant","message":{"content":"reply"}}"#,
            r#"{"type":"user","message":{"content":[{"type":"text","text":"/review this"}]}}"#,
            "not json",
        ].join("\n");
        assert_eq!(typed_messages(&lines), ["codex ask", "opencode ask", "/review this"]);
    }

    #[test]
    fn codex_prompts_keep_last_three_usable_user_messages_without_event_duplicates() {
        let mut lines = vec!["not json".to_string()];
        for text in ["first task", "second task", "/model", "YES", "third task", "fourth task"] {
            lines.push(serde_json::json!({"type":"response_item", "payload":{
                "type":"message", "role":"user", "content":[{"type":"input_text", "text":text}]
            }}).to_string());
            lines.push(serde_json::json!({"type":"event_msg", "payload":{
                "type":"user_message", "message":text
            }}).to_string());
        }
        lines.extend([
            r#"{"type":"response_item","payload":{"type":"message","role":"assistant","content":[{"type":"output_text","text":"assistant reply"}]}}"#.into(),
            r#"{"type":"response_item","payload":{"type":"message","role":"developer","content":[{"type":"input_text","text":"instructions"}]}}"#.into(),
            r#"{"type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_image","image_url":"data:..."},{"type":"input_text","text":42}]}}"#.into(),
        ]);
        assert_eq!(parse_transcript(&lines.join("\n")).prompts,
            vec!["second task", "third task", "fourth task"]);
    }

    #[test]
    fn extracts_branch_count_and_last_text() {
        let jsonl = [
            r#"{"type":"user","gitBranch":"main","message":{}}"#,
            r#"{"type":"assistant","message":{"content":[{"type":"text","text":"first reply"}]}}"#,
            r#"{"type":"assistant","message":{"content":[{"type":"tool_use"},{"type":"text","text":"done, tests pass"}]}}"#,
        ]
        .join("\n");

        let t = parse_transcript(&jsonl);
        assert_eq!(t.branch.as_deref(), Some("main"));
        assert_eq!(t.assistant_count, 2);
        assert_eq!(t.last_assistant_text.as_deref(), Some("done, tests pass"));
    }

    #[test]
    fn model_is_the_last_assistant_turns_so_a_mid_session_switch_wins() {
        let jsonl = [
            r#"{"type":"assistant","message":{"model":"claude-sonnet-5-5","content":[]}}"#,
            r#"{"type":"assistant","message":{"model":"claude-opus-5-5","content":[]}}"#,
            r#"{"type":"assistant","message":{"content":[]}}"#,
        ]
        .join("\n");
        assert_eq!(parse_transcript(&jsonl).model.as_deref(), Some("claude-opus-5-5"));
        assert_eq!(parse_transcript(r#"{"type":"user"}"#).model, None);
    }

    #[test]
    fn effort_comes_from_the_same_turn_as_the_model_and_synthetic_turns_are_skipped() {
        let jsonl = [
            r#"{"type":"assistant","effort":"xhigh","message":{"model":"claude-opus-5-5","content":[]}}"#,
            // An error/placeholder turn names no real model and must not mask the session's own.
            r#"{"type":"assistant","message":{"model":"<synthetic>","content":[]}}"#,
        ]
        .join("\n");
        let m = parse_transcript(&jsonl);
        assert_eq!((m.model.as_deref(), m.effort.as_deref()), (Some("claude-opus-5-5"), Some("xhigh")));

        // A later turn on a model with no effort setting must not inherit an earlier model's.
        let jsonl = [
            r#"{"type":"assistant","effort":"xhigh","message":{"model":"claude-opus-5-5","content":[]}}"#,
            r#"{"type":"assistant","message":{"model":"claude-haiku-4-5-20251001","content":[]}}"#,
        ]
        .join("\n");
        let m = parse_transcript(&jsonl);
        assert_eq!((m.model.as_deref(), m.effort.as_deref()), (Some("claude-haiku-4-5-20251001"), None));
    }

    #[test]
    fn last_ts_is_the_newest_record_timestamp_in_epoch_ms() {
        // The newest wins even when an older record comes later.
        let jsonl = [
            r#"{"type":"user","timestamp":"2026-11-25T09:00:00.000Z"}"#,
            r#"{"type":"assistant","timestamp":"2026-11-25T08:00:00.000Z"}"#,
            r#"{"type":"system","timestamp":"not a time"}"#,
        ]
        .join("\n");
        assert_eq!(parse_transcript(&jsonl).last_ts_ms, Some(1_795_597_200_000.0));

        // Absent, wrong-typed, or a truncated tail line simply yield None.
        assert_eq!(parse_transcript(r#"{"type":"assistant"}"#).last_ts_ms, None);
        assert_eq!(parse_transcript(r#"{"timestamp":300}"#).last_ts_ms, None);
        assert_eq!(parse_transcript(r#"{"timestamp":1,"cut"#).last_ts_ms, None);
    }

    #[test]
    fn drops_head_branch_and_nulls_when_absent() {
        let t = parse_transcript(r#"{"type":"user","gitBranch":"HEAD"}"#);
        assert_eq!(t.branch, None);
        assert_eq!(t.last_assistant_text, None);
    }

    #[test]
    fn assistant_without_text_content_does_not_clear_last_text() {
        let jsonl = [
            r#"{"type":"assistant","message":{"content":[{"type":"text","text":"kept"}]}}"#,
            r#"{"type":"assistant","message":{"content":[{"type":"tool_use"}]}}"#,
        ]
        .join("\n");
        let t = parse_transcript(&jsonl);
        assert_eq!(t.assistant_count, 2);
        assert_eq!(t.last_assistant_text.as_deref(), Some("kept"));
    }

    #[test]
    fn enough_replies_follows_assistant_count_and_reads_no_further_than_the_third() {
        struct Never;
        impl std::io::Read for Never {
            fn read(&mut self, _: &mut [u8]) -> std::io::Result<usize> { panic!("read on after the third reply") }
        }
        let reply = r#"{"type":"assistant","message":{}}"#;
        for (lines, enough) in [
            (vec![reply, "not json", "", r#"{"type":"user"}"#, reply, r#"{"type":["assistant"]}"#, reply], true),
            (vec![reply, r#"{"type":"user"}"#, reply, "{\"type\":\"assistant\""], false),
            (vec![], false),
        ] {
            let text = lines.join("\n"); // the last line without its end
            assert_eq!((enough_replies(text.as_bytes()), parse_transcript(&text).assistant_count >= REPLIES_MIN), (enough, enough), "{text}");
        }
        let three = format!("{reply}\n").repeat(3);
        assert!(enough_replies(three.as_bytes().chain(std::io::BufReader::new(Never))));
        assert!(enough_replies([&b"\xff\n"[..], three.as_bytes()].concat().as_slice()), "a line that is not UTF-8 is skipped");
    }

    #[test]
    fn a_line_that_is_no_text_is_skipped_and_the_rest_counts() {
        let reply = r#"{"type":"assistant","message":{}}"#;
        let bytes = [reply.as_bytes(), b"\n\xff\xfe\n", reply.as_bytes(), b"\n", reply.as_bytes(), b"\n"].concat();
        assert_eq!(parse_transcript_lines(bytes.as_slice()).assistant_count, 3);
    }

    #[test]
    fn rc_file_reads_bridge_session_id_or_none() {
        assert_eq!(
            parse_rc_file(r#"{"bridgeSessionId":"session_abc123"}"#).as_deref(),
            Some("session_abc123")
        );
        assert_eq!(parse_rc_file("garbage"), None);
        assert_eq!(parse_rc_file(r#"{"other":1}"#), None);
    }

    #[test]
    fn rc_file_bridge_session_id_type_variants() {
        assert_eq!(
            parse_rc_file(r#"{"bridgeSessionId":"abc"}"#).as_deref(),
            Some("abc")
        );
        assert_eq!(parse_rc_file(r#"{"bridgeSessionId":null}"#), None);
        assert_eq!(parse_rc_file(r#"{"other":1}"#), None);
        assert_eq!(
            parse_rc_file(r#"{"bridgeSessionId":123}"#).as_deref(),
            Some("123")
        );
        assert_eq!(parse_rc_file("not json"), None);
    }

    #[test]
    fn empty_string_branch_is_skipped_in_favor_of_later_entries() {
        let jsonl = [
            r#"{"type":"user","gitBranch":""}"#,
            r#"{"type":"user","gitBranch":"feature/x"}"#,
        ]
        .join("\n");

        let t = parse_transcript(&jsonl);
        assert_eq!(t.branch.as_deref(), Some("feature/x"));
    }

    #[test]
    fn assistant_entry_with_non_object_message_or_non_array_content_still_counts() {
        let jsonl = [
            r#"{"type":"assistant","message":"not an object"}"#,
            r#"{"type":"assistant","message":{"content":"not an array"}}"#,
        ]
        .join("\n");

        let t = parse_transcript(&jsonl);
        assert_eq!(t.assistant_count, 2);
        assert_eq!(t.last_assistant_text, None);
    }

    #[test]
    fn assistant_text_item_with_non_string_value_is_not_captured_and_does_not_clear() {
        let jsonl = [
            r#"{"type":"assistant","message":{"content":[{"type":"text","text":"kept"}]}}"#,
            r#"{"type":"assistant","message":{"content":[{"type":"text","text":42}]}}"#,
        ]
        .join("\n");

        let t = parse_transcript(&jsonl);
        assert_eq!(t.assistant_count, 2);
        assert_eq!(t.last_assistant_text.as_deref(), Some("kept"));
    }
}
