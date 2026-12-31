//! A conversation's events folded into its last turn: start, end, error, question.

use super::hub::prompt_text;
use super::tap::{is_agent, Tap};
use crate::parse::question::question;
use crate::parse::transcript::timestamp_ms;
use serde::Serialize;
use serde_json::Value;

const FAILED: &str = "The last turn failed.";

/// What a session needs from its user.
#[derive(Clone, Copy, Debug, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Need {
    Question,
    Plan,
    /// An answer only the terminal can take.
    Terminal,
    Error,
    /// The reply ended on a question.
    Reply,
}

/// The session cannot go on without its user. `since` is epoch ms.
#[derive(Clone, Debug, PartialEq)]
pub struct Blocked {
    pub need: Need,
    pub text: String,
    pub since: f64,
}

/// The last turn of a conversation. Times are epoch ms.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Turn {
    pub started: Option<f64>,
    /// The newest end seen: while a turn runs, the one before it.
    pub ended: Option<f64>,
    /// That end was read as it happened, not from the history.
    pub live: bool,
    pub error: Option<String>,
    pub question: Option<String>,
    /// The user's newest message, also one sent mid-turn.
    pub prompted: Option<f64>,
}

#[derive(Default)]
pub struct TurnReader {
    pub turn: Turn,
    open: bool,
    /// The last text the tool wrote since the turn opened.
    text: Option<String>,
    last: Option<f64>,
}

impl TurnReader {
    /// `now` stands in for an event without a time of its own; pass `None` for replayed history.
    pub fn feed(&mut self, ev: &Value, now: Option<f64>) {
        if is_agent(ev) {
            return;
        }
        let time = timestamp_ms(&ev["ts"]).or(now);
        self.last = time.or(self.last);
        let prompt = prompt_text(ev);
        // These never get a reply or an end; an open turn would lend their time to one Claude starts itself.
        if prompt.as_deref().and_then(|t| t.split_whitespace().next()).is_some_and(|word| ["/model", "/effort"].contains(&word)) {
            return;
        }
        if prompt.is_some() && ev["peer"] != true {
            self.turn.prompted = time.or(self.turn.prompted);
        }
        let assistant = ev["type"] == "assistant";
        if prompt.is_some() && ev["src"] != "steer" {
            // Also when a turn is open: replayed Codex and OpenCode turns never get an end.
            // shortcut: OpenCode does not mark a message sent mid-turn, so it restarts the clock; mark it in opencode-remote.mjs if that shows.
            self.begin(time);
        } else if (prompt.is_some() || assistant) && !self.open {
            // Without an end before it, the turn's prompt may be in the part of the record that was cut off.
            self.begin(time.filter(|_| self.turn.ended.is_some()));
        }
        if assistant {
            (self.turn.error, self.turn.question) = (None, None);
            let text = ev["message"]["content"].as_array().into_iter().flatten().filter(|b| b["type"] == "text").filter_map(|b| b["text"].as_str()).next_back().map(String::from);
            if ev["failed"] == true {
                // Claude mostly writes no end after an API error.
                self.open = false;
                (self.turn.ended, self.turn.live) = (self.last, now.is_some());
                self.turn.error = text.or_else(|| Some(FAILED.into()));
            } else if text.is_some() {
                self.text = text;
            }
        } else if ev["type"] == "result" && self.open {
            self.open = false;
            (self.turn.ended, self.turn.live) = (self.last, now.is_some());
            (self.turn.error, self.turn.question) = (None, None);
            let text = self.text.take();
            match ev["subtype"].as_str() {
                Some("success") => self.turn.question = text.as_deref().and_then(question),
                // Only Claude's last message is its error; an older bridge's end, the other one without `error`, has no `ts`.
                Some("error_during_execution") => self.turn.error = ev["error"].as_str().map(String::from).or(text.filter(|_| ev["ts"].is_string())).or_else(|| Some(FAILED.into())),
                _ => {}
            }
        }
    }

    fn begin(&mut self, started: Option<f64>) {
        self.open = true;
        self.text = None;
        self.turn.started = started;
    }

    /// The newest event's time.
    pub fn last(&self) -> Option<f64> {
        self.last
    }

    /// A turn began and its end was not read yet.
    pub fn open(&self) -> bool {
        self.open
    }
}

/// The last turn in the tail of a Claude transcript.
// shortcut: a rewind keeps the removed turn's question until the next reply; follow `cut` as the hub does if that shows.
pub fn of_transcript(tail: &str) -> Turn {
    let (mut tap, mut reader) = (Tap::default(), TurnReader::default());
    for ev in tail.lines().flat_map(|line| tap.feed(line)) {
        reader.feed(&ev, None);
    }
    reader.turn
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn at(t: &str) -> f64 { crate::parse::transcript::timestamp_ms(&json!(t)).unwrap() }
    fn prompt(t: &str) -> Value { json!({"type":"user","ts":t,"message":{"role":"user","content":"go"}}) }
    fn says(t: &str, text: &str) -> Value { json!({"type":"assistant","ts":t,"message":{"content":[{"type":"text","text":text}]}}) }
    fn ends(t: &str, subtype: &str) -> Value { json!({"type":"result","subtype":subtype,"ts":t}) }
    fn read(evs: &[Value]) -> Turn { let mut r = TurnReader::default(); for e in evs { r.feed(e, None); } r.turn }
    const T: [&str; 5] = ["2026-12-20T10:00:00Z", "2026-12-20T10:01:00Z", "2026-12-20T10:02:00Z", "2026-12-20T10:03:00Z", "2026-12-20T10:04:00Z"];

    #[test]
    fn a_turn_starts_at_its_prompt_and_ends_with_its_question() {
        let t = read(&[prompt(T[0]), says(T[1], "Working on it."), says(T[1], "Done. Merge it?"), ends(T[2], "success")]);
        assert_eq!(t, Turn { started: Some(at(T[0])), ended: Some(at(T[2])), live: false, error: None, question: Some("Merge it?".into()), prompted: Some(at(T[0])) });
    }

    #[test]
    fn the_users_newest_message_counts_wherever_it_lands() {
        let with = |mut ev: Value, key: &str, v: Value| { ev[key] = v; ev };
        let mut r = TurnReader::default();
        r.feed(&prompt(T[0]), None);
        r.feed(&says(T[1], "Working on it."), None);
        assert_eq!(r.turn.prompted, Some(at(T[0])), "a reply is no message");
        r.feed(&with(prompt(T[1]), "src", json!("steer")), Some(5e12));
        assert_eq!((r.turn.prompted, r.turn.started), (Some(at(T[1])), Some(at(T[0]))), "mid-turn, and its own time also when live");
        r.feed(&with(prompt(T[2]), "message", json!({"content":"/model opus"})), None);
        r.feed(&with(prompt(T[2]), "message", json!({"content":[{"type":"tool_result"}]})), None);
        r.feed(&with(prompt(T[2]), "peer", json!(true)), None);
        r.feed(&with(prompt(T[2]), "ts", Value::Null), None);
        assert_eq!(r.turn.prompted, Some(at(T[1])));
        r.feed(&ends(T[2], "success"), None);
        r.feed(&says(T[3], "The tests passed."), None);
        assert_eq!((r.turn.prompted, r.turn.started), (Some(at(T[1])), Some(at(T[3]))), "a turn the tool started itself");
        r.feed(&prompt(T[4]), None);
        assert_eq!(r.turn.prompted, Some(at(T[4])));
    }

    #[test]
    fn what_claude_gets_from_a_tool_or_another_session_is_no_message_of_the_user() {
        let queued = |mode: &str, origin: &str, text: &str| json!({"type":"attachment","uuid":"q1","timestamp":T[2],"attachment":{"type":"queued_command","commandMode":mode,"prompt":text,"origin":{"kind":origin}}}).to_string();
        let user = |t: &str, source: &str, text: &str| json!({"type":"user","uuid":t,"timestamp":t,"promptSource":source,"message":{"role":"user","content":text}}).to_string();
        let prompted = |record: String| of_transcript(&format!("{}\n{record}\n", user(T[0], "typed", "go"))).prompted;
        for record in [
            user(T[2], "system", "<task-notification>\n<task-id>x</task-id>"),
            user(T[2], "system", "Continue where you stopped."),
            queued("task-notification", "task-notification", "<task-notification>\n<task-id>x</task-id>"),
            queued("prompt", "peer", "<agent-message from=\"a1\">done</agent-message>"),
        ] {
            assert_eq!(prompted(record.clone()), Some(at(T[0])), "{record}");
        }
        assert_eq!(prompted(queued("prompt", "human", "use -j4")), Some(at(T[2])));
    }

    #[test]
    fn a_reply_answers_the_question_and_a_message_sent_mid_turn_does_not_restart_the_turn() {
        let mut mid = prompt(T[3]);
        mid["src"] = json!("steer");
        let t = read(&[prompt(T[0]), says(T[0], "Merge it?"), ends(T[1], "success"), prompt(T[2]), mid, says(T[3], "Merging.")]);
        assert_eq!((t.started, t.ended, t.question), (Some(at(T[2])), Some(at(T[1])), None));
    }

    #[test]
    fn a_command_without_a_reply_neither_answers_the_question_nor_starts_the_next_turns_clock() {
        let mut slash = prompt(T[2]);
        slash["message"]["content"] = json!("/model opus");
        let mut evs = vec![prompt(T[0]), says(T[0], "Merge it?"), ends(T[1], "success"), slash];
        assert_eq!(read(&evs).question.as_deref(), Some("Merge it?"));
        evs.push(prompt(T[3]));
        assert_eq!(read(&evs).started, Some(at(T[3])));
    }

    #[test]
    fn a_failed_turn_says_why_and_a_stopped_one_asks_nothing() {
        let failed = |mut end: Value, error: Option<&str>| { if let Some(e) = error { end["error"] = json!(e); } read(&[prompt(T[0]), says(T[1], "API Error: overloaded"), end]).error };
        assert_eq!(failed(ends(T[2], "error_during_execution"), Some("usage limit")).as_deref(), Some("usage limit"));
        assert_eq!(failed(ends(T[2], "error_during_execution"), None).as_deref(), Some("API Error: overloaded"), "Claude: its last message");
        assert_eq!(read(&[prompt(T[0]), ends(T[1], "error_during_execution")]).error.as_deref(), Some("The last turn failed."));
        let t = read(&[prompt(T[0]), says(T[1], "Merge it?"), ends(T[2], "interrupted"), ends(T[3], "success")]);
        assert_eq!((t.ended, t.error, t.question), (Some(at(T[2])), None, None), "the record's second end changes nothing");
    }

    #[test]
    fn a_failed_reply_ends_the_turn_until_the_tool_goes_on() {
        let mut failed = says(T[1], "API Error: overloaded");
        failed["failed"] = json!(true);
        let mut r = TurnReader::default();
        for e in [prompt(T[0]), failed.clone()] { r.feed(&e, None); }
        let ended = Turn { started: Some(at(T[0])), ended: Some(at(T[1])), live: false, error: Some("API Error: overloaded".into()), question: None, prompted: Some(at(T[0])) };
        assert_eq!((r.open(), &r.turn), (false, &ended));
        r.feed(&ends(T[2], "error_during_execution"), None);
        assert_eq!((r.open(), &r.turn), (false, &ended), "Claude rarely writes this end, and it adds nothing");
        r.feed(&says(T[3], "Trying again."), None);
        assert_eq!((r.open(), r.turn.error), (true, None));
        failed["message"]["content"] = json!([]);
        assert_eq!(read(&[prompt(T[0]), says(T[0], "Working on it."), failed]).error.as_deref(), Some("The last turn failed."), "not an earlier text");
    }

    #[test]
    fn a_turn_the_tool_started_itself_starts_at_its_first_reply_but_a_cut_off_record_does_not_guess() {
        let t = read(&[prompt(T[0]), says(T[0], "x"), ends(T[1], "success"), says(T[3], "The tests passed.")]);
        assert_eq!(t.started, Some(at(T[3])));
        assert_eq!(read(&[says(T[3], "still going")]).started, None, "the prompt is before the tail");
    }

    #[test]
    fn an_older_bridges_end_without_a_time_uses_now_when_live_and_the_last_event_when_replayed() {
        let end = json!({"type":"result","subtype":"success"});
        let mut r = TurnReader::default();
        r.feed(&prompt(T[0]), None);
        r.feed(&says(T[1], "ok"), None);
        r.feed(&end, None);
        assert_eq!((r.turn.ended, r.turn.live), (Some(at(T[1])), false));
        r.feed(&prompt(T[2]), None);
        r.feed(&end, Some(5e12));
        assert_eq!((r.turn.ended, r.turn.live), (Some(5e12), true));
    }

    #[test]
    fn a_model_or_effort_command_does_not_lend_its_time_to_a_turn_claude_starts_itself() {
        for command in ["/model opus", "/effort"] {
            let mut slash = prompt(T[2]);
            slash["message"]["content"] = json!(command);
            let mut r = TurnReader::default();
            for e in [prompt(T[0]), says(T[0], "x"), ends(T[1], "success"), slash] { r.feed(&e, None); }
            assert_eq!((r.open(), r.last()), (false, Some(at(T[2]))), "{command}");
            r.feed(&says(T[3], "The tests passed."), None);
            assert_eq!(r.turn.started, Some(at(T[3])), "{command}");
        }
    }

    #[test]
    fn a_steer_whose_turn_began_before_the_tail_does_not_guess_the_start() {
        let mut steer = prompt(T[1]);
        steer["src"] = json!("steer");
        assert_eq!(read(&[steer, says(T[2], "Merging.")]).started, None);
    }

    #[test]
    fn an_older_bridges_failed_end_does_not_show_the_last_reply_as_the_error() {
        let end = json!({"type":"result","subtype":"error_during_execution"});
        assert_eq!(read(&[prompt(T[0]), says(T[1], "Working on it."), end]).error.as_deref(), Some("The last turn failed."));
    }

    #[test]
    fn an_agent_event_neither_opens_nor_closes_a_turn_nor_lends_it_its_time() {
        let agent = |state: &str, t: &str| json!({"type":"cdash","subtype":"agent","state":state,"agent":"a1","ts":t});
        let all = |r: &mut TurnReader, t: &str| ["started", "told", "ended"].iter().for_each(|state| r.feed(&agent(state, t), None));
        let mut r = TurnReader::default();
        for e in [prompt(T[1]), says(T[2], "Merge it?")] { r.feed(&e, None); }
        all(&mut r, T[0]); // one the session waited for started before its record
        assert_eq!((r.open(), r.last()), (true, Some(at(T[2]))));
        r.feed(&ends(T[3], "success"), None);
        let ended = r.turn.clone();
        all(&mut r, T[4]);
        assert_eq!((r.open(), r.last(), &r.turn), (false, Some(at(T[3])), &ended), "one that ends later changes nothing");
        assert_eq!(ended.question.as_deref(), Some("Merge it?"));
    }

    #[test]
    fn a_claude_transcript_reads_the_same_way() {
        let t = of_transcript(concat!(
            r#"{"type":"user","uuid":"u1","timestamp":"2026-12-20T10:00:00Z","promptSource":"typed","message":{"role":"user","content":"go"}}"#, "\n",
            r#"{"type":"assistant","uuid":"k1","timestamp":"2026-12-20T10:01:00Z","message":{"id":"m1","role":"assistant","content":[{"type":"text","text":"Merge it?"}]}}"#, "\n",
            r#"{"type":"system","subtype":"turn_duration","uuid":"s1","timestamp":"2026-12-20T10:02:00Z","durationMs":5}"#, "\n",
            r#"{"type":"ai-title","timestamp":"2026-12-20T10:09:00Z"}"#, "\n"));
        assert_eq!((t.ended, t.question.as_deref()), (Some(at(T[2])), Some("Merge it?")), "records written later do not count");
    }

    #[test]
    fn a_claude_transcript_that_stops_at_an_api_error_failed() {
        let t = of_transcript(concat!(
            r#"{"type":"user","uuid":"u1","timestamp":"2026-12-20T10:00:00Z","promptSource":"typed","message":{"role":"user","content":"go"}}"#, "\n",
            r#"{"type":"assistant","uuid":"k1","timestamp":"2026-12-20T10:01:00Z","isApiErrorMessage":true,"message":{"id":"m1","role":"assistant","content":[{"type":"text","text":"API Error: overloaded"}]}}"#, "\n"));
        assert_eq!((t.ended, t.error.as_deref()), (Some(at(T[1])), Some("API Error: overloaded")));
    }
}
