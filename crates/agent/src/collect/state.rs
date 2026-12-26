//! What a running session is right now: needs its user, works, finished, or was seen.

use super::lookup::SessionFile;
use crate::chat::hub::{Now, ASK_AFTER};
use crate::chat::turn::{Blocked, Need, Turn};
use crate::parse::question::question;
use serde::Serialize;

const TEXT_MAX: usize = 600;

#[derive(Clone, Copy, Debug, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum State {
    Needs,
    Working,
    Finished,
    Seen,
}

/// Flattened into `Session` as its field `status`.
#[derive(Clone, Debug, Default, PartialEq, Serialize)]
pub struct Status {
    /// Absent: a plain terminal.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub state: Option<State>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub need: Option<Need>,
    #[serde(rename = "needText", skip_serializing_if = "Option::is_none")]
    pub need_text: Option<String>,
    /// The turn is over, but something it started still runs.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub background: bool,
    /// Since when it waits, works, or is done, in epoch ms.
    pub since: f64,
}

/// What `judge` needs to know. Times are epoch ms.
pub struct Facts {
    /// A turn is running, or waits for something.
    pub busy: bool,
    /// The card's Working dot, which background work keeps on.
    pub working: bool,
    pub blocked: Option<Blocked>,
    pub turn: Turn,
    pub opened: f64,
    pub start: f64,
}

pub fn judge(f: Facts) -> Status {
    // A resumed conversation's last turn can be older than the session.
    let ended = f.turn.ended.unwrap_or(f.start).max(f.start);
    let (state, need, since) = if let Some(b) = f.blocked {
        (State::Needs, Some((b.need, b.text)), b.since)
    } else if f.busy {
        (State::Working, None, f.turn.started.unwrap_or(ended).max(ended))
    } else if let Some(error) = f.turn.error {
        (State::Needs, Some((Need::Error, error)), ended)
    } else if let Some(question) = f.turn.question {
        (State::Needs, Some((Need::Reply, question)), ended)
    } else if f.turn.ended.is_some_and(|t| t > f.opened) {
        (State::Finished, None, ended)
    } else {
        (State::Seen, None, ended)
    };
    let (need, text) = need.unzip();
    Status { state: Some(state), need, need_text: text.map(|t| t.chars().take(TEXT_MAX).collect()), background: f.working && !f.busy, since }
}

/// A Claude session. Its own file knows some times better than the hub or the transcript.
/// `ask` is what to say when it waits; `None` with a hub, which reports that itself.
pub fn judge_claude(mut f: Facts, file: Option<&SessionFile>, ask: Option<&str>, now_ms: f64) -> Status {
    let Some(file) = file else { return judge(f) };
    // The prompt is not read yet, or left the tail.
    if f.busy && f.turn.started <= f.turn.ended {
        f.turn.started = file.prompted_at.or(f.turn.started);
    }
    let changed = file.status_updated_at;
    if let Some(text) = ask.filter(|_| file.waits() && changed.is_none_or(|t| now_ms - t >= ASK_AFTER.as_millis() as f64)) {
        f.blocked = Some(Blocked { need: Need::Terminal, text: text.into(), since: f.start });
    }
    if let (Some(b), Some("waiting"), Some(t)) = (&mut f.blocked, file.status.as_deref(), changed) {
        b.since = t;
    }
    judge(f)
}

/// Codex or OpenCode: its hub's word, else what its bridge saved last. While a turn runs, `ts` is
/// that turn's prompt (Codex) or the end of the one before it (OpenCode).
pub fn judge_bridge(hub: Option<Now>, working: bool, tasks: usize, ts: f64, last_message: Option<&str>, opened: f64, start: f64) -> Status {
    let Now { busy, blocked, turn, background } = hub.unwrap_or_else(|| {
        let turn = Turn { ended: Some(ts).filter(|t| *t > 0.0), question: last_message.and_then(question), ..Default::default() };
        Now { busy: working, blocked: None, turn, background: tasks > 0 }
    });
    judge(Facts { busy, working: working || background, blocked, turn, opened, start })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn facts() -> Facts {
        Facts { busy: false, working: false, blocked: None, opened: 500.0, start: 100.0,
                turn: Turn { started: Some(300.0), ended: Some(400.0), error: None, question: None } }
    }
    fn turn(started: f64, ended: f64) -> Turn { Turn { started: Some(started), ended: Some(ended), error: None, question: None } }

    #[test]
    fn each_state_and_the_time_it_counts_from() {
        let s = |f: Facts| { let s = judge(f); (s.state.unwrap(), s.since, s.background) };
        assert_eq!(s(facts()), (State::Seen, 400.0, false));
        assert_eq!(s(Facts { turn: turn(300.0, 600.0), ..facts() }), (State::Finished, 600.0, false));
        assert_eq!(s(Facts { turn: turn(300.0, 600.0), working: true, ..facts() }), (State::Finished, 600.0, true), "a dev server still runs");
        assert_eq!(s(Facts { busy: true, working: true, turn: turn(700.0, 400.0), ..facts() }), (State::Working, 700.0, false));
        assert_eq!(s(Facts { turn: Turn::default(), ..facts() }), (State::Seen, 100.0, false), "no turn yet: since it started");
        assert_eq!(s(Facts { start: 900.0, opened: 901.0, ..facts() }), (State::Seen, 900.0, false), "an old conversation, resumed");
    }

    #[test]
    fn a_block_outranks_work_and_an_open_question_or_error_outlasts_opening() {
        let b = Blocked { need: Need::Question, text: "Which?".into(), since: 650.0 };
        let s = judge(Facts { busy: true, working: true, blocked: Some(b), ..facts() });
        assert_eq!((s.state, s.need, s.need_text.as_deref(), s.since), (Some(State::Needs), Some(Need::Question), Some("Which?"), 650.0));
        let asked = Turn { question: Some("Merge it?".into()), ..turn(300.0, 400.0) };
        let s = judge(Facts { turn: asked.clone(), opened: f64::INFINITY, ..facts() });
        assert_eq!((s.state, s.need, s.since), (Some(State::Needs), Some(Need::Reply), 400.0));
        assert_eq!(judge(Facts { turn: asked, busy: true, ..facts() }).state, Some(State::Working));
        let failed = Turn { error: Some("é".repeat(900)), ..turn(300.0, 400.0) };
        let s = judge(Facts { turn: failed, ..facts() });
        assert_eq!((s.need, s.need_text.unwrap().chars().count()), (Some(Need::Error), 600), "long texts are cut");
    }
}
