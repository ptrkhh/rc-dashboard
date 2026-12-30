//! Claude's screen with subagents: reading the list under the input box, going
//! back to the main session before a key is pressed, and typing to one subagent.
//! Seen on Claude Code 2.1.354, see
//! `docs/superpowers/specs/2026-12-30-subagent-chats-design.md`.

use super::rewind::{watch, Tui, DRAFT, POLL, STEP_WAIT};
use super::tmux_io::PASTE_PAUSE;
use tokio::time::Instant;

pub const NOT_HOME: &str = "Claude's screen shows a subagent. Go back to the main session in Terminal first";
pub const UNREADABLE: &str = "Claude's screen could not be read. Try again or use Terminal";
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

/// The line with the input box's `❯` and the one with its lower border. A box
/// has a border right above it too, so a `❯` of the conversation is none.
fn input_box(lines: &[&str]) -> Option<(usize, usize)> {
    let low = lines.iter().rposition(|l| !l.trim().is_empty() && l.trim().chars().all(|c| c == '─'))?;
    let top = lines[..low].iter().rposition(|l| l.starts_with('❯'))?;
    (top > 0 && lines[top - 1].trim_end().ends_with('─')).then_some((top, low))
}

/// One row, `❯ ● main`: whether the cursor is on it, whether it is on screen, and the rest.
fn row(line: &str) -> Option<(bool, bool, &str)> {
    let cursor = line.starts_with('❯');
    let l = line.trim_start_matches('❯').trim_start();
    let shown = l.starts_with('●');
    Some((cursor, shown, l.strip_prefix(['●', '◯'])?.trim()))
}

/// The number in `↑ 2 more` or `↓ 2 more` at the end of a line.
fn more(line: &str, arrow: &str) -> Option<usize> {
    line.rsplit_once(arrow)?.1.trim().strip_suffix(" more")?.parse().ok()
}

/// The list and the line it starts on.
fn find(lines: &[&str]) -> Option<(usize, List)> {
    let (_, low) = input_box(lines)?;
    let is_main = |l: &str| row(l).is_some_and(|(.., name)| name.split_whitespace().next() == Some("main"));
    let start = (low + 1..lines.len()).find(|&i| is_main(lines[i]))?;
    let rows: Vec<_> = lines[start..].iter().map_while(|l| row(l)).collect();
    let above = more(lines[start], "↑").unwrap_or(0);
    let below = lines.get(start + rows.len()).and_then(|l| more(l, "↓")).unwrap_or(0);
    let place = |i: usize| if i == 0 { 0 } else { i + above };
    let cursor = rows.iter().position(|r| r.0).map(place);
    let shown = rows.iter().position(|r| r.1).map(place);
    Some((start, List { cursor, shown, rows: rows.len(), above, below }))
}

pub fn list(screen: &str) -> Option<List> {
    find(&screen.lines().collect::<Vec<_>>()).map(|(_, l)| l)
}

/// The screen's lines without the list, which is always the last thing on it.
pub fn above_list(screen: &str) -> Vec<&str> {
    let mut lines: Vec<&str> = screen.lines().collect();
    if let Some((start, _)) = find(&lines) {
        lines.truncate(start);
    }
    lines
}

/// The name on the input box's upper border: the subagent's description, or on
/// the main screen what `/rename` called the session.
pub fn border(screen: &str) -> Option<String> {
    let lines: Vec<&str> = screen.lines().collect();
    let (top, _) = input_box(&lines)?;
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

/// The box writes to a subagent and is empty.
fn empty_for_subagent(screen: &str) -> bool {
    let lines: Vec<&str> = screen.lines().collect();
    input_box(&lines).is_some_and(|(top, _)| lines[top].trim_start_matches('❯').trim_start().starts_with(PLACEHOLDER))
}

/// The main session is on screen and takes keys. A dialog has no list and
/// counts as home: it is the main session's, as without subagents.
pub fn at_home(screen: &str) -> bool {
    match list(screen) {
        Some(l) => l.cursor.is_none() && l.shown == Some(0),
        None => !empty_for_subagent(screen),
    }
}

/// Presses `key` on the screen that showed `was` and waits until the cursor or
/// the subagent on screen changed. `None` when nothing did: a second press could
/// land somewhere else, as Up does in the input box, where it brings back an old prompt.
async fn step(tui: &impl Tui, was: List, key: &str) -> Option<()> {
    let at = |l: List| (l.cursor, l.shown);
    tui.press(key).await.ok()?;
    watch(tui, STEP_WAIT, |s| (list(s).map(at) != Some(at(was))).then_some(())).await
}

/// Brings the main session back on screen and the cursor into its input box,
/// whoever left it otherwise. At home already it presses nothing, and neither
/// on a screen that it cannot read.
pub async fn home(tui: &impl Tui) -> Result<(), String> {
    for _ in 0..KEYS_MAX {
        let screen = tui.screen().await.map_err(|_| UNREADABLE)?;
        if at_home(&screen) {
            return Ok(());
        }
        let Some(l) = list(&screen) else { break };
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

/// Opens row `to` of the list and returns the screen it then shows.
async fn open(tui: &impl Tui, to: usize) -> Option<String> {
    for _ in 0..KEYS_MAX {
        let l = list(&tui.screen().await.ok()?)?;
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
    let end = l.above + l.rows + l.below;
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
        // Someone in the Terminal can have opened another one. A paste that arrived took the cursor to the box.
        let arrived = |s: String| on_screen(&s) && list(&s).is_some_and(|l| l.cursor.is_none());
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
    match (sent, home(tui).await) {
        (Ok(false), Err(e)) => Err(e),
        // Sent is sent, and the next key goes home first anyway.
        (sent, _) => sent,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::chat::tmux_io::input_text;
    use std::sync::Mutex;
    use std::time::Duration;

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
    }

    #[derive(Default)]
    struct Model {
        /// The names on the border, main's first: empty unless `/rename` gave it one.
        names: Vec<String>,
        cursor: Option<usize>,
        shown: usize,
        /// Subagents scrolled away above.
        top: usize,
        /// The one input box: what is typed there moves along with the view.
        text: String,
        /// Each key and where the cursor was: `Enter 0` on main, `Enter box` in the input box.
        keys: Vec<String>,
        /// What was sent, and to whom.
        got: Vec<(String, String)>,
        /// So many reads of the screen fail from now on.
        unread: usize,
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
        /// A paste does not arrive.
        lost: bool,
        /// So many reads of the screen fail right after the paste.
        blind: usize,
        /// Somebody types this as soon as a subagent is on screen.
        types: Option<&'static str>,
        m: Mutex<Model>,
    }

    const SEVEN: [&str; 7] = ["Alpha", "Bravo", "Charlie", "Delta", "Echo", "Foxtrot", "Golf"];
    /// Subagents in view at once.
    const VISIBLE: usize = 5;

    impl FakeClaude {
        fn new(titles: &[&str]) -> Self {
            let names = std::iter::once(&"").chain(titles).map(|t| t.to_string()).collect();
            Self { m: Mutex::new(Model { names, ..Model::default() }), ..Self::default() }
        }
        /// Starts with `shown` on screen, the cursor on `cursor` and `text` in the box.
        fn at(self, shown: usize, cursor: Option<usize>, text: &str) -> Self {
            {
                let mut m = self.m.lock().unwrap();
                (m.shown, m.cursor, m.text) = (shown, cursor, text.into());
                m.scroll();
            }
            self
        }
        fn draw(&self, styled: bool) -> String {
            let m = self.m.lock().unwrap();
            let name = &m.names[m.shown];
            let name = match self.cut {
                Some(n) if name.chars().count() > n => format!("{}…", name.chars().take(n).collect::<String>()),
                _ => name.clone(),
            };
            let border = if name.is_empty() { "─".repeat(60) } else { format!("{} {name} ─", "─".repeat(20)) };
            let text = match (m.text.as_str(), m.shown) {
                ("", 0) => String::new(),
                ("", _) if styled => "\x1b[2mMessage @general-purpose…\x1b[0m".into(),
                ("", _) => "Message @general-purpose…".into(),
                (t, _) => t.replace('\n', "\n  "),
            };
            let foot = if m.cursor.is_some() { "↑/↓ to select" } else { "⏵⏵ bypass permissions on (shift+tab to cycle)" };
            let mut out = format!("● Working on it.\n\n{border}\n❯\u{a0}{text}\n{}\n  {foot}\n\n", "─".repeat(60));
            let last = (m.top + VISIBLE).min(m.names.len() - 1);
            for i in std::iter::once(0).chain(m.top + 1..=last).filter(|_| m.names.len() > 1) {
                let (c, s) = (if m.cursor == Some(i) { '❯' } else { ' ' }, if m.shown == i { '●' } else { '◯' });
                out += &match (i, m.top) {
                    (0, 0) => format!("{c} {s} main\n"),
                    (0, n) => format!("{c} {s} main                    ↑ {n} more\n"),
                    _ => format!("{c} {s} general-purpose  Running sleep 6    30s · ↓ 23.9k tokens\n"),
                };
            }
            if last + 1 < m.names.len() {
                out += &format!("  ↓ {} more\n", m.names.len() - 1 - last);
            }
            out
        }
        fn is_home(&self) -> bool {
            at_home(&self.draw(false))
        }
        fn keys(&self) -> Vec<String> {
            self.m.lock().unwrap().keys.clone()
        }
        fn text(&self) -> String {
            self.m.lock().unwrap().text.clone()
        }
        fn got(&self) -> Vec<(String, String)> {
            self.m.lock().unwrap().got.clone()
        }
        fn pressed(&self, key: &str) -> bool {
            self.keys().iter().any(|k| k == key)
        }
    }

    impl Model {
        fn scroll(&mut self) {
            if let Some(c) = self.cursor.filter(|&c| c > 0) {
                self.top = self.top.clamp(c.saturating_sub(VISIBLE), c - 1);
            }
        }
    }

    impl Tui for FakeClaude {
        async fn screen(&self) -> Result<String, String> {
            {
                let mut m = self.m.lock().unwrap();
                if m.unread > 0 {
                    m.unread -= 1;
                    return Err("tmux capture-pane failed".into());
                }
            }
            Ok(self.draw(false))
        }
        async fn press(&self, key: &str) -> Result<(), String> {
            let mut m = self.m.lock().unwrap();
            let on = m.cursor.map_or("box".into(), |c| c.to_string());
            m.keys.push(format!("{key} {on}"));
            if self.dead {
                return Ok(());
            }
            match (key, m.cursor) {
                ("Down", None) => m.cursor = Some(0),
                ("Down", Some(c)) => m.cursor = Some((c + 1).min(m.names.len() - 1)),
                ("Up", Some(0)) => m.cursor = None,
                ("Up", Some(c)) => m.cursor = Some(c - 1),
                ("Up", None) => m.text = "an earlier prompt".into(),
                ("Enter", Some(c)) => {
                    m.shown = c;
                    if let Some(t) = self.types.filter(|_| c > 0) {
                        m.text = t.into();
                    }
                }
                ("Enter", None) => {
                    let sent = (m.names[m.shown].clone(), std::mem::take(&mut m.text));
                    m.got.push(sent);
                }
                ("Escape" | "x", c) => assert!(m.shown == 0 && c.is_none(), "{key} would stop a subagent or do nothing"),
                _ => panic!("{key} is not a key for this screen"),
            }
            m.scroll();
            Ok(())
        }
        async fn paste(&self, text: &str) -> Result<(), String> {
            let mut m = self.m.lock().unwrap();
            m.keys.push("paste".into());
            m.unread = self.blind;
            if !self.lost {
                m.cursor = None;
                m.text += text;
                m.shown = self.switch.unwrap_or(m.shown);
            }
            Ok(())
        }
        async fn input(&self) -> Option<String> {
            input_text(&self.draw(true))
        }
        async fn clear(&self, _text: &str) {
            self.m.lock().unwrap().text.clear();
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
        assert_eq!(list(&golf.draw(false)), list(OPEN));
        assert_eq!(list(&FakeClaude::new(&SEVEN).draw(false)), list(MAIN));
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
            c.m.lock().unwrap().names[0] = "Golf".into();
            assert_eq!(type_to(&c, 1, "Golf", false, "hello").await, Ok(false));
            assert!(c.got().is_empty() && c.is_home());
        }
    }
}
