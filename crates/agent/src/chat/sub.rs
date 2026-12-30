//! A session's subagents: what Claude keeps on file about each, and the words that ask the main session to pass a message on.

use serde_json::Value;
use std::path::Path;

/// What Claude writes about a subagent beside its record.
#[derive(Debug, PartialEq)]
pub struct Meta {
    pub id: String,
    pub description: String,
    /// The `Agent` call that started it.
    pub call: Option<String>,
    /// The subagent that started it; none for the main session.
    pub parent: Option<String>,
    pub fork: bool,
}

/// Every `agent-<id>.meta.json` in `dir`, a session's `subagents` folder.
pub async fn metas(dir: &Path) -> Vec<Meta> {
    let mut out = Vec::new();
    let Ok(mut files) = tokio::fs::read_dir(dir).await else { return out };
    while let Ok(Some(f)) = files.next_entry().await {
        let name = f.file_name();
        let Some(id) = name.to_str().and_then(|n| n.strip_prefix("agent-")?.strip_suffix(".meta.json")) else { continue };
        // One that Claude is still writing does not parse yet.
        let Some(v) = tokio::fs::read(f.path()).await.ok().and_then(|b| serde_json::from_slice::<Value>(&b).ok()) else { continue };
        let text = |key: &str| v[key].as_str().map(String::from);
        out.push(Meta {
            id: id.to_string(),
            description: text("description").unwrap_or_default(),
            call: text("toolUseId"),
            parent: text("parentAgentId"),
            fork: v["isFork"] == true,
        });
    }
    out
}

// Tested with each tool: with fewer words Codex's subagent got the message and did nothing.
const FOR: &str = "The user has a message for your subagent `";
const CLAUDE: &str = "`. Pass it on with SendMessage, word for word, and do nothing else:";
const CODEX: &str = "`). Pass it on word for word so that it acts on it now: use followup_task if it has finished, send_message if it is still running. Do nothing else for it:";

/// Asks the main session to pass `text` on; `nick` is a Codex subagent's name.
pub fn pass_on(id: &str, nick: Option<&str>, text: &str) -> String {
    match nick {
        None => format!("{FOR}{id}{CLAUDE}\n\n{text}"),
        Some(nick) => format!("{FOR}{id}` (`{nick}{CODEX}\n\n{text}"),
    }
}

/// The subagent's id and the message in a prompt that `pass_on` made.
pub fn passed_on(prompt: &str) -> Option<(String, String)> {
    let (to, text) = prompt.strip_prefix(FOR)?.split_once("\n\n")?;
    let id = to.strip_suffix(CLAUDE).or_else(|| Some(to.strip_suffix(CODEX)?.split_once("` (`")?.0))?;
    Some((id.to_string(), text.to_string()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::chat::tmux_io::tests::tempfile_path;

    #[test]
    fn a_message_to_pass_on_reads_as_agreed_and_is_found_again() {
        let claude = "The user has a message for your subagent `a1`. Pass it on with SendMessage, word for word, and do nothing else:\n\none\n\ntwo";
        let codex = "The user has a message for your subagent `a1` (`Scout`). Pass it on word for word so that it acts on it now: use followup_task if it has finished, send_message if it is still running. Do nothing else for it:\n\none\n\ntwo";
        assert_eq!(pass_on("a1", None, "one\n\ntwo"), claude);
        assert_eq!(pass_on("a1", Some("Scout"), "one\n\ntwo"), codex);
        for prompt in [claude, codex] {
            assert_eq!(passed_on(prompt), Some(("a1".into(), "one\n\ntwo".into())));
        }
        assert_eq!(passed_on("The user has a message for you"), None);
        assert_eq!(passed_on("The user has a message for your subagent `a1`. Tell it this:\n\none"), None, "somebody's own words");
    }

    #[tokio::test]
    async fn the_metadata_of_a_sessions_subagents_is_read() {
        let dir = tempfile_path("metas");
        assert_eq!(metas(&dir).await, [], "no subagent yet, no folder");
        std::fs::create_dir_all(&dir).unwrap();
        for (file, text) in [
            ("agent-a1.meta.json", r#"{"agentType":"general-purpose","description":"Alpha loop","toolUseId":"toolu_a","spawnDepth":1,"finished":true}"#),
            ("agent-a2.meta.json", r#"{"agentType":"fork","description":"Nested","toolUseId":"toolu_n","spawnDepth":2,"parentAgentId":"a1","isFork":true}"#),
            ("agent-a3.meta.json", r#"{"descr"#), // still being written
            ("agent-a1.jsonl", "{}"),
        ] {
            std::fs::write(dir.join(file), text).unwrap();
        }
        let mut got = metas(&dir).await;
        got.sort_by(|a, b| a.id.cmp(&b.id));
        assert_eq!(got, [
            Meta { id: "a1".into(), description: "Alpha loop".into(), call: Some("toolu_a".into()), parent: None, fork: false },
            Meta { id: "a2".into(), description: "Nested".into(), call: Some("toolu_n".into()), parent: Some("a1".into()), fork: true },
        ]);
    }
}
