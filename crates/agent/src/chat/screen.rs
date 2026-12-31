//! Claude's screen with subagents: reading the list under the input box, going
//! back to the main session before a key is pressed, and typing to one subagent.
//! Seen on Claude Code 2.1.354, see
//! `docs/superpowers/specs/2026-12-30-subagent-chats-design.md`.

use super::rewind::{Tui, DRAFT, POLL, STEP_WAIT};
use super::tmux_io::PASTE_PAUSE;
use std::time::Duration;
use tokio::time::Instant;

pub const NOT_HOME: &str = "Claude's screen shows a subagent. Go back to the main session in Terminal first";
pub const UNREADABLE: &str = "Claude's screen could not be read. Try again or use Terminal";
/// How long the list must stay as it is once it changed in another way than the
/// key does. Longer than Claude takes to draw, so the key's own effect is in it.
const SETTLE: Duration = Duration::from_secs(1);
/// How long the screen may go on changing after one key.
const RESTLESS: Duration = Duration::from_secs(3);
/// shortcut: a row further down than this is not reached, raise it when somebody runs that many subagents.
const KEYS_MAX: usize = 100;
/// How many rows are opened to find one subagent.
const TRIES: usize = 8;

/// What Claude shows in the box of a subagent while nothing is typed there.
const PLACEHOLDER: &str = "Message @";

/// The list under the input box. `rows` are the visible ones, `main` with them;
/// `cursor` (`❯`) and `shown` (`●`) count from the top of the whole list, with
/// `main` as 0. The rows scroll, `main` always stays on top.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct List {
    pub cursor: Option<usize>,
    pub shown: Option<usize>,
    pub rows: usize,
    pub above: usize,
    pub below: usize,
}

impl List {
    /// How many rows there are, `main` with them.
    fn total(&self) -> usize {
        self.above + self.rows + self.below
    }
}

/// The line with the input box's lower border: the last one of nothing else.
fn lower_border(lines: &[&str]) -> Option<usize> {
    lines.iter().rposition(|l| !l.trim().is_empty() && l.trim().chars().all(|c| c == '─'))
}

/// The line with the input box's `❯`. It has a border right above it too, so a
/// `❯` of the conversation is none.
fn input_box(lines: &[&str]) -> Option<usize> {
    let top = lines[..lower_border(lines)?].iter().rposition(|l| l.starts_with('❯'))?;
    (top > 0 && lines[top - 1].trim_end().ends_with('─')).then_some(top)
}

/// One row, `❯ ● main`: whether the cursor is on it, whether it is on screen, and
/// the rest. A `●` at the edge of the screen is the conversation's.
fn row(line: &str) -> Option<(bool, bool, &str)> {
    let cursor = line.starts_with('❯');
    let l = line.strip_prefix(['❯', ' '])?.trim_start();
    Some((cursor, l.starts_with('●'), l.strip_prefix(['●', '◯'])?.trim()))
}

/// The number in `↑ 2 more` or `↓ 2 more` at the end of a line.
fn more(line: &str, arrow: &str) -> Option<usize> {
    line.rsplit_once(arrow)?.1.trim().strip_suffix(" more")?.parse().ok()
}

/// A line that can be part of the list: a row, `↓ 2 more` or a blank one.
fn in_list(line: &str) -> bool {
    line.trim().is_empty() || row(line).is_some() || more(line, "↓").is_some()
}

/// How many lines at the end of the screen look like the list's.
fn rows_at_end(lines: &[&str]) -> usize {
    lines.iter().rev().filter(|l| !l.trim().is_empty()).take_while(|l| in_list(l)).count()
}

/// The list and the line it starts on. The box can be cut off in a short pane:
/// its lower border is enough. The last `main` counts, a status line above the
/// list can read the same, and it stands alone, unlike a kind of agent called that.
/// With rows of another list below it, it is that status line.
fn find(lines: &[&str]) -> Option<(usize, List)> {
    let low = lower_border(lines)?;
    let is_main = |l: &str| row(l).and_then(|(.., name)| name.strip_prefix("main")).is_some_and(|rest| rest.is_empty() || more(rest, "↑").is_some());
    let start = (low + 1..lines.len()).rfind(|&i| is_main(lines[i]))?;
    let rows: Vec<_> = lines[start..].iter().map_while(|l| row(l)).collect();
    let above = more(lines[start], "↑").unwrap_or(0);
    let below = lines.get(start + rows.len()).and_then(|l| more(l, "↓")).unwrap_or(0);
    if rows_at_end(&lines[start + rows.len() + usize::from(below > 0)..]) >= 2 {
        return None;
    }
    let place = |i: usize| if i == 0 { 0 } else { i + above };
    let cursor = rows.iter().position(|r| r.0).map(place);
    let shown = rows.iter().position(|r| r.1).map(place);
    Some((start, List { cursor, shown, rows: rows.len(), above, below }))
}

pub fn list(screen: &str) -> Option<List> {
    find(&screen.lines().collect::<Vec<_>>()).map(|(_, l)| l)
}

/// The screen's lines without the list, which is always the last thing on it: a
/// `● main` with the mode line below it is a status line.
pub fn above_list(screen: &str) -> Vec<&str> {
    let mut lines: Vec<&str> = screen.lines().collect();
    if let Some((start, _)) = find(&lines).filter(|&(start, _)| lines[start..].iter().all(|l| in_list(l))) {
        lines.truncate(start);
    }
    lines
}

/// The name on the input box's upper border: the subagent's description, or on
/// the main screen what `/rename` called the session.
pub fn border(screen: &str) -> Option<String> {
    let lines: Vec<&str> = screen.lines().collect();
    let top = input_box(&lines)?;
    let name = lines[top - 1].trim().trim_matches('─').trim();
    (!name.is_empty()).then(|| name.to_string())
}

/// How a name on the border fits a subagent's description.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Fit {
    No,
    /// Only its start is there: a narrow pane cuts it with `…`.
    Cut,
    Full,
}

pub fn fits(border: &str, title: &str) -> Fit {
    let title = title.trim();
    if border == title {
        return Fit::Full;
    }
    match border.strip_suffix('…').map(str::trim_end) {
        Some(cut) if !cut.is_empty() && title.starts_with(cut) => Fit::Cut,
        _ => Fit::No,
    }
}

/// What the input box's upper border `line` says: whether text is hidden above it (`↑ 3 more`), and a name. A long name
/// leaves no `─` before it.
pub(super) fn on_border(line: &str) -> Option<(bool, &str)> {
    let text = line.trim_end().strip_suffix('─')?.trim_matches(['─', ' ']);
    Some(match text.strip_prefix("↑ ").and_then(|t| t.split_once(" more")) {
        Some((_, name)) => (true, name.trim_matches(['─', ' '])),
        None => (false, text),
    })
}

/// Whether a subagent may be on a screen without a list, in a session that can be called what `own` says. Claude gives the box and what is below
/// it half the pane, and cuts it from the end: the list goes first, then the box's lower border, then its text. The upper
/// border stays, with what the subagent is called: its description, `@` and a name, or while an earlier prompt is in the
/// box nothing but `History 1/1`. So whatever is not the session's own name counts.
fn may_hide_subagent(screen: &str, own: &[String]) -> bool {
    let lines: Vec<&str> = screen.lines().collect();
    // The screen has a space more after some emoji.
    let squash = |s: &str| s.split_whitespace().collect::<String>();
    let is_own = |name: &str| own.iter().any(|own| fits(&squash(name), &squash(own)) != Fit::No);
    // What is typed can look like a border, but stands after `❯` or two spaces.
    let borders = lines.iter().enumerate().rev().filter(|(_, l)| !l.starts_with('❯') && !l.starts_with("  ")).filter_map(|(i, l)| Some((i, on_border(l)?.1)));
    // The box has two borders: with two that name nobody, a line above them is the conversation's.
    match borders.take(2).find(|(_, name)| !name.is_empty()) {
        // With less than half the pane nothing is cut: a list would be there.
        Some((top, name)) => lines.len() - top + 1 >= lines.len() / 2 && !is_own(name),
        // Three lines have no room even for the border.
        None => lines.len() <= 3,
    }
}

/// The first line of what is in the box: typed text, or what Claude shows while it is empty.
fn in_box(screen: &str) -> Option<&str> {
    let lines: Vec<&str> = screen.lines().collect();
    input_box(&lines).map(|top| lines[top].trim_start_matches('❯').trim())
}

/// The box writes to a subagent and is empty.
fn empty_for_subagent(screen: &str) -> bool {
    in_box(screen).is_some_and(|t| t.starts_with(PLACEHOLDER))
}

/// The main session is on screen and takes keys. A dialog that is already open
/// counts as home, as without subagents: Esc then closes what the user sees, also
/// with a subagent behind it. The end of a list without its box is not home: the
/// pane is too short to say who is on screen. Below the box's lower border such a
/// line is the user's own status line, unless the screen ends with two or more:
/// that is a list with something new in it.
pub fn at_home(screen: &str) -> bool {
    match list(screen) {
        Some(l) => l.cursor.is_none() && l.shown == Some(0),
        None => {
            let lines: Vec<&str> = screen.lines().collect();
            !empty_for_subagent(screen) && rows_at_end(&lines) <= usize::from(lower_border(&lines).is_some())
        }
    }
}

/// Presses `key` on the screen that showed `was` and waits for its effect. A row
/// that leaves moves the cursor too, and taking that for the effect would make the
/// next key one too many: Enter could then land in a subagent's input box. So
/// after any other change it waits until the list has settled. `None` when nothing
/// changed: a second press could land somewhere else, as Up does in the input box,
/// where it brings back an old prompt.
async fn step(tui: &impl Tui, was: List, key: &str) -> Option<()> {
    let state = |l: List| (l.cursor, l.shown, l.total());
    let (cursor, shown) = match (key, was.cursor) {
        ("Enter", c) => (c, c),
        ("Up", c) => (c.and_then(|c| c.checked_sub(1)), was.shown),
        (_, c) => (Some(c.map_or(0, |c| c + 1)), was.shown),
    };
    // `●` can scroll out of view or into it on the way. Enter's is on the cursor's row, always in view.
    let on_way = |now: Option<usize>| key != "Enter" && (now.is_none() || shown.is_none());
    let done = |l: List| (l.cursor, l.total()) == (cursor, was.total()) && (l.shown == shown || on_way(l.shown));
    tui.press(key).await.ok()?;
    let start = Instant::now();
    let (mut last, mut since) = (Some(state(was)), None);
    loop {
        if let Ok(s) = tui.screen().await {
            let now = list(&s);
            if since.is_none() && now.is_some_and(done) {
                return Some(());
            }
            let now = now.map(state);
            if now != last {
                (last, since) = (now, Some(Instant::now()));
            }
        }
        if since.is_some_and(|t| t.elapsed() >= SETTLE) {
            return Some(());
        }
        if start.elapsed() >= if since.is_some() { RESTLESS } else { STEP_WAIT } {
            return None;
        }
        tokio::time::sleep(POLL).await;
    }
}

/// Brings the main session back on screen and the cursor into its input box,
/// whoever left it otherwise. At home already it presses nothing, and neither
/// on a screen that it cannot read.
pub async fn home(tui: &impl Tui) -> Result<(), String> {
    back(tui, false).await
}

/// `home`; `seen` when the list was on screen before.
async fn back(tui: &impl Tui, mut seen: bool) -> Result<(), String> {
    // The name on the border while a subagent was on screen; empty when the pane was too short to show it.
    let mut subagent = None;
    for _ in 0..KEYS_MAX {
        let screen = tui.screen().await.map_err(|_| UNREADABLE)?;
        let Some(l) = list(&screen) else {
            // A dialog that opened meanwhile hides the list, and maybe a subagent behind it. Only a box that is not a subagent's is home.
            let mains = in_box(&screen).is_some() && subagent.is_none_or(|name: Option<String>| name.is_some() && border(&screen) != name);
            let home = at_home(&screen) && (!seen || mains) && !tui.own_names().await.is_some_and(|own| may_hide_subagent(&screen, &own));
            return if home { Ok(()) } else { Err(NOT_HOME.into()) };
        };
        if at_home(&screen) {
            return Ok(());
        }
        seen = true;
        if l.shown != Some(0) {
            subagent = Some(border(&screen));
        }
        let key = match l.cursor {
            None => "Down",
            Some(0) if l.shown != Some(0) => "Enter",
            Some(_) => "Up",
        };
        if step(tui, l, key).await.is_none() {
            break;
        }
    }
    Err(NOT_HOME.into())
}

/// Opens row `to` of the list and returns the screen it then shows; the present
/// one when the list has no such row any more.
async fn open(tui: &impl Tui, to: usize) -> Option<String> {
    for _ in 0..KEYS_MAX {
        let screen = tui.screen().await.ok()?;
        let l = list(&screen)?;
        if to >= l.total() {
            return Some(screen);
        }
        let key = match l.cursor {
            Some(c) if c == to => "Enter",
            Some(c) if c > to => "Up",
            _ => "Down",
        };
        step(tui, l, key).await?;
        if key == "Enter" {
            return tui.screen().await.ok();
        }
    }
    None
}

/// Types `text` to the subagent called `title` and goes home again. A row does
/// not say whose it is, so the one at `guess` is opened first, then others, until
/// the border names it; `cut_ok` lets a cut name count. `Ok(false)`: nothing was
/// sent, the main session should pass it on.
pub async fn type_to(tui: &impl Tui, guess: usize, title: &str, cut_ok: bool, text: &str) -> Result<bool, String> {
    home(tui).await?;
    // It would move along to the subagent and join the message.
    if tui.input().await.is_some_and(|t| !t.is_empty()) {
        return Err(DRAFT.into());
    }
    let Some(l) = list(&tui.screen().await.map_err(|_| UNREADABLE)?) else { return Ok(false) };
    let end = l.total();
    let on_screen = |s: &str| {
        let named = border(s).map_or(Fit::No, |b| fits(&b, title));
        // The main session can have the same name.
        list(s).is_some_and(|l| l.shown != Some(0)) && (named == Fit::Full || cut_ok && named == Fit::Cut)
    };
    let mut found = false;
    for row in (guess.max(1)..end).chain((1..guess.min(end)).rev()).take(TRIES) {
        let Some(s) = open(tui, row).await else { break };
        if on_screen(&s) {
            found = empty_for_subagent(&s);
            break;
        }
    }
    let mut sent = Ok(false);
    if found {
        let pasted = tui.paste(text).await;
        tokio::time::sleep(PASTE_PAUSE).await;
        // Someone in the Terminal can have opened another one. A paste that arrived took the cursor to the box and is in it.
        let arrived = |s: String| on_screen(&s) && list(&s).is_some_and(|l| l.cursor.is_none()) && !empty_for_subagent(&s) && in_box(&s) != Some("");
        if pasted.is_ok() && tui.screen().await.is_ok_and(arrived) {
            sent = tui.press("Enter").await.map(|()| true);
        }
        if sent != Ok(true) {
            tui.clear(text).await;
            // Until Claude has redrawn the box, the next send would take the text for somebody's draft.
            let deadline = Instant::now() + STEP_WAIT;
            while tui.input().await.is_some_and(|t| !t.is_empty()) && Instant::now() < deadline {
                tokio::time::sleep(POLL).await;
            }
        }
    }
    match (sent, back(tui, true).await) {
        (Ok(false), Err(e)) => Err(e),
        // Sent is sent, and the next key goes home first anyway.
        (sent, _) => sent,
    }
}

#[cfg(test)]
pub(super) mod tests {
    use super::*;
    use crate::chat::tmux_io::input_text;
    use std::sync::Mutex;

    const MAIN: &str = include_str!("testdata/agents/main.txt");
    const HOME: &str = include_str!("testdata/agents/home.txt");
    const LIST_ON_MAIN: &str = include_str!("testdata/agents/list-on-main.txt");
    const LIST_SCROLLED: &str = include_str!("testdata/agents/list-scrolled.txt");
    const BACK_IN_LIST: &str = include_str!("testdata/agents/back-in-list.txt");
    const OPEN: &str = include_str!("testdata/agents/open.txt");
    const QUEUED: &str = include_str!("testdata/agents/queued.txt");
    const NARROW: &str = include_str!("testdata/agents/narrow.txt");
    const NARROW_OPEN: &str = include_str!("testdata/agents/narrow-open.txt");
    const NESTED: &str = include_str!("testdata/agents/nested.txt");
    const STOPPED: &str = include_str!("testdata/agents/stopped.txt");
    /// Real screens of small panes and long drafts, each after a line `=== who size`.
    const CLIPPED: &str = include_str!("testdata/agents/clipped.txt");

    #[test]
    fn the_list_is_read_by_place_also_scrolled_and_narrow() {
        let at = |s| {
            let l = list(s).unwrap();
            (l.cursor, l.shown, l.rows, l.above, l.below)
        };
        assert_eq!(at(MAIN), (None, Some(0), 6, 0, 2));
        assert_eq!(at(LIST_ON_MAIN), (Some(0), Some(0), 6, 0, 2));
        assert_eq!(at(LIST_SCROLLED), (Some(7), Some(0), 6, 2, 0));
        assert_eq!(at(OPEN), (Some(7), Some(7), 6, 2, 0));
        assert_eq!(at(QUEUED), (None, Some(7), 6, 2, 0));
        assert_eq!(at(NARROW_OPEN), (Some(2), Some(2), 3, 0, 0));
        assert_eq!(list("❯ hi\n  ● main\nsome reply"), None, "text of the conversation is no list");
    }
    #[test]
    fn the_border_names_who_gets_the_text() {
        assert_eq!(border(OPEN).as_deref(), Some("Golf"));
        assert_eq!(border(MAIN).as_deref(), Some("my-session"));
        assert_eq!(border(NESTED), None);
        let cut = border(NARROW_OPEN).unwrap();
        assert_eq!(cut, "Beta loop with quite a long descriptive n…");
        assert!(matches!(fits(&cut, "Beta loop with quite a long descriptive name"), Fit::Cut));
        assert!(matches!(fits("Golf", "Golf"), Fit::Full));
        assert!(matches!(fits("Golf", "Golf 2"), Fit::No));
        assert!(matches!(fits("…", "Golf"), Fit::No), "nothing left of the name");
    }
    #[test]
    fn home_is_main_on_screen_with_the_cursor_in_the_box() {
        for s in [MAIN, HOME, NARROW, NESTED, STOPPED] {
            assert!(at_home(s), "{s}");
        }
        for s in [LIST_ON_MAIN, LIST_SCROLLED, BACK_IN_LIST, OPEN, QUEUED, NARROW_OPEN] {
            assert!(!at_home(s), "{s}");
        }
        assert!(!at_home("── Golf ─\n❯ Message @general-purpose…\n─────"), "a subagent on screen without its list");
        for s in ["", " Switch model?\n ❯ 1. Yes\n   2. No\n", "❯ Message @bob\n\n● Done.\n─────\n❯ \n─────\n  ⏵⏵ auto mode on"] {
            assert!(at_home(s), "no list and no box that writes to a subagent: {s}");
        }
        for status in ["  ● my-project", "  ◯ my-project", "  ● my-project  ↓ 2 more"] {
            let s = format!("─────\n❯ \n─────\n  ⏵⏵ auto mode on\n{status}\n");
            assert!(at_home(&s), "a status line of the user's own: {s}");
        }
        // A list that is not understood, with a draft in the subagent's box, which hides whose box it is.
        for s in [OPEN, QUEUED, NARROW_OPEN] {
            let changed = |l: &'static str| match l {
                l if in_box(s) == Some(l.trim_start_matches('❯').trim()) => "❯ half a thought",
                l if l.starts_with("  ◯ main") => "  ◯ main  1 queued",
                l => l,
            };
            let s = s.lines().map(changed).collect::<Vec<&str>>().join("\n");
            assert!(list(&s).is_none() && in_box(&s) == Some("half a thought"), "{s}");
            assert!(!at_home(&s), "{s}");
        }
    }
    #[test]
    fn a_list_that_does_not_start_with_main_is_not_home_whatever_its_rows_are_called() {
        for s in [MAIN, HOME, NARROW, NESTED, STOPPED, LIST_ON_MAIN, LIST_SCROLLED, BACK_IN_LIST, OPEN, QUEUED, NARROW_OPEN] {
            let renamed = |l: &str| match l {
                l if in_box(s) == Some(l.trim_start_matches('❯').trim()) => "❯ half a thought".to_string(),
                l => l.replace("◯ main", "◯ this session").replace("● main", "● this session"),
            };
            let s = s.lines().map(renamed).collect::<Vec<String>>().join("\n");
            // A status line of the user's own that reads like the row that is missing does not help.
            for s in [with_status(&s, "  ● main"), with_status(&s, "  ● main ↑2"), s] {
                assert!(!at_home(&s) && list(&s).is_none(), "{s}");
            }
        }
    }

    #[test]
    fn a_pane_too_short_for_the_box_is_not_home_with_a_subagent_on_screen() {
        let last = |s: &str, n: usize| {
            let lines: Vec<&str> = s.lines().collect();
            lines[lines.len() - n..].join("\n")
        };
        for s in [LIST_ON_MAIN, LIST_SCROLLED, BACK_IN_LIST, OPEN, QUEUED, NARROW_OPEN] {
            for n in 1..=s.lines().count() {
                assert!(!at_home(&last(s, n)), "the last {n} lines:\n{}", last(s, n));
            }
        }
        for s in [MAIN, HOME, NARROW, NESTED, STOPPED] {
            let border = s.lines().rev().position(|l| l.starts_with('─')).unwrap() + 1;
            for n in border..=s.lines().count() {
                assert!(at_home(&last(s, n)), "the lower border is enough, {n} lines:\n{}", last(s, n));
            }
        }
    }
    #[test]
    fn a_pane_that_cuts_off_the_list_still_tells_whose_box_it_is() {
        let screens: Vec<_> = CLIPPED.split("=== ").skip(1).map(|s| s.split_once('\n').unwrap()).collect();
        assert_eq!(screens.len(), 20);
        for (who, s) in screens {
            assert!(list(s).is_none(), "{who}");
            assert_eq!(at_home(s) && !may_hide_subagent(s, &["my own name".into()]), who.starts_with("main"), "{who}:\n{s}");
        }
        // With room for a list there would be one, so it is the main session's, whatever its box says.
        for border in ["─── History 7/7 ─────", "──────── Clip probe ─"] {
            let s = format!("{}{border}\n❯ go on\n─────────────────────\n  ⏵⏵ auto mode on\n\n", "● Done.\n".repeat(19));
            assert!(!may_hide_subagent(&s, &[]), "{s}");
        }
        // A line of the conversation can end like a border.
        assert!(!may_hide_subagent("● Done ─\n\n─────\n❯ go on\n─────\n  ⏵⏵ auto mode on\n", &[]));
        // As captured: one more space after an emoji of two characters. And what `--agent` made the session run as.
        for (name, own) in [("🚀 Ship ⚠️  fix 👩\u{200d}💻 now", vec!["🚀 Ship ⚠️ fix 👩\u{200d}💻 now".to_string()]), ("reviewer", vec!["proj-f5".into(), "reviewer".into()])] {
            let s = format!("● Done.\n● Done.\n● Done.\n\n\n──────── {name} ─\n❯ \n");
            assert!(!may_hide_subagent(&s, &own) && may_hide_subagent(&s, &own[..own.len() - 1]), "{s}");
        }
    }
    #[test]
    fn a_status_line_or_a_kind_of_agent_called_main_is_not_the_main_session() {
        let status = QUEUED.replace("\n\n  ◯ main", "\n  ● main\n\n  ◯ main");
        assert_eq!(list(&status), list(QUEUED));
        assert!(!at_home(&status));
        let kind = STOPPED.replace("  ● main", "  ◯ main").replace("  ◯ general-purpose  Alpha loop", "  ● main  Alpha loop");
        assert_eq!(list(&kind).map(|l| (l.shown, l.rows)), Some((Some(1), 3)));
        assert!(!at_home(&kind));
    }

    /// `screen` with the user's own status line right below the box, where Claude shows it.
    pub(in crate::chat) fn with_status(screen: &str, status: &str) -> String {
        let mut lines: Vec<&str> = screen.lines().collect();
        lines.insert(lower_border(&lines).unwrap() + 1, status);
        lines.join("\n")
    }
    #[test]
    fn a_status_line_with_a_branch_called_main_is_not_the_list() {
        for status in ["  ● main ↑2", "  ◯ main ↑2", "  ● main"] {
            for alone in ["─────\n❯ \n─────\n  ⏵⏵ auto mode on\n", "─────\n❯ \n─────\n"] {
                assert!(at_home(&with_status(alone, status)), "no subagents: {status}");
            }
            for s in [MAIN, HOME, NARROW, NESTED, STOPPED] {
                assert!(at_home(&with_status(s, status)), "{status}: {s}");
            }
            for s in [LIST_ON_MAIN, LIST_SCROLLED, BACK_IN_LIST, OPEN, QUEUED, NARROW_OPEN] {
                assert!(!at_home(&with_status(s, status)), "{status}: {s}");
            }
            for s in [MAIN, HOME, NARROW, NESTED, STOPPED, LIST_ON_MAIN, LIST_SCROLLED, BACK_IN_LIST, OPEN, QUEUED, NARROW_OPEN] {
                assert_eq!(list(&with_status(s, status)), list(s), "{status}: {s}");
            }
        }
    }

    /// What covers the list, and maybe the box.
    #[derive(Clone, Copy, Debug, PartialEq)]
    enum Over {
        Dialog,
        /// The list is gone, the box is not.
        NoList,
    }

    #[derive(Clone, Default)]
    struct View {
        /// The names on the border, main's first: empty unless `/rename` gave it one.
        names: Vec<String>,
        cursor: Option<usize>,
        shown: usize,
        /// Subagents scrolled away above.
        top: usize,
        /// The one input box: what is typed there moves along with the view.
        text: String,
        over: Option<Over>,
    }

    #[derive(Default)]
    struct Model {
        now: View,
        /// Earlier views, each with the moment it ended.
        past: Vec<(Instant, View)>,
        /// Each key and where the cursor was: `Enter 0` on main, `Enter box` in the input box.
        keys: Vec<String>,
        /// What was sent, and to whom.
        got: Vec<(String, String)>,
        /// So many reads of the screen fail from now on.
        unread: usize,
        leaves_at: Option<Instant>,
        left: bool,
    }

    /// Claude with the list of subagents, drawn and moved as 2.1.354 does.
    #[derive(Default)]
    struct FakeClaude {
        /// A narrow pane cuts a longer name on the border.
        cut: Option<usize>,
        /// Keys do nothing.
        dead: bool,
        /// Somebody opens this row right after the paste.
        switch: Option<usize>,
        /// A paste takes the cursor to the box, but its text does not arrive.
        lost: bool,
        /// So many reads of the screen fail right after the paste.
        blind: usize,
        /// Somebody types this as soon as a subagent is on screen.
        types: Option<&'static str>,
        /// The screen shows everything this much later.
        delay: Duration,
        /// The pane has so many lines, and cuts off what the lower half has no room for.
        height: Option<usize>,
        /// The session has started subagents, finished ones too.
        started: bool,
        /// So long after so many keys, this row leaves the list; one on screen stays until it is not.
        leaves: Option<(usize, Duration, usize)>,
        /// After so many keys this covers the list.
        covers: Option<(usize, Over)>,
        m: Mutex<Model>,
    }

    const FOUR: [&str; 4] = ["Alpha", "Bravo", "Charlie", "Delta"];
    const SEVEN: [&str; 7] = ["Alpha", "Bravo", "Charlie", "Delta", "Echo", "Foxtrot", "Golf"];
    /// Subagents in view at once.
    const VISIBLE: usize = 5;

    impl FakeClaude {
        fn new(titles: &[&str]) -> Self {
            let names: Vec<String> = std::iter::once(&"").chain(titles).map(|t| t.to_string()).collect();
            Self { started: names.len() > 1, m: Mutex::new(Model { now: View { names, ..View::default() }, ..Model::default() }), ..Self::default() }
        }
        /// Starts with `shown` on screen, the cursor on `cursor` and `text` in the box.
        fn at(self, shown: usize, cursor: Option<usize>, text: &str) -> Self {
            {
                let v = &mut self.m.lock().unwrap().now;
                (v.shown, v.cursor, v.text) = (shown, cursor, text.into());
                v.scroll();
            }
            self
        }
        /// The model at this moment: a row whose time has come is gone.
        fn model(&self) -> std::sync::MutexGuard<'_, Model> {
            let mut m = self.m.lock().unwrap();
            if let Some((keys, after, row)) = self.leaves {
                if m.leaves_at.is_none() && m.keys.len() >= keys {
                    m.leaves_at = Some(Instant::now() + after);
                }
                if m.leaves_at.is_some_and(|at| at <= Instant::now()) && !m.left && m.now.shown != row {
                    m.left = true;
                    let at = m.leaves_at.unwrap();
                    m.change(at).leave(row);
                }
            }
            m
        }
        fn draw(&self, v: &View, styled: bool) -> String {
            if v.over == Some(Over::Dialog) {
                return format!("● Working on it.\n\n{}\n Bash command\n\n Do you want to proceed?\n ❯ 1. Yes\n   2. No\n\n Esc to cancel\n", "─".repeat(60));
            }
            let name = &v.names[v.shown];
            let name = match self.cut {
                Some(n) if name.chars().count() > n => format!("{}…", name.chars().take(n).collect::<String>()),
                _ => name.clone(),
            };
            // Claude shows at least three lines of what is typed, and says how many are above them.
            let above = self.height.map_or(0, |h| v.text.lines().count().saturating_sub((h / 2).saturating_sub(5).max(3)));
            let left = if above > 0 { format!("─── ↑ {above} more ") } else { String::new() };
            let border = if name.is_empty() { format!("{left}{}", "─".repeat(60)) } else { format!("{left}{} {name} ─", "─".repeat(20)) };
            let text = match (v.text.as_str(), v.shown) {
                ("", 0) => String::new(),
                ("", _) if styled => "\x1b[2mMessage @general-purpose…\x1b[0m".into(),
                ("", _) => "Message @general-purpose…".into(),
                (t, _) => t.lines().skip(above).collect::<Vec<_>>().join("\n  "),
            };
            let sign = if above > 0 { "  " } else { "❯\u{a0}" };
            let foot = if v.cursor.is_some() { "↑/↓ to select" } else { "⏵⏵ bypass permissions on (shift+tab to cycle)" };
            let mut out = format!("● Working on it.\n\n{border}\n{sign}{text}\n{}\n  {foot}\n\n", "─".repeat(60));
            if v.names.len() == 1 || v.over == Some(Over::NoList) {
                return out;
            }
            let last = (v.top + VISIBLE).min(v.names.len() - 1);
            for i in std::iter::once(0).chain(v.top + 1..=last) {
                let (c, s) = (if v.cursor == Some(i) { '❯' } else { ' ' }, if v.shown == i { '●' } else { '◯' });
                out += &match (i, v.top) {
                    (0, 0) => format!("{c} {s} main\n"),
                    (0, n) => format!("{c} {s} main                    ↑ {n} more\n"),
                    _ => format!("{c} {s} general-purpose  Running sleep 6    30s · ↓ 23.9k tokens\n"),
                };
            }
            if last + 1 < v.names.len() {
                out += &format!("  ↓ {} more\n", v.names.len() - 1 - last);
            }
            out
        }
        /// What is on screen now, `delay` behind the model.
        fn drawn(&self, styled: bool) -> String {
            let m = self.model();
            let v = m.past.iter().find(|(end, _)| *end + self.delay > Instant::now()).map_or(&m.now, |(_, v)| v);
            let all = self.draw(v, styled);
            let Some(h) = self.height else { return all };
            // Below the conversation's one line come a blank one, the box and the list.
            let low: Vec<&str> = all.lines().skip(1).take(h / 2).collect();
            "● Working on it.\n".repeat(h - low.len()) + &low.join("\n") + "\n"
        }
        /// The main session is on screen with the cursor in the box, whatever is drawn yet.
        fn is_home(&self) -> bool {
            let m = self.model();
            (m.now.shown, m.now.cursor, m.now.over) == (0, None, None)
        }
        fn keys(&self) -> Vec<String> {
            self.m.lock().unwrap().keys.clone()
        }
        fn text(&self) -> String {
            self.m.lock().unwrap().now.text.clone()
        }
        fn got(&self) -> Vec<(String, String)> {
            self.m.lock().unwrap().got.clone()
        }
        fn pressed(&self, key: &str) -> bool {
            self.keys().iter().any(|k| k == key)
        }
    }

    /// Runs `type_to` on a Claude with the subagents `titles`: what it answers, the keys, and what is on screen before
    /// each of them and at the end, plain and styled.
    pub(in crate::chat) async fn recorded(titles: &[&str], guess: usize, title: &str) -> (Result<bool, String>, Vec<String>, Vec<[String; 2]>) {
        let c = FakeClaude::new(titles);
        let r = type_to(&c, guess, title, false, "hello").await;
        let keys = c.keys().iter().map(|k| k.split(' ').next().unwrap().to_string()).collect();
        let m = c.model();
        (r, keys, m.past.iter().map(|(_, v)| v).chain([&m.now]).map(|v| [c.draw(v, false), c.draw(v, true)]).collect())
    }

    impl Model {
        /// The view to change; the one before it ended at `at`.
        fn change(&mut self, at: Instant) -> &mut View {
            self.past.push((at, self.now.clone()));
            &mut self.now
        }
    }

    impl View {
        fn scroll(&mut self) {
            if let Some(c) = self.cursor.filter(|&c| c > 0) {
                self.top = self.top.clamp(c.saturating_sub(VISIBLE), c - 1);
            }
            self.top = self.top.min((self.names.len() - 1).saturating_sub(VISIBLE));
        }
        /// The rows below move up, and the cursor and `●` with them.
        fn leave(&mut self, row: usize) {
            self.names.remove(row);
            self.shown -= usize::from(self.shown > row);
            self.cursor = self.cursor.map(|c| (c - usize::from(c > row)).min(self.names.len() - 1));
            self.scroll();
        }
    }

    impl Tui for FakeClaude {
        async fn screen(&self) -> Result<String, String> {
            tokio::time::sleep(Duration::from_millis(3)).await; // what a tmux call takes
            {
                let mut m = self.m.lock().unwrap();
                if m.unread > 0 {
                    m.unread -= 1;
                    return Err("tmux capture-pane failed".into());
                }
            }
            Ok(self.drawn(false))
        }
        async fn press(&self, key: &str) -> Result<(), String> {
            let mut m = self.model();
            let on = m.now.cursor.map_or("box".into(), |c| c.to_string());
            m.keys.push(format!("{key} {on}"));
            if self.dead {
                return Ok(());
            }
            let pressed = m.keys.len();
            let v = m.change(Instant::now());
            match (key, v.cursor) {
                ("Down", None) => v.cursor = Some(0),
                ("Down", Some(c)) => v.cursor = Some((c + 1).min(v.names.len() - 1)),
                ("Up", Some(0)) => v.cursor = None,
                ("Up", Some(c)) => v.cursor = Some(c - 1),
                ("Up", None) => v.text = "an earlier prompt".into(),
                ("Enter", Some(c)) => {
                    v.shown = c;
                    if let Some(t) = self.types.filter(|_| c > 0) {
                        v.text = t.into();
                    }
                }
                ("Enter", None) => {
                    let sent = (v.names[v.shown].clone(), std::mem::take(&mut v.text));
                    m.got.push(sent);
                }
                ("Escape" | "x", c) => assert!(v.shown == 0 && c.is_none(), "{key} would stop a subagent or do nothing"),
                _ => panic!("{key} is not a key for this screen"),
            }
            m.now.scroll();
            if let Some((_, over)) = self.covers.filter(|(keys, _)| pressed == *keys) {
                m.now.over = Some(over);
            }
            Ok(())
        }
        async fn paste(&self, text: &str) -> Result<(), String> {
            let mut m = self.model();
            m.keys.push("paste".into());
            m.unread = self.blind;
            let v = m.change(Instant::now());
            v.cursor = None;
            if !self.lost {
                v.text += text;
                v.shown = self.switch.unwrap_or(v.shown);
            }
            Ok(())
        }
        async fn input(&self) -> Option<String> {
            input_text(&self.drawn(true))
        }
        async fn own_names(&self) -> Option<Vec<String>> {
            self.started.then(|| vec![self.model().now.names[0].clone()])
        }
        async fn clear(&self, _text: &str) {
            self.model().change(Instant::now()).text.clear();
        }
        fn leave(&self, _text: &str) {}
        async fn status(&self) -> (Option<String>, Option<String>) {
            (Some("busy".into()), None)
        }
    }

    #[tokio::test(start_paused = true)]
    async fn home_comes_back_from_everywhere() {
        // As recorded: seven subagents, the seventh open and the list scrolled to it.
        let golf = FakeClaude::new(&SEVEN).at(7, Some(7), "");
        assert_eq!(list(&golf.drawn(false)), list(OPEN));
        assert_eq!(list(&FakeClaude::new(&SEVEN).drawn(false)), list(MAIN));
        for (shown, cursor) in [(0, None), (0, Some(0)), (0, Some(3)), (7, Some(7)), (7, None), (2, Some(7))] {
            let c = FakeClaude::new(&SEVEN).at(shown, cursor, "half a thought");
            assert_eq!(home(&c).await, Ok(()), "{shown} {cursor:?}");
            assert!(c.is_home(), "{shown} {cursor:?}");
            let keys = c.keys();
            assert!(keys.iter().all(|k| k == "Enter 0" || !k.starts_with("Enter")), "Enter only on main: {keys:?}");
            assert_eq!(keys.is_empty(), (shown, cursor) == (0, None), "at home already: no key");
            assert_eq!(c.text(), "half a thought", "what somebody typed is left alone");
        }
    }
    #[tokio::test(start_paused = true)]
    async fn home_gives_up_when_the_screen_does_not_follow() {
        for (shown, cursor) in [(7, None), (7, Some(7)), (7, Some(0)), (0, Some(0))] {
            let c = FakeClaude { dead: true, ..FakeClaude::new(&SEVEN) }.at(shown, cursor, "");
            let started = Instant::now();
            assert_eq!(home(&c).await, Err(NOT_HOME.into()));
            assert!(started.elapsed() <= Duration::from_secs(3) && c.keys().len() <= 30, "{:?}", c.keys());
        }
    }
    #[tokio::test(start_paused = true)]
    async fn a_shown_row_that_scrolls_out_of_view_costs_no_time() {
        // The way home from the seventh leads past the top, and `●` with it out of view; from the first back into it.
        for (shown, cursor) in [(7, Some(7)), (1, Some(7)), (4, Some(4))] {
            let c = FakeClaude::new(&SEVEN).at(shown, cursor, "");
            let started = Instant::now();
            assert_eq!(home(&c).await, Ok(()));
            let keys = c.keys().len() as u32;
            assert!(started.elapsed() <= Duration::from_millis(60) * keys, "{shown}: {:?} for {keys} keys", started.elapsed());
        }
    }
    /// Every moment at which a row can leave: after so many keys, so much later, seen with this delay.
    fn timings(keys: usize) -> impl Iterator<Item = (usize, Duration, Duration)> {
        let ms = Duration::from_millis;
        (0..=keys).flat_map(move |k| (0..=60).step_by(10).flat_map(move |after| [10, 30, 50, 80].into_iter().map(move |delay| (k, ms(after), ms(delay)))))
    }
    #[tokio::test(start_paused = true)]
    async fn a_row_that_leaves_on_the_way_home_brings_no_enter_into_a_subagents_box() {
        let mut wrong = Vec::new();
        for (cursor, row) in [(Some(4), 1), (Some(4), 3), (None, 1), (Some(2), 1), (Some(2), 2), (Some(2), 3)] {
            for (keys, after, delay) in timings(6) {
                let c = FakeClaude { leaves: Some((keys, after, row)), delay, ..FakeClaude::new(&FOUR) }.at(4, cursor, "half a thought");
                let r = home(&c).await;
                if !(r == Ok(()) && c.is_home() && c.got().is_empty() && c.text() == "half a thought") {
                    wrong.push((cursor, row, keys, after, delay, r, c.got(), c.keys()));
                }
            }
        }
        assert!(wrong.is_empty(), "{} timings, first {:?}", wrong.len(), wrong[0]);
    }
    #[tokio::test(start_paused = true)]
    async fn a_claude_that_takes_most_of_a_second_to_draw_gets_no_enter_into_a_subagents_box_either() {
        let ms = Duration::from_millis;
        for (titles, shown) in [(&FOUR[..], 4), (&SEVEN, 7)] {
            for (delay, keys, after) in [600, 900].into_iter().flat_map(|d| (0..=6).flat_map(move |k| (0..=900).step_by(150).map(move |a| (ms(d), k, ms(a))))) {
                let c = FakeClaude { leaves: Some((keys, after, 1)), delay, ..FakeClaude::new(titles) }.at(shown, Some(shown), "half a thought");
                let r = home(&c).await;
                assert!(r == Ok(()) && c.is_home() && c.got().is_empty() && c.text() == "half a thought", "{shown} {keys} {after:?} {delay:?} {r:?} {:?}", c.keys());
            }
        }
    }
    #[tokio::test(start_paused = true)]
    async fn a_row_that_leaves_while_type_to_looks_brings_the_text_to_nobody_else() {
        let (mut wrong, mut sent, mut all) = (Vec::new(), 0, 0);
        // Charlie is the third; guessed right, too low and too high, from home and from Delta's screen.
        for (guess, row, shown) in [(3, 1, 0), (3, 2, 0), (3, 4, 0), (2, 1, 0), (2, 4, 0), (4, 1, 0), (4, 4, 0), (3, 1, 4), (4, 2, 4)] {
            for (keys, after, delay) in timings(9) {
                let c = FakeClaude { leaves: Some((keys, after, row)), delay, ..FakeClaude::new(&FOUR) }.at(shown, None, "");
                let r = type_to(&c, guess, "Charlie", false, "hello").await;
                let got = c.got();
                let right = if r == Ok(true) { got == [("Charlie".into(), "hello".into())] } else { r == Ok(false) && got.is_empty() };
                if !(right && c.is_home() && c.text().is_empty()) {
                    wrong.push((guess, row, shown, keys, after, delay, r.clone(), got, c.keys()));
                }
                all += 1;
                sent += usize::from(r == Ok(true));
            }
        }
        assert!(wrong.is_empty(), "{} timings, first {:?}", wrong.len(), wrong[0]);
        assert!(sent * 10 > all * 8, "it still finds its way: {sent} of {all}");
        // Somebody's unsent text on a subagent's screen reaches nobody.
        for (keys, after, delay) in timings(6) {
            let c = FakeClaude { leaves: Some((keys, after, 1)), delay, ..FakeClaude::new(&FOUR) }.at(4, Some(4), "half a thought");
            assert_eq!(type_to(&c, 3, "Charlie", false, "hello").await, Err(DRAFT.into()), "{keys} {after:?} {delay:?}");
            assert!(c.got().is_empty() && c.text() == "half a thought", "{keys} {after:?} {delay:?} {:?}", c.keys());
        }
    }
    #[tokio::test(start_paused = true)]
    async fn a_dialog_that_opens_on_the_way_does_not_count_as_home() {
        for keys in 1..=3 {
            let c = FakeClaude { covers: Some((keys, Over::Dialog)), ..FakeClaude::new(&SEVEN) }.at(2, None, "");
            assert_eq!(home(&c).await, Err(NOT_HOME.into()), "after {keys} keys");
            assert_eq!(c.keys().len(), keys, "no key into the dialog");
        }
        let c = FakeClaude { covers: Some((4, Over::Dialog)), ..FakeClaude::new(&SEVEN) };
        assert_eq!(type_to(&c, 3, "Charlie", false, "hello").await, Err(NOT_HOME.into()), "nor for type_to");
        assert!(c.keys().len() == 4 && c.got().is_empty(), "{:?}", c.keys());
        // Open at the first look it is what Esc in the Terminal would close.
        let c = FakeClaude::new(&SEVEN).at(2, None, "");
        c.m.lock().unwrap().now.over = Some(Over::Dialog);
        assert_eq!(home(&c).await, Ok(()));
    }
    #[tokio::test(start_paused = true)]
    async fn when_the_list_goes_the_box_says_who_is_on_screen() {
        // Golf's box, empty or with a draft, is not home; the main session's is, also after /rename.
        for (shown, text, name, r) in [(7, "", "", Err(NOT_HOME.to_string())), (7, "half a thought", "", Err(NOT_HOME.to_string())), (0, "half a thought", "", Ok(())), (0, "", "my-session", Ok(()))] {
            let c = FakeClaude { covers: Some((1, Over::NoList)), ..FakeClaude::new(&SEVEN) }.at(shown, Some(3), text);
            c.m.lock().unwrap().now.names[0] = name.into();
            assert_eq!(home(&c).await, r, "{shown} {text}");
            assert_eq!(c.keys(), ["Up 3"]);
        }
    }
    #[tokio::test(start_paused = true)]
    async fn in_a_pane_without_room_for_the_list_only_the_main_session_is_home() {
        let long = (1..=10).map(|n| format!("line {n}")).collect::<Vec<_>>().join("\n");
        for (height, text) in [(7, ""), (13, "half a thought"), (13, &long), (24, &long)] {
            for (shown, name, r) in [(7, "", Err(NOT_HOME.to_string())), (7, "my-session", Err(NOT_HOME.to_string())), (0, "", Ok(())), (0, "my-session", Ok(()))] {
                let c = FakeClaude { height: Some(height), ..FakeClaude::new(&SEVEN) }.at(shown, None, text);
                c.m.lock().unwrap().now.names[0] = name.into();
                assert!(list(&c.drawn(false)).is_none(), "{height}:\n{}", c.drawn(false));
                assert_eq!(home(&c).await, r, "{height} {shown} {text}");
                assert!(c.keys().is_empty(), "{:?}", c.keys());
                // A draft that is longer than the box is one too.
                if shown == 0 && !text.is_empty() {
                    assert_eq!(type_to(&c, 7, "Golf", false, "hello").await, Err(DRAFT.into()), "{height} {text}");
                }
            }
        }
    }
    #[tokio::test(start_paused = true)]
    async fn a_line_in_somebodys_draft_does_not_pass_for_the_boxs_border() {
        for (at, line) in (0..8).flat_map(|at| ["──────────", "// ── Helpers ─────"].map(|line| (at, line))) {
            let mut draft: Vec<String> = (1..=8).map(|n| format!("line {n}")).collect();
            draft[at] = line.into();
            for height in [7, 13, 24] {
                let c = FakeClaude { height: Some(height), ..FakeClaude::new(&SEVEN) }.at(7, None, &draft.join("\n"));
                assert_eq!(home(&c).await, Err(NOT_HOME.into()), "{height}:\n{}", c.drawn(false));
            }
        }
    }
    #[tokio::test(start_paused = true)]
    async fn a_message_that_leaves_the_list_no_room_is_taken_out_again() {
        let long = (1..=10).map(|n| format!("line {n}")).collect::<Vec<_>>().join("\n");
        let c = FakeClaude { height: Some(24), ..FakeClaude::new(&["Alpha"]) };
        assert_eq!(type_to(&c, 1, "Alpha", false, &long).await, Ok(false), "the main session passes it on");
        assert!(c.got().is_empty() && c.text().is_empty() && c.is_home(), "{:?}", c.keys());
    }
    #[tokio::test(start_paused = true)]
    async fn home_presses_nothing_on_a_screen_it_cannot_read() {
        for shown in [0, 7] {
            let c = FakeClaude::new(&SEVEN).at(shown, None, "");
            c.m.lock().unwrap().unread = 1;
            assert_eq!(home(&c).await, Err(UNREADABLE.into()));
            assert!(c.keys().is_empty(), "{:?}", c.keys());
        }
    }
    #[tokio::test(start_paused = true)]
    async fn type_to_presses_no_enter_when_the_screen_cannot_be_read_after_the_paste() {
        // One failed read: the main session passes it on. None works any more: it says so.
        for (blind, r) in [(1, Ok(false)), (usize::MAX, Err(UNREADABLE.into()))] {
            let c = FakeClaude { blind, ..FakeClaude::new(&SEVEN) };
            assert_eq!(type_to(&c, 7, "Golf", false, "hello").await, r);
            assert!(c.pressed("paste") && !c.pressed("Enter box") && c.got().is_empty(), "{:?}", c.keys());
            assert_eq!(c.text(), "", "taken out again");
        }
    }
    #[tokio::test(start_paused = true)]
    async fn type_to_reaches_the_seventh_of_seven() {
        let c = FakeClaude::new(&SEVEN);
        assert_eq!(type_to(&c, 7, "Golf", false, "hello").await, Ok(true));
        assert_eq!(c.got(), [("Golf".into(), "hello".into())]);
        assert!(c.is_home());
    }
    #[tokio::test(start_paused = true)]
    async fn type_to_tries_the_next_row_when_a_finished_one_left_the_list() {
        for guess in [2, 4, 9] {
            let c = FakeClaude::new(&SEVEN);
            assert_eq!(type_to(&c, guess, "Charlie", false, "hello").await, Ok(true), "the third, guessed {guess}");
            assert_eq!(c.got(), [("Charlie".into(), "hello".into())]);
            assert!(c.is_home());
        }
    }
    #[tokio::test(start_paused = true)]
    async fn type_to_still_tries_the_rows_before_when_the_last_one_leaves() {
        // Six keys and an Enter lead to the guess, Foxtrot; then Golf's row goes.
        let c = FakeClaude { leaves: Some((8, Duration::ZERO, 7)), ..FakeClaude::new(&SEVEN) };
        assert_eq!(type_to(&c, 6, "Bravo", false, "hello").await, Ok(true), "{:?}", c.keys());
        assert_eq!(c.got(), [("Bravo".into(), "hello".into())]);
        assert!(c.is_home());
    }
    #[tokio::test(start_paused = true)]
    async fn type_to_leaves_when_nobody_fits() {
        for titles in [&SEVEN[..], &[]] {
            let c = FakeClaude::new(titles);
            assert_eq!(type_to(&c, 3, "Hotel", false, "hello").await, Ok(false));
            assert!(!c.pressed("paste") && c.got().is_empty() && c.is_home(), "{:?}", c.keys());
        }
        let many: Vec<String> = (1..=20).map(|n| format!("No {n}")).collect();
        let c = FakeClaude::new(&many.iter().map(String::as_str).collect::<Vec<_>>());
        assert_eq!(type_to(&c, 3, "Hotel", false, "hello").await, Ok(false));
        assert_eq!(c.keys().iter().filter(|k| k.starts_with("Enter") && *k != "Enter 0").count(), 8, "eight at most");
        assert!(c.is_home());
    }
    #[tokio::test(start_paused = true)]
    async fn type_to_takes_a_cut_name_only_when_told_it_is_the_only_one() {
        for cut_ok in [false, true] {
            let c = FakeClaude { cut: Some(10), ..FakeClaude::new(&["Alpha", "Beta loop with a long name"]) };
            assert_eq!(type_to(&c, 2, "Beta loop with a long name", cut_ok, "hello").await, Ok(cut_ok));
            assert_eq!(c.got().len(), usize::from(cut_ok));
            assert!(c.is_home());
        }
    }
    #[tokio::test(start_paused = true)]
    async fn type_to_takes_the_text_out_when_the_border_changes_before_enter() {
        for row in [0, 2] {
            let c = FakeClaude { switch: Some(row), ..FakeClaude::new(&SEVEN) };
            assert_eq!(type_to(&c, 7, "Golf", false, "hello").await, Ok(false));
            assert!(c.pressed("paste") && !c.pressed("Enter box") && c.got().is_empty(), "{:?}", c.keys());
            assert_eq!(c.text(), "");
            assert!(c.is_home());
        }
    }
    #[tokio::test(start_paused = true)]
    async fn type_to_says_nothing_was_sent_when_the_paste_does_not_arrive() {
        let c = FakeClaude { lost: true, ..FakeClaude::new(&SEVEN) };
        assert_eq!(type_to(&c, 7, "Golf", false, "hello").await, Ok(false));
        assert!(c.got().is_empty() && c.is_home());
    }
    #[tokio::test(start_paused = true)]
    async fn type_to_finds_unsent_text_in_the_box() {
        for shown in [0, 7] {
            let c = FakeClaude::new(&SEVEN).at(shown, None, "half a thought");
            assert_eq!(type_to(&c, 7, "Golf", false, "hello").await, Err(DRAFT.into()));
            assert!(!c.pressed("paste") && c.text() == "half a thought" && c.is_home(), "{:?}", c.keys());
        }
        let c = FakeClaude { types: Some("half a thought"), ..FakeClaude::new(&SEVEN) };
        assert_eq!(type_to(&c, 7, "Golf", false, "hello").await, Ok(false), "typed after the first look");
        assert!(!c.pressed("paste") && c.text() == "half a thought" && c.is_home(), "{:?}", c.keys());
    }
    #[tokio::test(start_paused = true)]
    async fn a_session_named_like_a_subagent_is_not_that_subagent() {
        for titles in [&["Alpha", "Bravo"][..], &[]] {
            let c = FakeClaude::new(titles);
            c.m.lock().unwrap().now.names[0] = "Golf".into();
            assert_eq!(type_to(&c, 1, "Golf", false, "hello").await, Ok(false));
            assert!(c.got().is_empty() && c.is_home());
        }
    }
}
