//! When a run starts, is skipped, ends, becomes a regular session and is closed. The loop acts on the answers.

use super::clock::{clock, latest_due, local, same_day};
use super::{Outcome, Run, Schedule, State};
use crate::chat::hub;

/// How late a run may start when running late is off: the agent's own delay.
const ON_TIME_MINUTES: u32 = 2;
const STILL_GOING: &str = "the previous run was still going";

#[derive(Debug, PartialEq)]
pub enum Step {
    Wait,
    Start { due: i64 },
    Skip { due: i64, reason: String, notify: bool },
}

/// What to do about the newest due time. `Start` and `Skip` both handle it.
pub fn decide(s: &Schedule, st: &State, now: i64) -> Step {
    let Some(due) = latest_due(s, st.handled.max(s.since), now).filter(|_| s.on) else { return Step::Wait };
    if going(st) {
        // One run can hold up many: the first skip of each day is notified.
        let mut held_up = st.runs.iter().rev().take_while(|r| r.reason.as_deref() == Some(STILL_GOING));
        let notify = !held_up.any(|r| r.due.is_some_and(|earlier| same_day(s, earlier, due)));
        return Step::Skip { due, reason: STILL_GOING.into(), notify };
    }
    let limit = if s.late.run { s.late.minutes } else { ON_TIME_MINUTES };
    if now - due <= i64::from(limit) * 60_000 {
        Step::Start { due }
    } else {
        let reason = format!("computer or agent was off until {}", clock(local(s, now).unwrap_or_default()));
        Step::Skip { due, reason, notify: true }
    }
}

/// A run still works, so no other may start beside it. One that waits for the user holds up nothing.
pub fn going(st: &State) -> bool {
    st.runs.iter().any(|r| r.outcome.is_none() && !r.blocked)
}

#[derive(Debug, PartialEq)]
pub enum Progress {
    Going,
    /// It waits for the user.
    Blocked,
    /// How, and the question or the error.
    Ended(Outcome, Option<String>),
    /// The user took part, so it is theirs now. It still needs an outcome, or it counts as going for good.
    Regular,
}

/// What an open run is up to. Asked again after it ended: the tool can begin another turn by itself.
pub fn progress(run: &Run, now: &hub::Now) -> Progress {
    let turn = &now.turn;
    // Compared in whole milliseconds, as they are stored: read from text, a time is off by a fraction.
    let ended = run.sent.zip(turn.ended).is_some_and(|(sent, ended)| ended as i64 >= sent);
    // A run whose own message never went wrote nothing, so any message is the user's.
    let own = run.prompted.or(if run.sent.is_none() { Some(run.started) } else { None });
    let user_wrote = own.zip(turn.prompted).is_some_and(|(own, newest)| newest as i64 > own);

    if now.blocked.is_some() {
        Progress::Blocked
    } else if run.outcome.is_some() && user_wrote {
        Progress::Regular
    } else if now.busy || now.subagent {
        Progress::Going
    } else if !ended {
        // An outcome stays when the user cleared or rewound the conversation it came from.
        // shortcut: a turn that stops without an end (Escape before any reply) counts as going until the user writes or
        // ends the session; have the hub tell it from a dialog opened mid-turn if that holds up a schedule.
        run.outcome.map_or(Progress::Going, |outcome| Progress::Ended(outcome, run.reason.clone()))
    } else if user_wrote || run.blocked || run.answered {
        Progress::Regular
    } else if turn.error.is_some() {
        Progress::Ended(Outcome::Failed, turn.error.clone())
    } else if turn.question.is_some() {
        Progress::Ended(Outcome::Asked, turn.question.clone())
    } else {
        Progress::Ended(Outcome::Finished, None)
    }
}

/// The runs a later one made superfluous by finishing. One that needs the user is never among them.
pub fn closable(runs: &[Run]) -> Vec<String> {
    let last = runs.iter().rposition(|r| r.outcome == Some(Outcome::Finished)).unwrap_or(0);
    let done = |r: &&Run| r.open && !r.blocked && matches!(r.outcome, Some(Outcome::Finished | Outcome::Failed));
    runs[..last].iter().filter(done).map(|r| r.id.clone()).collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::chat::hub::Now;
    use crate::chat::turn::{Blocked, Need, Turn};
    use crate::parse::transcript::timestamp_ms;
    use crate::schedule::clock::tests::{jakarta, ms};
    use crate::schedule::{Late, When};

    /// That time in Jakarta, on a day of January 2027.
    fn on(day: u32, time: &str) -> i64 {
        ms(&format!("2027-01-0{day}T{time}+07:00"))
    }

    fn handled(at: i64) -> State {
        State { handled: at, runs: Vec::new() }
    }

    fn off_until(due: i64, time: &str) -> Step {
        Step::Skip { due, reason: format!("computer or agent was off until {time}"), notify: true }
    }

    #[test]
    fn a_late_run_starts_within_its_limit() {
        let s = jakarta();
        let st = handled(on(3, "03:00"));
        let due = on(4, "03:00");
        assert_eq!(decide(&s, &st, on(4, "02:59")), Step::Wait);
        for t in ["03:00", "03:20", "03:30"] {
            assert_eq!(decide(&s, &st, on(4, t)), Step::Start { due }, "{t}");
        }
        assert_eq!(decide(&s, &st, on(4, "03:31")), off_until(due, "03:31"));
        let s = Schedule { late: Late { run: false, minutes: 30 }, ..s };
        assert_eq!(decide(&s, &st, on(4, "03:02")), Step::Start { due });
        assert_eq!(decide(&s, &st, on(4, "03:03")), off_until(due, "03:03"));
    }

    #[test]
    fn what_was_handled_or_does_not_count_waits() {
        let s = jakarta();
        let now = on(4, "03:01");
        assert_eq!(decide(&s, &handled(on(4, "03:00")), now), Step::Wait, "handled");
        assert_eq!(decide(&Schedule { on: false, ..s.clone() }, &State::default(), now), Step::Wait, "switched off");
        assert_eq!(decide(&Schedule { since: on(4, "03:00"), ..s }, &State::default(), now), Step::Wait, "saved since");
    }

    #[test]
    fn three_missed_days_are_one_run() {
        let s = jakarta();
        for (back, step) in [("03:10", Step::Start { due: on(7, "03:00") }), ("09:00", off_until(on(7, "03:00"), "09:00"))] {
            let mut st = handled(on(4, "03:00"));
            assert_eq!(decide(&s, &st, on(7, back)), step);
            st.handled = on(7, "03:00");
            assert_eq!(decide(&s, &st, on(7, back)), Step::Wait);
        }
    }

    #[test]
    fn a_one_time_run_starts_once() {
        let s = Schedule { when: When::Once { once: "2027-01-04T03:00".into() }, ..jakarta() };
        assert_eq!(decide(&s, &State::default(), on(4, "03:05")), Step::Start { due: on(4, "03:00") });
        assert_eq!(decide(&s, &handled(on(4, "03:00")), on(4, "03:05")), Step::Wait);
    }

    /// Asks every minute, as the loop would, and keeps each skip as it does. When a skip was notified.
    fn notified(s: &Schedule, st: &mut State, from: i64, to: i64) -> Vec<i64> {
        let mut notified = Vec::new();
        for now in (from..=to).step_by(60_000) {
            match decide(s, st, now) {
                Step::Wait => {}
                Step::Start { due } => panic!("{due} started beside the run that was going"),
                Step::Skip { due, reason, notify } => {
                    assert_eq!(reason, "the previous run was still going");
                    st.handled = due;
                    let (due, reason) = (Some(due), Some(reason));
                    st.runs.push(Run { due, reason, outcome: Some(Outcome::Skipped), ..Run::default() });
                    if notify {
                        notified.push(now);
                    }
                }
            }
        }
        notified
    }

    fn hourly() -> Schedule {
        let mut s = jakarta();
        if let When::Weekly { times, .. } = &mut s.when {
            *times = (0..24).map(|h| format!("{h:02}:00")).collect();
        }
        s
    }

    #[test]
    fn a_going_run_skips_the_next() {
        let stuck = |started: i64| State { handled: started, runs: vec![Run { due: Some(started), ..Run::default() }] };
        let mut st = stuck(on(4, "01:00"));
        let told = notified(&hourly(), &mut st, on(4, "01:00"), on(5, "04:00"));
        assert_eq!(told, [on(4, "02:00"), on(5, "00:00")], "once a day");
        assert_eq!(st.runs.len(), 1 + 27);

        // The next run that gets stuck that day is told again.
        st.runs[0].outcome = Some(Outcome::Finished);
        assert_eq!(decide(&hourly(), &st, on(5, "05:00")), Step::Start { due: on(5, "05:00") });
        st.handled = on(5, "05:00");
        st.runs.push(Run { due: Some(st.handled), ..Run::default() });
        assert_eq!(notified(&hourly(), &mut st, on(5, "05:00"), on(5, "09:00")), [on(5, "06:00")]);

        let told = notified(&jakarta(), &mut stuck(on(4, "03:00")), on(4, "03:00"), on(7, "04:00"));
        assert_eq!(told, [on(5, "03:00"), on(6, "03:00"), on(7, "03:00")]);

        // Also when the computer was off, long past the limit.
        let step = decide(&jakarta(), &stuck(on(4, "03:00")), on(5, "12:00"));
        let reason = "the previous run was still going".into();
        assert_eq!(step, Step::Skip { due: on(5, "03:00"), reason, notify: true });
    }

    #[test]
    fn a_blocked_run_does_not_hold_up_the_next() {
        let st = State { handled: on(4, "03:00"), runs: vec![Run { blocked: true, ..Run::default() }] };
        assert!(!going(&st));
        assert_eq!(decide(&jakarta(), &st, on(5, "03:00")), Step::Start { due: on(5, "03:00") });
        assert!(going(&State { runs: vec![Run::default(), Run { outcome: Some(Outcome::Skipped), ..Run::default() }], ..st }));
    }

    /// Sent at 1000, its message written at 1005.
    fn run() -> Run {
        Run { sent: Some(1000), prompted: Some(1005), open: true, ..Run::default() }
    }

    fn has(outcome: Outcome) -> Run {
        Run { outcome: Some(outcome), ..run() }
    }

    fn idle(turn: Turn) -> Now {
        Now { busy: false, blocked: None, turn, background: false, subagent: false }
    }

    fn busy(turn: Turn) -> Now {
        Now { busy: true, ..idle(turn) }
    }

    /// The turn of the run's own message, over at 2000.
    fn over() -> Turn {
        Turn { started: Some(1005.0), ended: Some(2000.0), prompted: Some(1005.0), ..Turn::default() }
    }

    fn asks(turn: Turn) -> Turn {
        Turn { question: Some("Merge it?".into()), ..turn }
    }

    fn fails(turn: Turn) -> Turn {
        Turn { error: Some("overloaded".into()), ..turn }
    }

    /// The user wrote at 1500.
    fn written(turn: Turn) -> Turn {
        Turn { prompted: Some(1500.0), ..turn }
    }

    fn card() -> Option<Blocked> {
        Some(Blocked { need: Need::Question, text: "Which?".into(), since: 1200.0 })
    }

    fn finished() -> Progress {
        Progress::Ended(Outcome::Finished, None)
    }

    fn asked() -> Progress {
        Progress::Ended(Outcome::Asked, Some("Merge it?".into()))
    }

    fn failed() -> Progress {
        Progress::Ended(Outcome::Failed, Some("overloaded".into()))
    }

    #[test]
    fn a_run_ends_as_its_turn_does() {
        assert_eq!(progress(&run(), &busy(Turn { ended: None, ..over() })), Progress::Going);
        assert_eq!(progress(&run(), &idle(over())), finished());
        assert_eq!(progress(&run(), &idle(asks(over()))), asked());
        assert_eq!(progress(&run(), &idle(fails(over()))), failed());
        assert_eq!(progress(&run(), &idle(Turn { ended: Some(999.0), ..over() })), Progress::Going, "an older end");
        assert_eq!(progress(&run(), &idle(Turn::default())), Progress::Going, "not read yet");
        // Codex ends its turn while the card stays.
        assert_eq!(progress(&run(), &Now { blocked: card(), ..idle(over()) }), Progress::Blocked);
        assert_eq!(progress(&run(), &Now { blocked: card(), ..busy(over()) }), Progress::Blocked);
    }

    #[test]
    fn a_run_goes_on_while_its_subagent_works() {
        let shell = Now { background: true, ..idle(over()) };
        assert_eq!(progress(&run(), &shell), finished(), "a server left running does not count");
        let subagent = Now { subagent: true, ..shell };
        for r in [run(), has(Outcome::Finished), Run { answered: true, ..run() }] {
            assert_eq!(progress(&r, &subagent), Progress::Going);
        }
        assert_eq!(progress(&run(), &Now { turn: written(over()), ..subagent.clone() }), Progress::Going);
        assert_eq!(progress(&has(Outcome::Finished), &Now { turn: written(over()), ..subagent }), Progress::Regular);
    }

    #[test]
    fn a_turn_the_tool_started_itself_replaces_the_outcome() {
        let next = Turn { started: Some(3000.0), ..over() };
        assert_eq!(progress(&has(Outcome::Finished), &busy(next.clone())), Progress::Going);
        // The loop took the outcome back, or saw nothing of that turn but its end.
        for r in [run(), has(Outcome::Finished), has(Outcome::Failed)] {
            let end = Turn { ended: Some(4000.0), ..next.clone() };
            assert_eq!(progress(&r, &idle(end.clone())), finished());
            assert_eq!(progress(&r, &idle(asks(end.clone()))), asked());
            assert_eq!(progress(&r, &idle(fails(end))), failed());
        }
    }

    #[test]
    fn a_message_makes_it_regular_only_after_its_turn() {
        assert_eq!(progress(&run(), &busy(written(Turn { ended: None, ..over() }))), Progress::Going);
        assert_eq!(progress(&run(), &idle(written(over()))), Progress::Regular);
        for outcome in [Outcome::Finished, Outcome::Asked, Outcome::Failed] {
            assert_eq!(progress(&has(outcome), &busy(written(over()))), Progress::Regular, "{outcome:?}: that turn is over");
            assert_eq!(progress(&has(outcome), &idle(written(over()))), Progress::Regular);
        }
        assert_eq!(progress(&Run { blocked: true, ..run() }, &idle(over())), Progress::Regular);
        assert_eq!(progress(&has(Outcome::Finished), &idle(over())), finished(), "nobody wrote");
    }

    #[test]
    fn a_run_whose_message_never_went_is_the_users_once_they_write() {
        let r = Run { started: 900, sent: None, prompted: None, reason: Some("not ready".into()), ..has(Outcome::Failed) };
        assert_eq!(progress(&r, &idle(Turn::default())), Progress::Ended(Outcome::Failed, Some("not ready".into())));
        assert_eq!(progress(&r, &busy(written(Turn::default()))), Progress::Regular);
        // Its own message, before the loop noted when that was written.
        let r = Run { prompted: None, ..run() };
        assert_eq!(progress(&r, &idle(over())), finished());
    }

    #[test]
    fn an_answered_run_goes_on_and_then_becomes_regular() {
        let mut st = State { handled: on(4, "02:00"), runs: vec![run()] };
        let turn = Turn { ended: None, ..over() };
        assert_eq!(progress(&st.runs[0], &Now { blocked: card(), ..busy(turn.clone()) }), Progress::Blocked);
        st.runs[0].blocked = true;
        assert!(!going(&st));
        // Answered on the card at 02:59: no message.
        assert_eq!(progress(&st.runs[0], &busy(turn)), Progress::Going);
        (st.runs[0].blocked, st.runs[0].answered) = (false, true);
        let told = notified(&jakarta(), &mut st, on(4, "02:59"), on(4, "03:10"));
        assert_eq!(told, [on(4, "03:00")]);
        assert_eq!(progress(&st.runs[0], &idle(over())), Progress::Regular);
    }

    #[test]
    fn a_conversation_that_was_cleared_or_rewound_keeps_the_outcome() {
        for turn in [Turn::default(), Turn { ended: Some(400.0), prompted: Some(300.0), ..Turn::default() }] {
            assert_eq!(progress(&has(Outcome::Finished), &idle(turn)), finished(), "or it would count as going for good");
        }
    }

    #[test]
    fn the_runs_own_message_read_again_is_not_a_new_one() {
        // As f64 some of these are a fraction above or below the millisecond.
        for n in 0..16 {
            let read = timestamp_ms(&format!("2026-12-30T17:00:00.{n:03}Z").into()).unwrap();
            let turn = Turn { ended: Some(read + 5000.0), prompted: Some(read), ..Turn::default() };
            for stored in [read as i64, read.round() as i64] {
                let r = Run { sent: Some(stored - 5), prompted: Some(stored), ..has(Outcome::Finished) };
                assert_eq!(progress(&r, &idle(turn.clone())), finished(), "{n}: {read} is {stored}");
            }
        }
    }

    #[test]
    fn a_later_run_that_finishes_closes_the_earlier_ones() {
        use Outcome::*;
        let close = |outcomes: &[Option<Outcome>]| {
            let run = |(n, &outcome): (usize, &Option<Outcome>)| Run { id: n.to_string(), outcome, open: true, ..Run::default() };
            closable(&outcomes.iter().enumerate().map(run).collect::<Vec<_>>())
        };
        assert_eq!(close(&[Some(Finished), Some(Finished)]), ["0"]);
        assert_eq!(close(&[Some(Asked), Some(Finished)]), [""; 0]);
        assert_eq!(close(&[Some(Failed), Some(Finished)]), ["0"]);
        assert_eq!(close(&[Some(Finished), Some(Failed)]), [""; 0]);
        assert_eq!(close(&[Some(Failed), Some(Failed)]), [""; 0]);
        assert_eq!(close(&[Some(Finished), None]), [""; 0], "the newest still goes");
        assert_eq!(close(&[Some(Finished), Some(Asked)]), [""; 0], "an open question is no finish");
        assert_eq!(close(&[Some(Finished), Some(Skipped)]), [""; 0]);
        assert_eq!(close(&[Some(Finished)]), [""; 0]);
        assert_eq!(close(&[]), [""; 0]);
        assert_eq!(close(&[Some(Failed), None, Some(Finished), Some(Finished), Some(Failed)]), ["0", "2"]);
        let two = |first: Run| closable(&[first, has(Finished)]).len();
        assert_eq!(two(has(Finished)), 1);
        assert_eq!(two(Run { open: false, ..has(Finished) }), 0, "it is closed");
        assert_eq!(two(Run { blocked: true, ..has(Finished) }), 0, "it waits for the user");
        assert_eq!(closable(&[has(Finished), Run { open: false, ..has(Finished) }]).len(), 1, "the later one may be closed");
    }
}
