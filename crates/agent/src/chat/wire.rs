//! Client frames and the text sanitizer.

use serde::Deserialize;
use serde_json::Value;

/// What a browser may send on `/api/chat`. Anything else fails to parse and is
/// ignored by the socket loop.
#[derive(Debug, Deserialize)]
#[serde(tag = "t", rename_all = "lowercase")]
pub enum ClientFrame {
    Send { cid: String, text: String, #[serde(default)] files: Vec<String> },
    /// Announces a binary upload; `ws.rs` handles it, the hub ignores it.
    Upload { #[serde(rename = "ref")] reference: String, name: String, size: u64 },
    Stop,
    Held { op: HeldOp, id: String },
    Page { before: u64, limit: Option<usize> },
    /// Which events before `before` say `text`.
    Find { id: String, text: String, before: u64 },
    /// This socket's device is (or is no longer) looking at the session.
    Focus { on: bool },
    Answer { id: String, choice: Option<String>, text: Option<String>, answers: Option<Value> },
    Set { what: String, value: Value },
    Menu,
    /// Rewind to the prompt `uuid`; `files` also restores the code.
    Rewind { uuid: String, #[serde(default)] files: bool },
    #[serde(rename = "rewind_undo")]
    RewindUndo,
    /// A side question; `ws.rs` routes it and its cancel, the hub ignores both.
    Aside { id: String, text: String },
    #[serde(rename = "aside_cancel")]
    AsideCancel { id: String },
    /// The user has seen what became of a message to a subagent.
    Forget { cid: String },
}

#[derive(Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum HeldOp {
    Now,
    Remove,
}

/// Text that is about to be typed into a terminal. Line endings become `\n`,
/// every other control character (C0, DEL, C1) is dropped so an escape sequence
/// cannot end bracketed paste early, and the result is trimmed.
pub fn sanitize(text: &str) -> Result<String, &'static str> {
    let unified = text.replace("\r\n", "\n").replace('\r', "\n");
    let kept: String = unified
        .chars()
        .filter(|&c| c == '\n' || c == '\t' || !c.is_control())
        .collect();
    let out = kept.trim();
    if out.is_empty() {
        return Err("empty message");
    }
    if out.len() > super::MAX_TEXT {
        return Err("message too long");
    }
    Ok(out.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sanitize_keeps_text_and_removes_everything_a_terminal_would_act_on() {
        assert_eq!(sanitize("a\tb\nc").unwrap(), "a\tb\nc");
        assert_eq!(sanitize("line1\r\nline2\rline3").unwrap(), "line1\nline2\nline3");
        // ESC [ 201 ~ ends bracketed paste; what follows would be typed as keys.
        assert_eq!(sanitize("x\x1b[201~rm -rf /\x07\x00\x7f\u{9b}y").unwrap(), "x[201~rm -rf /y");
        assert_eq!(sanitize("  /model opus  ").unwrap(), "/model opus");
    }
    #[test]
    fn sanitize_refuses_empty_and_oversized_text() {
        assert_eq!(sanitize(" \n\t "), Err("empty message"));
        assert_eq!(sanitize("\x1b\x1b"), Err("empty message"));
        assert_eq!(sanitize(&"a".repeat(crate::chat::MAX_TEXT + 1)), Err("message too long"));
        assert!(sanitize(&"a".repeat(crate::chat::MAX_TEXT)).is_ok());
    }
    #[test]
    fn client_frames_parse_and_unknown_ones_do_not() {
        let f = |s| serde_json::from_str::<ClientFrame>(s);
        assert!(matches!(f(r#"{"t":"send","cid":"c1","text":"hi"}"#), Ok(ClientFrame::Send { files, .. }) if files.is_empty()));
        assert!(matches!(f(r#"{"t":"send","cid":"c1","text":"","files":["0123456789abcdef"]}"#), Ok(ClientFrame::Send { files, .. }) if files == ["0123456789abcdef"]));
        assert!(matches!(f(r#"{"t":"upload","ref":"r1","name":"a.png","size":5}"#), Ok(ClientFrame::Upload { size: 5, .. })));
        assert!(f(r#"{"t":"upload","ref":"r1","name":"a.png","size":-1}"#).is_err());
        assert!(matches!(f(r#"{"t":"stop"}"#), Ok(ClientFrame::Stop)));
        assert!(matches!(f(r#"{"t":"held","op":"now","id":"h1"}"#), Ok(ClientFrame::Held { op: HeldOp::Now, .. })));
        assert!(matches!(f(r#"{"t":"page","before":40}"#), Ok(ClientFrame::Page { before: 40, limit: None })));
        assert!(matches!(f(r#"{"t":"find","id":"7","text":"relay timeout","before":71}"#), Ok(ClientFrame::Find { before: 71, .. })));
        assert!(matches!(f(r#"{"t":"focus","on":true}"#), Ok(ClientFrame::Focus { on: true })));
        assert!(matches!(f(r#"{"t":"answer","id":"a1","choice":"yes"}"#), Ok(ClientFrame::Answer { answers: None, .. })));
        assert!(matches!(f(r#"{"t":"answer","id":"a1","answers":{"q0":{"choices":["Red"]}}}"#), Ok(ClientFrame::Answer { answers: Some(_), .. })));
        assert!(matches!(f(r#"{"t":"set","what":"plan","value":true}"#), Ok(ClientFrame::Set { .. })));
        assert!(matches!(f(r#"{"t":"menu"}"#), Ok(ClientFrame::Menu)));
        assert!(f(r#"{"t":"set","what":"plan"}"#).is_err(), "value is required");
        assert!(f(r#"{"t":"keys","data":"x"}"#).is_err());
    }
    #[test]
    fn part_five_frames_parse() {
        let f = |s| serde_json::from_str::<ClientFrame>(s);
        assert!(matches!(f(r#"{"t":"rewind","uuid":"u"}"#), Ok(ClientFrame::Rewind { uuid, files: false }) if uuid == "u"));
        assert!(matches!(f(r#"{"t":"rewind","uuid":"u","files":true}"#), Ok(ClientFrame::Rewind { files: true, .. })));
        assert!(matches!(f(r#"{"t":"rewind_undo"}"#), Ok(ClientFrame::RewindUndo)));
        assert!(matches!(f(r#"{"t":"aside","id":"a1","text":"why?"}"#), Ok(ClientFrame::Aside { id, text }) if id == "a1" && text == "why?"));
        assert!(matches!(f(r#"{"t":"aside_cancel","id":"a1"}"#), Ok(ClientFrame::AsideCancel { id }) if id == "a1"));
        assert!(f(r#"{"t":"rewindundo"}"#).is_err());
        assert!(matches!(f(r#"{"t":"forget","cid":"c1"}"#), Ok(ClientFrame::Forget { cid }) if cid == "c1"));
    }
}
