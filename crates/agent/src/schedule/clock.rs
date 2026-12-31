//! When a schedule is due, and every sentence about that time. `now` is always passed in.

use super::{date_time, time, zone, Day, Late, Outcome, Run, Schedule, When};
use crate::collect::state::TEXT_MAX;
use jiff::civil::{Date, DateTime};
use jiff::{Timestamp, ToSpan};

/// Monday first, as jiff counts them.
const WEEK: [Day; 7] = [Day::Mon, Day::Tue, Day::Wed, Day::Thu, Day::Fri, Day::Sat, Day::Sun];

/// The date and time of `t` in the schedule's zone.
pub(super) fn local(s: &Schedule, t: i64) -> Option<DateTime> {
    Some(zone(&s.time_zone)?.to_datetime(Timestamp::from_millisecond(t).ok()?))
}

/// The due times around `t`, in no order: a one-time one's only one, or those of 8 days back and ahead, which hold
/// the last and the next of any weekly one. A time that does not exist that day is shifted, one that comes twice is
/// the first of the two.
fn due_around(s: &Schedule, t: i64) -> Vec<i64> {
    let Some(zone) = zone(&s.time_zone) else { return Vec::new() };
    let at: Vec<DateTime> = match &s.when {
        When::Once { once } => date_time(once).into_iter().collect(),
        When::Weekly { days, times } => {
            let Some(today) = local(s, t).map(|l| l.date()) else { return Vec::new() };
            let times: Vec<_> = times.iter().filter_map(|t| time(t)).collect();
            (-8..=8)
                .filter_map(|n: i64| today.checked_add(n.days()).ok())
                .filter(|d| days.contains(&WEEK[d.weekday().to_monday_zero_offset() as usize]))
                .flat_map(|d| times.iter().map(move |&t| d.to_datetime(t)))
                .collect()
        }
    };
    at.into_iter().filter_map(|at| Some(zone.to_timestamp(at).ok()?.as_millisecond())).collect()
}

/// The newest due time in `(after, now]`.
pub fn latest_due(s: &Schedule, after: i64, now: i64) -> Option<i64> {
    due_around(s, now).into_iter().filter(|&due| due > after && due <= now).max()
}

/// The first due time after `now`, whether the schedule is on or not.
pub fn next_due(s: &Schedule, now: i64) -> Option<i64> {
    due_around(s, now).into_iter().filter(|&due| due > now).min()
}

pub fn same_day(s: &Schedule, a: i64, b: i64) -> bool {
    local(s, a).zip(local(s, b)).is_some_and(|(a, b)| a.date() == b.date())
}

/// `today`, `tomorrow`, else `Mon 4 Jan`.
fn day_word(date: Date, today: Date) -> String {
    if date == today {
        "today".into()
    } else if today.tomorrow().is_ok_and(|t| t == date) {
        "tomorrow".into()
    } else {
        date.strftime("%a %-d %b").to_string()
    }
}

pub(super) fn clock(at: DateTime) -> String {
    at.strftime("%H:%M").to_string()
}

/// `Jakarta time`; a zone without a city, such as `UTC`, by its name.
fn zone_words(name: &str) -> String {
    match name.rsplit_once('/') {
        // `Etc/GMT+7` is no city, and seven hours behind.
        Some((_, city)) if !name.starts_with("Etc/") => format!("{} time", city.replace('_', " ")),
        _ => name.into(),
    }
}

/// The two largest units, whole minutes only.
pub(super) fn time_left(ms: i64) -> String {
    let m = ms / 60_000;
    let units = if m >= 24 * 60 {
        [(m / (24 * 60), "day"), (m / 60 % 24, "hour")]
    } else {
        [(m / 60, "hour"), (m % 60, "minute")]
    };
    let words: Vec<String> = units
        .iter()
        .filter(|(n, _)| *n > 0)
        .map(|&(n, unit)| format!("{n} {unit}{}", if n == 1 { "" } else { "s" }))
        .collect();
    if words.is_empty() {
        "less than a minute".into()
    } else {
        words.join(" ")
    }
}

/// How long until the next run, and when that is; `full` adds the time and the zone.
pub fn next_text(s: &Schedule, handled: i64, now: i64, full: bool) -> String {
    // A one-time schedule whose run was handled is done, switched on or not.
    let done = matches!(s.when, When::Once { .. }) && next_due(s, handled).is_none();
    if !done && !s.on {
        return "Switched off, so there is no next run.".into();
    }
    let next = next_due(s, now.max(handled)).and_then(|due| Some((due, local(s, due)?, local(s, now)?)));
    let Some((due, at, today)) = next else { return "Done, no more runs.".into() };
    let text = format!("Next run in {}: {}", time_left(due - now), day_word(at.date(), today.date()));
    if full {
        format!("{text} at {}, {}.", clock(at), zone_words(&s.time_zone))
    } else {
        text
    }
}

/// `Every day`, `Mon–Wed, Fri`, `Sat, Sun`.
fn days_text(days: &[Day]) -> String {
    if WEEK.iter().all(|d| days.contains(d)) {
        return "Every day".into();
    }
    let mut words = Vec::new();
    for run in WEEK.chunk_by(|a, b| days.contains(a) == days.contains(b)) {
        match run {
            [first, ..] if !days.contains(first) => {}
            [first, _, .., last] => words.push(format!("{first:?}–{last:?}")),
            _ => words.extend(run.iter().map(|d| format!("{d:?}"))),
        }
    }
    words.join(", ")
}

/// When the schedule runs, in one line.
pub fn when_text(s: &Schedule) -> String {
    let zone = zone_words(&s.time_zone);
    match &s.when {
        When::Once { once } => {
            let at = date_time(once).map(|at| at.strftime("%a %-d %b at %H:%M").to_string());
            format!("Once on {}, {zone}", at.as_deref().unwrap_or(once))
        }
        When::Weekly { days, times } => {
            let days = days_text(days);
            let mut times = times.clone();
            times.sort();
            times.dedup();
            match times.as_slice() {
                [first, .., last] if times.len() > 4 => {
                    format!("{days}, {} times from {first} to {last}, {zone}", times.len())
                }
                _ => format!("{days} at {}, {zone}", times.join(", ")),
            }
        }
    }
}

/// How late it may start, in one line.
pub fn late_text(late: Late) -> String {
    if late.run {
        format!("Starts up to {} late", time_left(i64::from(late.minutes) * 60_000))
    } else {
        "Never starts late".into()
    }
}

/// `today at 07:00`, else `Mon 4 Jan at 07:00`.
fn day_and_time(s: &Schedule, t: i64, now: i64) -> String {
    // Only a hand-edited file holds a zone or a time that does not convert: the default keeps that from panicking.
    let at = local(s, t).unwrap_or_default();
    let day = day_word(at.date(), local(s, now).unwrap_or_default().date());
    format!("{day} at {}", clock(at))
}

/// What came of a run, by the day and time it started.
fn outcome_text(s: &Schedule, run: &Run, now: i64) -> String {
    let on = day_and_time(s, run.started, now);
    let reason = run.reason.as_deref();
    match run.outcome {
        None if run.blocked => format!("needs you, {on}"),
        None => format!("running since {}", on.strip_prefix("today at ").unwrap_or(&on)),
        Some(Outcome::Finished) => format!("finished, {on}"),
        Some(Outcome::Asked) if run.open => format!("needs you, {on}"),
        // Answered, or its session is over.
        Some(Outcome::Asked) => format!("asked you, {on}"),
        Some(Outcome::Failed) => match reason {
            // A tool's own words can be a page long.
            Some(why) => {
                let line = why.split_whitespace().collect::<Vec<_>>().join(" ");
                format!("failed, {on}: {}", line.chars().take(TEXT_MAX).collect::<String>())
            }
            None => format!("failed, {on}"),
        },
        Some(Outcome::Skipped) => format!("skipped, {}", reason.unwrap_or(&on)),
        Some(Outcome::Stopped) => format!("ended by you, {on}"),
    }
}

/// What came of the newest run.
pub fn last_text(s: &Schedule, last: Option<&Run>, now: i64) -> String {
    last.map_or("No runs yet".into(), |run| format!("Last run: {}", outcome_text(s, run, now)))
}

/// A line of the list of runs. A skipped one also says when it was due: the reasons of two can be the same.
pub fn run_text(s: &Schedule, run: &Run, now: i64) -> String {
    let mut text = match (run.outcome, run.due, &run.reason) {
        (Some(Outcome::Skipped), Some(due), Some(why)) => format!("skipped, {}: {why}", day_and_time(s, due, now)),
        _ => outcome_text(s, run, now),
    };
    text[..1].make_ascii_uppercase();
    text
}

#[cfg(test)]
pub(super) mod tests {
    use super::*;

    const WORKDAYS: [Day; 5] = [Day::Mon, Day::Tue, Day::Wed, Day::Thu, Day::Fri];
    /// Wednesday, 21:37 in Jakarta.
    const NOW: &str = "2026-12-30T14:37Z";

    pub fn ms(utc: &str) -> i64 {
        utc.parse::<Timestamp>().unwrap().as_millisecond()
    }

    fn schedule(time_zone: &str, when: When) -> Schedule {
        Schedule {
            id: "0123abcd".into(),
            name: "Client data".into(),
            dir: "/tmp".into(),
            model: "sonnet".into(),
            effort: None,
            variant: None,
            instructions: "Fetch.".into(),
            when,
            time_zone: time_zone.into(),
            late: Late::default(),
            on: true,
            since: 0,
        }
    }

    fn weekly(time_zone: &str, days: &[Day], times: &[&str]) -> Schedule {
        let times = times.iter().map(|t| t.to_string()).collect();
        schedule(time_zone, When::Weekly { days: days.to_vec(), times })
    }

    fn once(time_zone: &str, at: &str) -> Schedule {
        schedule(time_zone, When::Once { once: at.into() })
    }

    pub fn jakarta() -> Schedule {
        weekly("Asia/Jakarta", &WEEK, &["03:00"])
    }

    #[test]
    fn the_latest_of_several_missed_counts() {
        let s = jakarta();
        let newest = ms("2026-12-29T20:00Z");
        assert_eq!(latest_due(&s, ms("2026-12-26T20:00Z"), ms(NOW)), Some(newest));
        assert_eq!(latest_due(&s, 0, ms(NOW)), Some(newest));
        assert_eq!(latest_due(&s, newest, ms(NOW)), None, "handled");
        assert_eq!(latest_due(&s, 0, newest), Some(newest), "due this very moment");
        // A one-time one is looked at however long ago it was.
        let s = once("Asia/Jakarta", "2026-11-01T03:00");
        assert_eq!(latest_due(&s, 0, ms(NOW)), Some(ms("2026-10-31T20:00Z")));
        assert_eq!(next_due(&s, ms(NOW)), None);
        let s = once("Asia/Jakarta", "2027-03-01T03:00");
        assert_eq!(next_due(&s, ms(NOW)), Some(ms("2027-02-28T20:00Z")));
        assert_eq!(latest_due(&s, 0, ms(NOW)), None);
    }

    #[test]
    fn weekdays_skip_the_weekend() {
        let s = weekly("Asia/Jakarta", &WORKDAYS, &["07:00"]);
        let saturday_noon = ms("2027-01-02T05:00Z");
        assert_eq!(next_due(&s, saturday_noon), Some(ms("2027-01-04T00:00Z")));
        assert_eq!(latest_due(&s, 0, saturday_noon), Some(ms("2027-01-01T00:00Z")));
        // One day a week: the one before and the one after are both a week away.
        let s = weekly("Asia/Jakarta", &[Day::Sat], &["13:00"]);
        assert_eq!(latest_due(&s, 0, saturday_noon), Some(ms("2026-12-26T06:00Z")));
        assert_eq!(next_due(&s, ms("2027-01-02T06:00Z")), Some(ms("2027-01-09T06:00Z")));
    }

    #[test]
    fn a_time_that_does_not_exist_shifts() {
        let s = weekly("Europe/Berlin", &[Day::Sun], &["02:30"]);
        let shifted = ms("2027-03-28T01:30Z");
        assert_eq!(next_due(&s, ms("2027-03-27T12:00Z")), Some(shifted));
        assert_eq!(latest_due(&s, 0, ms("2027-03-28T12:00Z")), Some(shifted));
    }

    #[test]
    fn a_time_that_comes_twice_runs_once() {
        let s = weekly("Europe/Berlin", &[Day::Sun], &["02:30"]);
        let first = ms("2027-10-31T00:30Z");
        assert_eq!(next_due(&s, ms("2027-10-30T12:00Z")), Some(first));
        assert_eq!(next_due(&s, first), Some(ms("2027-11-07T01:30Z")));
        assert_eq!(latest_due(&s, first, ms("2027-10-31T23:00Z")), None);
    }

    #[test]
    fn a_clock_change_does_not_shift_the_days_after_it() {
        let s = weekly("Europe/Berlin", &WEEK, &["07:00"]);
        for days in [
            ["2027-03-27T06:00Z", "2027-03-28T05:00Z", "2027-03-29T05:00Z"],
            ["2027-10-30T05:00Z", "2027-10-31T06:00Z", "2027-11-01T06:00Z"],
        ] {
            assert_eq!(next_due(&s, ms(days[0])), Some(ms(days[1])));
            assert_eq!(next_due(&s, ms(days[1])), Some(ms(days[2])));
        }
        // The shifted 02:30 comes after 03:00 of that day, and is 02:30 again the next.
        let s = weekly("Europe/Berlin", &WEEK, &["02:30", "03:00"]);
        let at = ["2027-03-28T01:00Z", "2027-03-28T01:30Z", "2027-03-29T00:30Z"].map(ms);
        assert_eq!(next_due(&s, ms("2027-03-27T12:00Z")), Some(at[0]));
        assert_eq!(next_due(&s, at[0]), Some(at[1]));
        assert_eq!(next_due(&s, at[1]), Some(at[2]));
        assert_eq!(latest_due(&s, 0, at[1]), Some(at[1]));
    }

    #[test]
    fn the_zone_is_the_schedules_not_the_computers() {
        let s = jakarta();
        assert_eq!(next_due(&s, ms(NOW)), Some(ms("2026-12-30T20:00Z")));
        assert!(!same_day(&s, ms("2026-12-30T16:59Z"), ms("2026-12-30T17:00Z")));
        assert!(same_day(&s, ms("2026-12-30T17:00Z"), ms("2026-12-31T16:59Z")));
    }

    #[test]
    fn the_next_run_in_words() {
        let s = jakarta();
        let text = |now: i64| next_text(&s, 0, now, true);
        assert_eq!(text(ms(NOW)), "Next run in 5 hours 23 minutes: tomorrow at 03:00, Jakarta time.");
        assert_eq!(next_text(&s, 0, ms(NOW), false), "Next run in 5 hours 23 minutes: tomorrow");
        let due = ms("2026-12-30T20:00Z");
        for (before, left) in [
            (23 * 60_000, "23 minutes"),
            (2 * 3_600_000, "2 hours"),
            (3_600_000 + 60_000, "1 hour 1 minute"),
            (119_999, "1 minute"),
            (59_999, "less than a minute"),
        ] {
            let got = next_text(&s, 0, due - before, false);
            assert!(got.starts_with(&format!("Next run in {left}: ")), "{got}");
        }
        assert_eq!(next_text(&s, 0, ms("2026-12-30T19:37Z"), false), "Next run in 23 minutes: today");
        for (at, want) in [
            ("2026-12-31T21:37", "Next run in 1 day: tomorrow"),
            ("2026-12-31T22:00", "Next run in 1 day: tomorrow"),
            ("2027-01-03T02:37", "Next run in 3 days 5 hours: Sun 3 Jan"),
            ("2027-01-04T03:00", "Next run in 4 days 5 hours: Mon 4 Jan"),
        ] {
            assert_eq!(next_text(&once("Asia/Jakarta", at), 0, ms(NOW), false), want);
        }
        let s = weekly("America/New_York", &WEEK, &["03:00"]);
        let want = "Next run in 17 hours 23 minutes: tomorrow at 03:00, New York time.";
        assert_eq!(next_text(&s, 0, ms(NOW), true), want);
        let s = weekly("UTC", &WEEK, &["03:00"]);
        assert_eq!(next_text(&s, 0, ms(NOW), true), "Next run in 12 hours 23 minutes: tomorrow at 03:00, UTC.");
        // No city in this one, and "GMT+7 time" would be the wrong way round.
        let s = weekly("Etc/GMT+7", &WEEK, &["03:00"]);
        assert!(next_text(&s, 0, ms(NOW), true).ends_with(" at 03:00, Etc/GMT+7."));
    }

    #[test]
    fn without_a_next_run_it_says_why() {
        const OFF: &str = "Switched off, so there is no next run.";
        const DONE: &str = "Done, no more runs.";
        let off = Schedule { on: false, ..jakarta() };
        assert_eq!(next_text(&off, 0, ms(NOW), true), OFF);
        assert_eq!(next_text(&off, ms("2026-12-29T20:00Z"), ms(NOW), false), OFF);

        let s = once("Asia/Jakarta", "2026-12-30T03:00");
        let handled = ms("2026-12-29T20:00Z");
        assert_eq!(next_text(&s, handled, ms(NOW), true), DONE);
        assert_eq!(next_text(&Schedule { on: false, ..s.clone() }, handled, ms(NOW), true), DONE);
        // Its time is past without a run: switched on after it, say.
        assert_eq!(next_text(&s, 0, ms(NOW), true), DONE);
        assert_eq!(next_text(&Schedule { on: false, ..s }, 0, ms(NOW), true), OFF);
        // Moved to a later day after it ran.
        let s = once("Asia/Jakarta", "2026-12-31T03:00");
        assert!(next_text(&s, handled, ms(NOW), true).starts_with("Next run in "));
    }

    #[test]
    fn when_it_runs_in_words() {
        let text = |days: &[Day], times: &[&str]| when_text(&weekly("Asia/Jakarta", days, times));
        assert_eq!(text(&WEEK, &["03:00"]), "Every day at 03:00, Jakarta time");
        assert_eq!(text(&WORKDAYS, &["07:00"]), "Mon–Fri at 07:00, Jakarta time");
        assert_eq!(text(&[Day::Mon, Day::Wed], &["07:00", "12:00"]), "Mon, Wed at 07:00, 12:00, Jakarta time");
        let hourly: Vec<String> = (0..24).map(|h| format!("{h:02}:00")).collect();
        let hourly: Vec<&str> = hourly.iter().map(String::as_str).collect();
        assert_eq!(text(&WEEK, &hourly), "Every day, 24 times from 00:00 to 23:00, Jakarta time");
        assert_eq!(text(&WEEK, &hourly[..4]), "Every day at 00:00, 01:00, 02:00, 03:00, Jakarta time");
        assert_eq!(text(&WEEK, &hourly[..5]), "Every day, 5 times from 00:00 to 04:00, Jakarta time");
        let days = [Day::Mon, Day::Tue, Day::Wed, Day::Fri];
        assert_eq!(text(&days, &["07:00"]), "Mon–Wed, Fri at 07:00, Jakarta time");
        assert_eq!(text(&[Day::Sat, Day::Sun], &["07:00"]), "Sat, Sun at 07:00, Jakarta time");
        // A file edited by hand keeps its own order.
        assert_eq!(text(&[Day::Sun, Day::Sat], &["12:00", "07:00"]), "Sat, Sun at 07:00, 12:00, Jakarta time");
        assert_eq!(when_text(&once("Asia/Jakarta", "2027-01-04T03:00")), "Once on Mon 4 Jan at 03:00, Jakarta time");
    }

    #[test]
    fn the_last_run_in_words() {
        let s = jakarta();
        let run = |started: &str, outcome: Option<Outcome>| Run { started: ms(started), outcome, ..Run::default() };
        let text = |r: &Run| last_text(&s, Some(r), ms(NOW));
        let (at_3, at_7) = ("2026-12-29T20:00Z", "2026-12-30T00:00Z");
        assert_eq!(last_text(&s, None, ms(NOW)), "No runs yet");
        assert_eq!(text(&run(at_3, None)), "Last run: running since 03:00");
        assert_eq!(text(&run(at_7, Some(Outcome::Finished))), "Last run: finished, today at 07:00");
        let asked = Run { open: true, ..run(at_7, Some(Outcome::Asked)) };
        assert_eq!(text(&asked), "Last run: needs you, today at 07:00");
        assert_eq!(text(&Run { open: false, ..asked }), "Last run: asked you, today at 07:00");
        assert_eq!(text(&Run { blocked: true, ..run(at_7, None) }), "Last run: needs you, today at 07:00");
        let done = Run { blocked: true, ..run(at_7, Some(Outcome::Finished)) };
        assert_eq!(text(&done), "Last run: finished, today at 07:00", "the outcome counts");
        assert_eq!(text(&run(at_3, Some(Outcome::Stopped))), "Last run: ended by you, today at 03:00");
        let why = |outcome, reason: &str| Run { reason: Some(reason.into()), ..run(at_3, Some(outcome)) };
        assert_eq!(text(&why(Outcome::Failed, "model not found")), "Last run: failed, today at 03:00: model not found");
        assert_eq!(
            text(&why(Outcome::Skipped, "computer or agent was off until 03:41")),
            "Last run: skipped, computer or agent was off until 03:41"
        );
        assert_eq!(text(&run(at_3, Some(Outcome::Failed))), "Last run: failed, today at 03:00");
        assert_eq!(text(&run(at_3, Some(Outcome::Skipped))), "Last run: skipped, today at 03:00");
        // Another day, in the schedule's zone.
        let monday = "2027-01-03T20:00Z";
        let later = |r: &Run| last_text(&s, Some(r), ms("2027-01-05T00:00Z"));
        assert_eq!(later(&run(monday, None)), "Last run: running since Mon 4 Jan at 03:00");
        assert_eq!(later(&run(monday, Some(Outcome::Finished))), "Last run: finished, Mon 4 Jan at 03:00");
    }

    #[test]
    fn a_line_of_the_list_of_runs() {
        let s = jakarta();
        let run = |outcome, reason: Option<&str>| {
            let (started, due) = (ms("2027-01-03T20:41Z"), Some(ms("2027-01-03T20:00Z")));
            run_text(&s, &Run { started, due, outcome, reason: reason.map(Into::into), ..Run::default() }, ms("2027-01-05T00:00Z"))
        };
        assert_eq!(run(Some(Outcome::Finished), None), "Finished, Mon 4 Jan at 03:41");
        assert_eq!(run(Some(Outcome::Failed), Some("model not found")), "Failed, Mon 4 Jan at 03:41: model not found");
        // Without the day, two of these would read the same.
        let skipped = run(Some(Outcome::Skipped), Some("the previous run was still going"));
        assert_eq!(skipped, "Skipped, Mon 4 Jan at 03:00: the previous run was still going");
        assert_eq!(run(None, None), "Running since Mon 4 Jan at 03:41");
        assert_eq!(run(Some(Outcome::Asked), None), "Asked you, Mon 4 Jan at 03:41");
        let waits = Run { started: ms("2027-01-03T20:41Z"), outcome: Some(Outcome::Asked), open: true, ..Run::default() };
        assert_eq!(run_text(&s, &waits, ms("2027-01-05T00:00Z")), "Needs you, Mon 4 Jan at 03:41");
        let page = format!("API Error: 529\n\r\n  {{\"type\":\t\"error\"}}\n{}", "é".repeat(700));
        let line = run(Some(Outcome::Failed), Some(&page));
        let start = "Failed, Mon 4 Jan at 03:41: API Error: 529 {\"type\": \"error\"} éé";
        assert!(line.starts_with(start) && line.ends_with('é'), "{line}");
        assert_eq!(line.chars().count(), "Failed, Mon 4 Jan at 03:41: ".len() + 600);
    }

    #[test]
    fn how_late_it_may_start() {
        let text = |run, minutes| late_text(Late { run, minutes });
        assert_eq!(text(true, 30), "Starts up to 30 minutes late");
        assert_eq!(text(true, 1), "Starts up to 1 minute late");
        assert_eq!(text(true, 1440), "Starts up to 1 day late");
        assert_eq!(text(false, 30), "Never starts late");
    }

    #[test]
    fn what_does_not_parse_never_panics() {
        for s in [
            weekly("Mars/Base", &WEEK, &["03:00"]),
            weekly("Asia/Jakarta", &WEEK, &["25:00"]),
            weekly("Asia/Jakarta", &[], &[]),
            once("Asia/Jakarta", "2027-02-30T03:00"),
        ] {
            assert_eq!((latest_due(&s, 0, ms(NOW)), next_due(&s, ms(NOW))), (None, None), "{s:?}");
            next_text(&s, 0, ms(NOW), true);
            when_text(&s);
            last_text(&s, Some(&Run::default()), ms(NOW));
            run_text(&s, &Run::default(), ms(NOW));
        }
        let s = jakarta();
        assert_eq!(next_due(&s, i64::MAX), None);
        assert!(!same_day(&s, i64::MIN, i64::MIN));
        last_text(&s, Some(&Run { started: i64::MAX, ..Run::default() }), ms(NOW));
    }
}
