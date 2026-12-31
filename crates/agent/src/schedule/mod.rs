//! Sessions that start by themselves. See
//! `docs/superpowers/specs/2026-12-30-schedules-design.md`.

pub mod cli;
pub mod clock;
pub mod rules;
pub mod runner;
pub mod start;
pub mod text;

use crate::collect::codex::assert_default_effort;
use crate::collect::fsio::write_atomic_private;
use crate::collect::validate::{assert_effort, assert_model, assert_path, model_tool, Tool};
use crate::collect::validate::{CODEX_PREFIX, EFFORTS, MODELS, OPENCODE_PREFIX};
use jiff::civil::{DateTime, Time};
use jiff::tz::TimeZone;
use jiff::Timestamp;
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::io;
use std::path::{Path, PathBuf};

/// What a run and its setup chat start with when the schedule names none.
pub const DEFAULT_EFFORT: &str = "medium";
const MAX_NAME: usize = 120;
/// One chat message holds 32 KB, and the opening of a run goes in front.
const MAX_INSTRUCTIONS: usize = 24 * 1024;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Schedule {
    pub id: String,
    pub name: String,
    pub dir: String,
    pub model: String,
    pub effort: Option<String>,
    pub variant: Option<String>,
    pub instructions: String,
    pub when: When,
    pub time_zone: String,
    pub late: Late,
    pub on: bool,
    /// Due times up to here do not count: when it was saved or switched on.
    pub since: i64,
}

/// `once` is `2027-01-04T03:00`, a time is `03:00`, both in the schedule's time zone.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(untagged, deny_unknown_fields)]
pub enum When {
    Once { once: String },
    Weekly { days: Vec<Day>, times: Vec<String> },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Day {
    Mon,
    Tue,
    Wed,
    Thu,
    Fri,
    Sat,
    Sun,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct Late {
    pub run: bool,
    pub minutes: u32,
}

impl Default for Late {
    fn default() -> Self {
        Self { run: true, minutes: 30 }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Outcome {
    Finished,
    Asked,
    Failed,
    Skipped,
    /// The user ended it.
    Stopped,
}

/// A field added later needs a default, or the files of today stop reading.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Run {
    pub id: String,
    /// `None`: Run now.
    pub due: Option<i64>,
    pub started: i64,
    pub sent: Option<i64>,
    pub prompted: Option<i64>,
    pub session: Option<String>,
    pub sid: Option<String>,
    pub outcome: Option<Outcome>,
    pub reason: Option<String>,
    /// When it ended: the newest end the user was told of, also while a later turn runs.
    pub ended: Option<i64>,
    /// It waits for the user now.
    #[serde(default)]
    pub blocked: bool,
    /// It waited for the user once, and went on.
    #[serde(default)]
    pub answered: bool,
    /// Followed until it is closed or the user's.
    #[serde(default)]
    pub open: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct State {
    /// The last due time handled.
    pub handled: i64,
    /// Newest last.
    #[serde(default)]
    pub runs: Vec<Run>,
}

/// A checked schedule that is not saved yet. The switch and `since` are `save`'s.
#[derive(Debug, Clone)]
pub struct Draft {
    /// `None`: a new one.
    pub id: Option<String>,
    pub name: String,
    pub dir: String,
    pub model: String,
    pub effort: Option<String>,
    pub variant: Option<String>,
    pub instructions: String,
    pub when: When,
    pub time_zone: String,
    pub late: Late,
}

/// A value of the input; `None` when it is not there, `Some(Err)` when it has another shape.
fn take<T: DeserializeOwned>(input: &mut Map<String, Value>, key: &str) -> Option<Result<T, serde_json::Error>> {
    input.remove(key).filter(|v| !v.is_null()).map(serde_json::from_value)
}

/// A text that has to be there. What is none is reported, with what belongs there.
fn text(input: &mut Map<String, Value>, key: &str, needs: &str, wrong: &mut Vec<String>) -> Option<String> {
    let text = take(input, key).and_then(Result::ok);
    if text.is_none() {
        wrong.push(format!("{key}: needs text: {needs}"));
    }
    text
}

/// The schedule in `json`, or everything that is wrong with it, each message on one line and led by its field.
pub fn check(claude_dir: &Path, json: &str, now: i64) -> Result<Draft, Vec<String>> {
    let mut input: Map<String, Value> = serde_json::from_str(json).map_err(|e| {
        // Of a lone string serde repeats the text, and that may be the whole job.
        let why = if e.is_data() { String::new() } else { format!(": {e}") };
        vec![format!("not one JSON object{why}")]
    })?;
    let mut wrong = Vec::new();

    let id = match take::<String>(&mut input, "id") {
        None => None,
        Some(Ok(id)) if folder(claude_dir, &id).is_some_and(|f| f.join("schedule.json").is_file()) => Some(id),
        Some(_) => {
            wrong.push("id: no schedule has this id; leave id out for a new one".into());
            None
        }
    };

    let one_line = format!("1 to {MAX_NAME} characters on one line");
    let name = text(&mut input, "name", &one_line, &mut wrong);
    let unfit = |n: &str| n.trim().is_empty() || n.chars().count() > MAX_NAME || n.chars().any(char::is_control);
    if name.as_deref().is_some_and(unfit) {
        wrong.push(format!("name: needs {one_line}"));
    }

    let dir = text(&mut input, "dir", "the full path of a folder", &mut wrong);
    if let Some(dir) = &dir {
        if assert_path(dir).is_err() {
            wrong.push(format!("dir: {dir:?} is not an absolute path; give the full path of a folder"));
        } else if !Path::new(dir).is_dir() {
            wrong.push(format!("dir: {dir:?} is not a folder on this computer"));
        }
    }

    let models = format!("one of {}, {CODEX_PREFIX}<model>, {OPENCODE_PREFIX}<model>", MODELS.join(", "));
    let model = text(&mut input, "model", &models, &mut wrong);
    let tool = model_tool(model.as_deref().unwrap_or_default());
    let catalog = matches!(tool, Tool::OpenCode(m) | Tool::Codex(Some(m)) if !m.is_empty());
    if !catalog && model.as_deref().is_some_and(|m| assert_model(m).is_err()) {
        let got = model.as_deref().unwrap_or_default();
        wrong.push(format!("model: {got:?} is not {models}"));
    }

    // The catalog of a named Codex or OpenCode model decides its effort and variant when a run starts.
    let bare = tool == Tool::Codex(None);
    let fits = |e: &str| if bare { assert_default_effort(e).is_ok() } else { assert_effort(e).is_ok() };
    let efforts = EFFORTS.iter().copied().filter(|e| fits(e)).collect::<Vec<_>>().join(", ");
    let effort = match take::<String>(&mut input, "effort") {
        None => None,
        Some(Ok(e)) if e.is_empty() => None,
        Some(Ok(e)) => {
            if !catalog && !fits(&e) {
                let max = if bare { format!("; max needs {CODEX_PREFIX}<model>") } else { String::new() };
                wrong.push(format!("effort: {e:?} is not one of {efforts}{max}"));
            }
            Some(e)
        }
        Some(Err(_)) => {
            wrong.push(format!("effort: needs one of {efforts} as text, or leave it out"));
            None
        }
    };
    let variant = take::<String>(&mut input, "variant").transpose().unwrap_or_else(|_| {
        wrong.push("variant: needs text, or leave it out".into());
        None
    });

    let instructions: String = take(&mut input, "instructions").and_then(Result::ok).unwrap_or_default();
    if instructions.trim().is_empty() {
        wrong.push(format!("instructions: needs the text of the job, at most {MAX_INSTRUCTIONS} bytes"));
    } else if instructions.len() > MAX_INSTRUCTIONS {
        let got = instructions.len();
        wrong.push(format!("instructions: {got} bytes; at most {MAX_INSTRUCTIONS} are allowed"));
    }

    let time_zone = text(&mut input, "timeZone", "an IANA time zone name such as Asia/Jakarta", &mut wrong);
    let zone = time_zone.as_deref().and_then(zone);
    if let (Some(name), None) = (&time_zone, &zone) {
        wrong.push(format!("timeZone: {name:?} is not an IANA time zone name such as Asia/Jakarta"));
    }

    let when = take::<When>(&mut input, "when")
        .and_then(Result::ok)
        .ok_or_else(|| {
            r#"needs {"once": "2027-01-04T03:00"} or {"days": ["mon"], "times": ["03:00"]}, with days from mon, tue, wed, thu, fri, sat, sun"#.to_string()
        })
        .and_then(|w| check_when(w, zone.as_ref(), now))
        .map_err(|e| wrong.push(format!("when: {e}")));

    let late = take::<Late>(&mut input, "late")
        .map_or(Some(Late::default()), Result::ok)
        .filter(|l| (1..=1440).contains(&l.minutes));
    if late.is_none() {
        wrong.push(r#"late: needs {"run": true or false, "minutes": 1 to 1440}"#.into());
    }

    // `show` prints these two. They are not the input's to set.
    input.remove("on");
    input.remove("since");
    for key in input.keys() {
        wrong.push(format!(
            "{}: unknown key; a schedule has id, name, dir, model, effort, variant, instructions, when, timeZone, late",
            key.escape_debug()
        ));
    }

    match (when, late) {
        (Ok(when), Some(late)) if wrong.is_empty() => {
            // Nothing is wrong, so all of these are there.
            let (name, dir, model) = (name.unwrap_or_default(), dir.unwrap_or_default(), model.unwrap_or_default());
            // The zone's own spelling: any case is found.
            let time_zone = zone.as_ref().and_then(TimeZone::iana_name).map(str::to_owned).or(time_zone).unwrap_or_default();
            Ok(Draft { id, name, dir, model, effort, variant, instructions, when, time_zone, late })
        }
        _ => Err(wrong),
    }
}

/// `like` has a 0 for each digit: jiff alone also reads `03:00:00` and other forms.
fn shaped(s: &str, like: &str) -> bool {
    s.len() == like.len()
        && s.bytes().zip(like.bytes()).all(|(b, l)| if l == b'0' { b.is_ascii_digit() } else { b == l })
}

pub(crate) fn zone(name: &str) -> Option<TimeZone> {
    TimeZone::get(name).ok().filter(|z| !z.is_unknown())
}

fn date_time(s: &str) -> Option<DateTime> {
    s.parse().ok().filter(|_| shaped(s, "0000-00-00T00:00"))
}

fn time(s: &str) -> Option<Time> {
    s.parse().ok().filter(|_| shaped(s, "00:00"))
}

/// Days and times come out in order, each once. A time zone that is wrong itself cannot say what is past.
fn check_when(mut when: When, zone: Option<&TimeZone>, now: i64) -> Result<When, String> {
    match &mut when {
        When::Once { once } => {
            let at = date_time(once)
                .ok_or_else(|| format!("{once:?} is not a date and time; write YYYY-MM-DDTHH:MM"))?;
            if let Some(zone) = zone {
                let past = zone.to_timestamp(at).ok().zip(Timestamp::from_millisecond(now).ok());
                if past.is_none_or(|(at, now)| at <= now) {
                    let name = zone.iana_name().unwrap_or("its time zone");
                    return Err(format!("{once} is in the past in {name}; give a later one"));
                }
            }
        }
        When::Weekly { days, times } => {
            if days.is_empty() || times.is_empty() {
                return Err("needs at least one day and one time".into());
            }
            if let Some(t) = times.iter().find(|t| time(t).is_none()) {
                return Err(format!("{t:?} is not a time; write HH:MM, 00:00 to 23:59"));
            }
            days.sort();
            days.dedup();
            times.sort();
            times.dedup();
        }
    }
    Ok(when)
}

const ROOT: &str = "cdash-schedules";

/// What a schedule or a run is named by: 8 lowercase hex characters.
pub fn is_id(id: &str) -> bool {
    id.len() == 8 && id.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

/// The folder of a schedule; `None` for what is no id, so that no other path is ever built from one.
fn folder(claude_dir: &Path, id: &str) -> Option<PathBuf> {
    is_id(id).then(|| claude_dir.join(ROOT).join(id))
}

pub(crate) fn missing() -> io::Error {
    io::Error::new(io::ErrorKind::NotFound, "no such schedule")
}

async fn write(folder: &Path, s: &Schedule) -> io::Result<()> {
    write_atomic_private(&folder.join("schedule.json"), &serde_json::to_string_pretty(s)?).await
}

fn new_id() -> io::Result<String> {
    let mut bytes = [0u8; 4];
    getrandom::fill(&mut bytes).map_err(io::Error::other)?;
    Ok(format!("{:08x}", u32::from_ne_bytes(bytes)))
}

/// The folder of a new schedule, private to the user. It gets its name once the file is in it.
async fn create(claude_dir: &Path, s: &Schedule) -> io::Result<()> {
    let root = claude_dir.join(ROOT);
    let new = root.join(format!("{}.new", s.id));
    let mut private = tokio::fs::DirBuilder::new();
    private.mode(0o700);
    private.recursive(true).create(&root).await?;
    private.recursive(false).create(&new).await?;
    let mut made = write(&new, s).await;
    if made.is_ok() {
        made = tokio::fs::rename(&new, root.join(&s.id)).await; // never over a schedule: its folder is not empty
    }
    if made.is_err() {
        let _ = tokio::fs::remove_dir_all(&new).await;
    }
    made
}

/// Writes the schedule whole. An existing one keeps its switch, a new one is on.
// shortcut: a `save` and a `switch` from two processes within milliseconds overwrite each other, lock the folder if that shows.
pub async fn save(claude_dir: &Path, d: Draft, now: i64) -> io::Result<Schedule> {
    let new = d.id.is_none();
    let (id, on) = match d.id {
        Some(id) => {
            let old = load(claude_dir, &id).await?.ok_or_else(missing)?;
            (id, old.on)
        }
        None => (new_id()?, true),
    };
    let s = Schedule {
        id,
        name: d.name,
        dir: d.dir,
        model: d.model,
        effort: d.effort,
        variant: d.variant,
        instructions: d.instructions,
        when: d.when,
        time_zone: d.time_zone,
        late: d.late,
        on,
        since: now,
    };
    if new {
        create(claude_dir, &s).await?;
    } else {
        write(&folder(claude_dir, &s.id).ok_or_else(missing)?, &s).await?;
    }
    Ok(s)
}

/// A file edited by hand can hold values `check` would refuse, and such a schedule would never run without a word.
fn usable(s: &Schedule) -> bool {
    zone(&s.time_zone).is_some()
        && match &s.when {
            When::Once { once } => date_time(once).is_some(),
            When::Weekly { days, times } => {
                !days.is_empty() && !times.is_empty() && times.iter().all(|t| time(t).is_some())
            }
        }
}

pub async fn load(claude_dir: &Path, id: &str) -> io::Result<Option<Schedule>> {
    let Some(folder) = folder(claude_dir, id) else { return Ok(None) };
    let text = match tokio::fs::read_to_string(folder.join("schedule.json")).await {
        Ok(text) => text,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e),
    };
    let mut s: Schedule = serde_json::from_str(&text)?;
    if !usable(&s) {
        return Err(io::Error::new(io::ErrorKind::InvalidData, "its time zone, days or times are not valid"));
    }
    s.id = id.into(); // the folder names it, so a copied file never writes into another's
    Ok(Some(s))
}

/// Every schedule that can be read, and the ids of those that cannot.
pub async fn load_all(claude_dir: &Path) -> (Vec<Schedule>, Vec<String>) {
    let mut ids = Vec::new();
    if let Ok(mut entries) = tokio::fs::read_dir(claude_dir.join(ROOT)).await {
        while let Ok(Some(entry)) = entries.next_entry().await {
            let id = entry.file_name().into_string().ok();
            ids.extend(id.filter(|id| folder(claude_dir, id).is_some()));
        }
    }
    ids.sort();
    let (mut good, mut broken) = (Vec::new(), Vec::new());
    for id in ids {
        match load(claude_dir, &id).await {
            Ok(Some(s)) => good.push(s),
            // Deleted since it was listed.
            Ok(None) if !tokio::fs::try_exists(claude_dir.join(ROOT).join(&id)).await.unwrap_or(true) => {}
            _ => broken.push(id),
        }
    }
    (good, broken)
}

pub async fn switch(claude_dir: &Path, id: &str, on: bool, now: i64) -> io::Result<()> {
    let mut s = load(claude_dir, id).await?.ok_or_else(missing)?;
    if on && !s.on {
        s.since = now;
    }
    s.on = on;
    write(&folder(claude_dir, id).ok_or_else(missing)?, &s).await
}

pub async fn delete(claude_dir: &Path, id: &str) -> io::Result<()> {
    let folder = folder(claude_dir, id).ok_or_else(missing)?;
    // Renamed first, in one step: a state written meanwhile then finds no folder, and cannot stop the removal.
    let gone = folder.with_extension("deleted");
    tokio::fs::rename(&folder, &gone).await?;
    tokio::fs::remove_dir_all(gone).await
}

/// Whether a schedule that is on still has a run ahead. A one-time one is done once its time was handled,
/// though it stays on.
pub async fn run_ahead(claude_dir: &Path, now: i64) -> bool {
    for s in load_all(claude_dir).await.0.iter().filter(|s| s.on) {
        let after = match s.when {
            When::Once { .. } => load_state(claude_dir, &s.id).await.map_or(0, |state| state.handled).max(s.since),
            When::Weekly { .. } => now,
        };
        if clock::next_due(s, after).is_some() {
            return true;
        }
    }
    false
}

/// The default only when there is no file: one that cannot be read may hold runs that are done.
pub async fn load_state(claude_dir: &Path, id: &str) -> io::Result<State> {
    let Some(folder) = folder(claude_dir, id) else { return Ok(State::default()) };
    match tokio::fs::read_to_string(folder.join("state.json")).await {
        // Not `?`: serde's own conversion calls a cut-off file `UnexpectedEof`.
        Ok(text) => serde_json::from_str(&text).map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e)),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(State::default()),
        Err(e) => Err(e),
    }
}

/// Nothing happens when the schedule was deleted: the folder is never made here.
pub async fn save_state(claude_dir: &Path, id: &str, s: &State) -> io::Result<()> {
    let Some(folder) = folder(claude_dir, id) else { return Ok(()) };
    match write_atomic_private(&folder.join("state.json"), &serde_json::to_string(s)?).await {
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(()),
        done => done,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::collect::sessions::tests::tempdir;
    use serde_json::{json, Value};

    /// 2026-12-30T00:00Z, which is 07:00 in Jakarta.
    const NOW: i64 = 1_798_588_800_000;

    fn job() -> Value {
        json!({
            "name": "Client data",
            "dir": std::env::temp_dir(),
            "model": "sonnet",
            "effort": "medium",
            "instructions": "Fetch the client data.",
            "when": {"days": ["mon", "tue", "wed", "thu", "fri", "sat", "sun"], "times": ["03:00"]},
            "timeZone": "Asia/Jakarta",
        })
    }

    fn with(key: &str, value: Value) -> Value {
        let mut j = job();
        j[key] = value;
        j
    }

    fn errors(claude_dir: &Path, j: &Value) -> Vec<String> {
        check(claude_dir, &j.to_string(), NOW).err().unwrap_or_default()
    }

    async fn saved(claude_dir: &Path, j: &Value, now: i64) -> Schedule {
        save(claude_dir, check(claude_dir, &j.to_string(), NOW).unwrap(), now).await.unwrap()
    }

    #[test]
    fn a_good_one_passes_and_gets_the_defaults() {
        let dir = tempdir("sched-good");
        let d = check(&dir, &job().to_string(), NOW).unwrap();
        assert_eq!((d.id, d.late.run, d.late.minutes), (None, true, 30));
    }

    #[test]
    fn each_bad_field_is_named() {
        let dir = tempdir("sched-fields");
        let file = dir.join("file");
        std::fs::write(&file, "").unwrap();
        let weekly = |days: Value, times: Value| json!({"days": days, "times": times});
        let bad: Vec<(&str, Value)> = vec![
            ("name", json!("")),
            ("name", json!("x".repeat(121))),
            ("name", json!("two\nlines")),
            ("name", Value::Null),
            ("dir", json!("tmp")),
            ("dir", json!("/no/such/cdash-folder")),
            ("dir", json!(file)),
            ("model", json!("gpt-4")),
            ("model", json!("terminal")),
            ("model", json!("codex:")),
            ("model", json!("opencode:")),
            ("effort", json!("ludicrous")),
            ("effort", json!(3)),
            ("variant", json!(3)),
            ("instructions", json!("")),
            ("instructions", json!("x".repeat(24_577))),
            // 8193 characters of three bytes each: the limit counts bytes.
            ("instructions", json!("€".repeat(8_193))),
            ("when", weekly(json!([]), json!(["03:00"]))),
            ("when", weekly(json!(["mon"]), json!([]))),
            ("when", weekly(json!(["monday"]), json!(["03:00"]))),
            ("when", weekly(json!(["mon"]), json!(["25:00"]))),
            ("when", weekly(json!(["mon"]), json!(["3:00"]))),
            ("when", weekly(json!(["mon"]), json!(["03:00:00"]))),
            ("when", json!({"once": "2026-12-29T03:00"})),
            ("when", json!({"once": "2026-12-30T06:59"})),
            ("when", json!({"once": "2027-02-30T03:00"})),
            ("when", json!({"once": "2027-01-04 03:00"})),
            ("when", json!({"monthly": 1})),
            ("when", json!({"once": "2027-01-04T03:00", "days": ["mon"]})),
            ("timeZone", json!("WIB")),
            ("timeZone", json!("Mars/Base")),
            ("timeZone", json!("Etc/Unknown")),
            ("late", json!({"minutes": 0})),
            ("late", json!({"minutes": 1441})),
            ("late", json!({"minute": 5})),
            ("late", json!(true)),
            ("id", json!("../x")),
            ("id", json!("0123ABCD")),
            ("id", json!("0123abcd")),
            ("colour", json!("red")),
        ];
        for (field, value) in bad {
            let got = errors(&dir, &with(field, value.clone()));
            assert!(got.len() == 1 && got[0].starts_with(&format!("{field}: ")), "{field} {value}: {got:?}");
        }
        for (field, value) in [
            ("name", json!("é".repeat(120))),
            ("instructions", json!("x".repeat(24_576))),
            ("when", json!({"once": "2026-12-30T07:01"})),
            ("late", json!({"run": false})),
            ("late", json!({"minutes": 1440})),
            ("timeZone", json!("UTC")),
        ] {
            assert_eq!(errors(&dir, &with(field, value)), Vec::<String>::new(), "{field}");
        }
    }

    #[test]
    fn what_is_not_one_object_says_so() {
        let dir = tempdir("sched-json");
        for text in ["{", "[]", "3"] {
            let got = check(&dir, text, NOW).err().unwrap();
            assert!(got.len() == 1 && got[0].contains("JSON"), "{got:?}");
        }
    }

    #[test]
    fn what_is_not_text_says_so() {
        let dir = tempdir("sched-text");
        for field in ["name", "dir", "model", "timeZone"] {
            for value in [json!(["opus"]), Value::Null] {
                let got = errors(&dir, &with(field, value));
                assert!(got.len() == 1 && got[0].starts_with(&format!("{field}: needs text: ")), "{got:?}");
            }
        }
    }

    #[test]
    fn bare_codex_does_not_offer_max() {
        let dir = tempdir("sched-max");
        let mut j = with("model", json!("codex"));
        j["effort"] = json!("max");
        assert_eq!(errors(&dir, &j), ["effort: \"max\" is not one of low, medium, high, xhigh; max needs codex:<model>"]);
        j["effort"] = json!(3);
        assert_eq!(errors(&dir, &j), ["effort: needs one of low, medium, high, xhigh as text, or leave it out"]);
    }

    #[test]
    fn two_bad_fields_give_two_messages() {
        let dir = tempdir("sched-two");
        let mut j = with("name", json!(""));
        j["model"] = json!("gpt-4");
        assert_eq!(errors(&dir, &j).len(), 2);
    }

    #[test]
    fn effort_and_variant_are_checked_as_the_tool_treats_them_at_launch() {
        let dir = tempdir("sched-effort");
        let errors = |model: &str, effort: &str| {
            let mut j = with("model", json!(model));
            j["effort"] = json!(effort);
            errors(&dir, &j).len()
        };
        assert_eq!(errors("opus", "max"), 0);
        assert_eq!(errors("codex", "high"), 0);
        assert_eq!(errors("codex", "max"), 1);
        assert_eq!(errors("codex", "ludicrous"), 1);
        // The tool's own catalog decides these, when the run starts.
        assert_eq!(errors("codex:gpt-b", "ultra"), 0);
        assert_eq!(errors("opencode:nvidia/x", "ultra"), 0);
    }

    #[test]
    fn days_and_times_are_kept_in_order_and_once() {
        let dir = tempdir("sched-order");
        let j = with("when", json!({"days": ["fri", "mon", "fri"], "times": ["12:00", "07:00", "12:00"]}));
        let d = check(&dir, &j.to_string(), NOW).unwrap();
        assert_eq!(serde_json::to_value(d.when).unwrap(), json!({"days": ["mon", "fri"], "times": ["07:00", "12:00"]}));
    }

    #[tokio::test]
    async fn what_load_gives_is_what_save_takes() {
        let dir = tempdir("sched-round");
        let s = saved(&dir, &job(), 1).await;
        let shown = serde_json::to_string(&load(&dir, &s.id).await.unwrap().unwrap()).unwrap();
        assert!(shown.contains("\"timeZone\":\"Asia/Jakarta\""), "{shown}");
        let d = check(&dir, &shown, NOW).unwrap();
        assert_eq!(d.id.as_deref(), Some(s.id.as_str()));
        let again = save(&dir, d, 2).await.unwrap();
        assert_eq!((again.id, again.since), (s.id, 2));
        assert_eq!(load_all(&dir).await.0.len(), 1);
    }

    #[tokio::test]
    async fn save_keeps_the_switch_of_an_existing_schedule() {
        let dir = tempdir("sched-switch");
        let s = saved(&dir, &with("on", json!(false)), 1).await;
        assert!(s.on, "a new one is on");
        switch(&dir, &s.id, false, 2).await.unwrap();
        let mut j = with("id", json!(s.id));
        j["on"] = json!(true);
        assert!(!saved(&dir, &j, 3).await.on);
        assert!(!load(&dir, &s.id).await.unwrap().unwrap().on);
    }

    #[tokio::test]
    async fn saving_and_switching_on_move_since_and_switching_off_does_not() {
        let dir = tempdir("sched-since");
        let s = saved(&dir, &job(), 1).await;
        let since = || async { load(&dir, &s.id).await.unwrap().unwrap().since };
        assert_eq!(since().await, 1);
        switch(&dir, &s.id, false, 2).await.unwrap();
        assert_eq!(since().await, 1);
        switch(&dir, &s.id, true, 3).await.unwrap();
        assert_eq!(since().await, 3);
        switch(&dir, &s.id, true, 4).await.unwrap();
        assert_eq!(since().await, 3, "it was on already");
        saved(&dir, &with("id", json!(s.id)), 5).await;
        assert_eq!(since().await, 5);
    }

    #[tokio::test]
    async fn one_broken_file_does_not_hide_the_others() {
        let dir = tempdir("sched-broken");
        assert!(load_all(&dir).await.0.is_empty());
        let s = saved(&dir, &job(), 1).await;
        let root = dir.join("cdash-schedules");
        std::fs::create_dir(root.join("deadbeef")).unwrap();
        std::fs::write(root.join("deadbeef/schedule.json"), "{").unwrap();
        std::fs::create_dir(root.join("0000000a")).unwrap();
        std::fs::create_dir(root.join("not-an-id")).unwrap();
        let (good, broken) = load_all(&dir).await;
        assert_eq!(good.iter().map(|g| &g.id).collect::<Vec<_>>(), [&s.id]);
        assert_eq!(broken, ["0000000a", "deadbeef"]);
    }

    #[tokio::test]
    async fn a_hand_edit_that_check_would_refuse_does_not_load() {
        let dir = tempdir("sched-hand");
        let s = saved(&dir, &job(), 1).await;
        let file = dir.join("cdash-schedules").join(&s.id).join("schedule.json");
        let good = serde_json::to_value(&s).unwrap();
        for (key, value) in [
            ("timeZone", json!("Mars/Base")),
            ("when", json!({"once": "2027-02-30T03:00"})),
            ("when", json!({"days": ["mon"], "times": ["03:00", "25:00"]})),
            ("when", json!({"days": [], "times": ["03:00"]})),
            ("when", json!({"days": ["mon"], "times": []})),
        ] {
            let mut edited = good.clone();
            edited[key] = value;
            std::fs::write(&file, edited.to_string()).unwrap();
            let e = load(&dir, &s.id).await.unwrap_err();
            assert_eq!(e.kind(), io::ErrorKind::InvalidData, "{edited}");
            assert_eq!(load_all(&dir).await, (vec![], vec![s.id.clone()]));
        }
        // `check` refuses a past date too, but a one-time schedule that ran has one: it loads.
        let mut edited = good.clone();
        edited["when"] = json!({"once": "2020-01-01T00:00"});
        std::fs::write(&file, edited.to_string()).unwrap();
        assert!(load(&dir, &s.id).await.unwrap().is_some());
    }

    #[tokio::test]
    async fn a_first_save_that_fails_leaves_nothing() {
        let dir = tempdir("sched-first");
        let s = saved(&dir, &job(), 1).await;
        let root = dir.join("cdash-schedules");
        let names = || std::fs::read_dir(&root).unwrap().map(|e| e.unwrap().file_name()).collect::<Vec<_>>();
        assert_eq!(names(), [s.id.as_str()]);
        // Its name is taken, so the new folder cannot get it.
        assert!(create(&dir, &Schedule { name: "other".into(), ..s.clone() }).await.is_err());
        assert_eq!(names(), [s.id.as_str()]);
        assert_eq!(load(&dir, &s.id).await.unwrap(), Some(s));
    }

    #[tokio::test]
    async fn what_is_being_made_or_is_gone_is_not_broken() {
        let dir = tempdir("sched-gone");
        let root = dir.join("cdash-schedules");
        std::fs::create_dir_all(root.join("0000000a.new")).unwrap();
        std::fs::create_dir_all(root.join("0000000b.deleted")).unwrap();
        // Listed, but no folder is there: what a delete during the listing leaves to see.
        std::os::unix::fs::symlink(dir.join("gone"), root.join("0000000c")).unwrap();
        assert_eq!(load_all(&dir).await, (vec![], vec![]));
    }

    #[tokio::test]
    async fn a_state_that_cannot_be_read_is_not_an_empty_one() {
        let dir = tempdir("sched-state");
        let s = saved(&dir, &job(), 1).await;
        let file = dir.join("cdash-schedules").join(&s.id).join("state.json");
        assert_eq!(load_state(&dir, &s.id).await.unwrap(), State::default(), "no file yet");
        for text in ["{", "", "null", r#"{"runs":[]}"#] {
            std::fs::write(&file, text).unwrap();
            let e = load_state(&dir, &s.id).await.unwrap_err();
            assert_eq!(e.kind(), io::ErrorKind::InvalidData, "{text:?}");
        }
        std::fs::remove_file(&file).unwrap();
        std::fs::create_dir(&file).unwrap(); // cannot be read, whoever asks
        assert!(load_state(&dir, &s.id).await.is_err());
        std::fs::remove_dir(&file).unwrap();

        std::fs::write(&file, r#"{"handled":7}"#).unwrap();
        assert_eq!(load_state(&dir, &s.id).await.unwrap(), State { handled: 7, runs: vec![] });
        std::fs::write(&file, r#"{"handled":7,"runs":[{"id":"a","started":3}],"later":1}"#).unwrap();
        let old = load_state(&dir, &s.id).await.unwrap();
        assert_eq!(old.runs, [Run { id: "a".into(), started: 3, ..Run::default() }]);
    }

    #[tokio::test]
    async fn files_are_private() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempdir("sched-private");
        let s = saved(&dir, &job(), 1).await;
        save_state(&dir, &s.id, &State::default()).await.unwrap();
        let folder = dir.join("cdash-schedules").join(&s.id);
        let mode = |p: &Path| std::fs::metadata(p).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode(&dir.join("cdash-schedules")), 0o700);
        assert_eq!(mode(&folder), 0o700);
        assert_eq!(mode(&folder.join("schedule.json")), 0o600);
        assert_eq!(mode(&folder.join("state.json")), 0o600);
    }

    #[tokio::test]
    async fn a_deleted_schedule_does_not_come_back() {
        let dir = tempdir("sched-delete");
        let s = saved(&dir, &job(), 1).await;
        let state = State { handled: 7, runs: vec![Run { id: "a".into(), outcome: Some(Outcome::Asked), ..Run::default() }] };
        save_state(&dir, &s.id, &state).await.unwrap();
        assert_eq!(load_state(&dir, &s.id).await.unwrap(), state);
        let d = check(&dir, &with("id", json!(s.id)).to_string(), NOW).unwrap();

        delete(&dir, &s.id).await.unwrap();
        save_state(&dir, &s.id, &state).await.unwrap();
        assert!(save(&dir, d, 2).await.is_err());
        assert!(switch(&dir, &s.id, true, 2).await.is_err());
        assert_eq!(std::fs::read_dir(dir.join("cdash-schedules")).unwrap().count(), 0);
        assert_eq!(load(&dir, &s.id).await.unwrap(), None);
        assert_eq!(load_state(&dir, &s.id).await.unwrap(), State::default());
    }

    #[tokio::test]
    async fn what_is_no_id_never_reaches_the_disk() {
        let dir = tempdir("sched-ids");
        // What `cdash-schedules/../x` would reach.
        std::fs::create_dir_all(dir.join("cdash-schedules")).unwrap();
        std::fs::create_dir(dir.join("x")).unwrap();
        std::fs::write(dir.join("x/state.json"), r#"{"handled":7,"runs":[]}"#).unwrap();
        assert_eq!(load(&dir, "../x").await.unwrap(), None);
        assert_eq!(load_state(&dir, "../x").await.unwrap(), State::default());
        save_state(&dir, "../x", &State::default()).await.unwrap();
        assert!(switch(&dir, "../x", true, 1).await.is_err());
        assert!(delete(&dir, "../x").await.is_err());
        assert_eq!(std::fs::read_to_string(dir.join("x/state.json")).unwrap(), r#"{"handled":7,"runs":[]}"#);
    }

    #[tokio::test]
    async fn a_run_is_ahead_of_a_schedule_that_is_on_and_not_done() {
        let dir = tempdir("sched-ahead");
        assert!(!run_ahead(&dir, NOW).await);
        let weekly = saved(&dir, &job(), NOW).await;
        assert!(run_ahead(&dir, NOW).await);
        switch(&dir, &weekly.id, false, NOW).await.unwrap();
        assert!(!run_ahead(&dir, NOW).await, "it is off");

        let once = saved(&dir, &with("when", json!({"once": "2027-01-04T03:00"})), NOW).await;
        let due = clock::next_due(&once, NOW).unwrap();
        assert!(run_ahead(&dir, NOW).await);
        assert!(run_ahead(&dir, due + 1).await, "due, and not handled yet");
        save_state(&dir, &once.id, &State { handled: due, ..State::default() }).await.unwrap();
        assert!(!run_ahead(&dir, due + 1).await, "done");

        // A state that cannot be read counts as not handled.
        let folder = folder(&dir, &once.id).unwrap();
        std::fs::write(folder.join("state.json"), "{").unwrap();
        assert!(run_ahead(&dir, due + 1).await);
        // Switched on again after its time, it never runs.
        switch(&dir, &once.id, false, due + 1).await.unwrap();
        switch(&dir, &once.id, true, due + 1).await.unwrap();
        assert!(!run_ahead(&dir, due + 1).await);
        // A schedule that cannot be read is skipped.
        std::fs::write(folder.join("schedule.json"), "{").unwrap();
        assert!(!run_ahead(&dir, NOW).await);
    }
}
