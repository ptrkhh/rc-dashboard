use super::ctx::Ctx;
use super::projects::PastRef;
use super::search::{claude_hit, other_hit};
use super::sessions::{claude_history, claude_name, collect_sessions, transcript_file, Resumable, RESUMABLE_MAX};
use super::summaries::Candidate;
use super::validate::model_alias;
use crate::parse::search::Query;
use crate::parse::transcript::REPLIES_MIN;
use serde::Serialize;
use std::collections::BTreeSet;
use std::sync::Arc;
use std::time::Duration;

/// How long `page` trusts the last list on which sessions run.
const RUNNING_TTL: Duration = Duration::from_secs(10);

pub struct Want<'a> {
    pub limit: usize,
    /// With one, `Found::resumable` holds the matches among all past sessions.
    pub query: Option<&'a Query>,
    /// Only the sessions of this folder; "" is those without one.
    pub dir: Option<&'a str>,
    /// Only sessions last used before this time, and no pinned ones: they came with the first page.
    // shortcut: of two sessions with the same `ts` at a page's end the second is never listed; send the sid along if that shows.
    pub before: Option<f64>,
    /// One page of the list: scanned until it is full, and the summaries still to be made stay as the last list left them.
    pub page: bool,
}

pub struct Found {
    pub pinned: Vec<Resumable>,
    pub resumable: Vec<Resumable>,
    /// Every session `dir` and `before` allow, whatever `limit` and `query` say.
    pub refs: Vec<PastRef>,
    pub pins: BTreeSet<String>,
}

/// The past sessions, newest first. The sessions in `ctx.running_sids` are left out.
pub async fn past_sessions(ctx: &Arc<Ctx>, want: &Want<'_>) -> Found {
    let &Want { limit, query, dir, before, page } = want;
    let running_sids = ctx.running_sids.lock().unwrap_or_else(|e| e.into_inner()).clone().map(|(_, sids)| sids).unwrap_or_default();
    let pins = super::pins::read_pins(ctx).await.unwrap_or_else(|e| {
        ctx.host.log.push(format!("Could not read pinned conversations: {e}"));
        Default::default()
    });

    let hidden = |sid: &str| {
        running_sids.contains(sid) || ctx.purged.lock().unwrap_or_else(|e| e.into_inner()).contains(sid)
    };
    let wanted = |sid: &str, folder: &Option<String>, ts: f64| {
        dir.is_none_or(|d| folder.as_deref().unwrap_or("") == d) && before.is_none_or(|b| ts < b && !pins.contains(sid))
    };
    let mut groups = claude_history(ctx).await;
    groups.retain(|g| wanted(&g.sid, &g.cwd, g.ts));
    // Every past session, on the page or not, is a fill-in candidate so that search can match its
    // summary. Paths only: the worker reads each transcript once, never this refresh.
    let mut fill = Vec::new();
    let mut refs = Vec::new();
    for g in groups.iter().filter(|g| !hidden(&g.sid)) {
        let source = transcript_file(ctx, g);
        // A pinned one counts with any number of replies, so nobody has to read it; without a conversation it is not listed.
        let counts = pins.contains(&g.sid) && tokio::fs::try_exists(&source).await.unwrap_or(false);
        refs.push(PastRef { dir: g.cwd.clone().unwrap_or_default(), ts: g.ts, transcript: (!counts).then(|| source.clone()) });
        fill.push((g.ts, Candidate { source, claude: true }));
    }
    let mut resumable = Vec::new();
    let mut ordinary = 0;
    let mut candidates = 0;
    // Scan three candidates per entry wanted, so ghosts (history without a
    // transcript) and abandoned starts do not starve the list. A page and a search
    // have no such budget: they would end with sessions left.
    // shortcut: a page that passes hundreds of short sessions empties the 200-entry transcript cache and the next list parses its own again, count replies outside that cache if it shows.
    for g in groups {
        let pinned = pins.contains(&g.sid);
        let mut hit = None;
        if let Some(q) = query {
            if hidden(&g.sid) { continue; }
            hit = claude_hit(ctx, q, &g).await;
            if hit.is_none() && !pinned { continue; }
        }
        if !pinned {
            if ordinary >= limit || (!page && query.is_none() && candidates >= limit.saturating_mul(3)) { continue; }
            candidates += 1;
        }
        if hidden(&g.sid) {
            continue;
        }
        let file = transcript_file(ctx, &g);
        let Some(t) = ctx.transcripts.get(&file).await else { continue };
        if !pinned && t.assistant_count < REPLIES_MIN {
            continue;
        }
        let model = t.model.as_deref().and_then(model_alias).map(str::to_owned);
        if !pinned { ordinary += 1; }
        let display_name = Some(claude_name(ctx, &g).await);
        resumable.push(Resumable {
            display_name,
            sid: g.sid,
            dir: g.cwd,
            ts: g.ts,
            branch: t.branch.clone(),
            prompts: g.prompts,
            model: model.clone(),
            model_id: model,
            effort: t.effort.clone(),
            variant: None,
            summary: None,
            source_file: Some(file),
            matched: hit.is_some(),
            match_line: hit.and_then(|h| h.line),
        });
    }

    let mut others = super::codex::history(ctx).await;
    others.extend(super::opencode::history(ctx).await);
    for mut s in others {
        if hidden(&s.sid) || !wanted(&s.sid, &s.dir, s.ts) { continue; }
        refs.push(PastRef { dir: s.dir.clone().unwrap_or_default(), ts: s.ts, transcript: None });
        if let Some(source) = s.source_file.as_ref().filter(|p| p.is_absolute()) {
            fill.push((s.ts, Candidate { source: source.clone(), claude: false }));
        }
        if let Some(q) = query {
            let hit = other_hit(ctx, q, &s).await;
            if hit.is_none() && !pins.contains(&s.sid) { continue; }
            s.matched = hit.is_some();
            s.match_line = hit.and_then(|h| h.line);
        }
        resumable.push(s);
    }
    resumable.sort_by(|a, b| b.ts.total_cmp(&a.ts));
    let (mut pinned, mut resumable): (Vec<_>, Vec<_>) = resumable.into_iter().partition(|s| pins.contains(&s.sid));
    resumable.truncate(limit);
    super::summaries::SummaryCache::attach(ctx, &mut pinned).await;
    // A search lists many sessions; none of them may queue a model job.
    match query {
        Some(_) => super::summaries::SummaryCache::attach_saved(ctx, &mut resumable).await,
        None => super::summaries::SummaryCache::attach(ctx, &mut resumable).await,
    }
    // After `attach`, so what is on screen is queued first. It replaces the
    // whole list, so the sessions of one page must not go in.
    if !page {
        fill.sort_by(|a, b| b.0.total_cmp(&a.0));
        super::summaries::SummaryCache::fill_in(ctx, fill.into_iter().map(|(_, c)| c).collect());
    }
    for session in pinned.iter_mut().chain(resumable.iter_mut()) {
        if session.summary.is_none()
            && session.model_id.as_deref().is_some_and(|m| m.starts_with("codex"))
        {
            if let Some(file) = session.source_file.as_ref().filter(|p| p.is_absolute()) {
                if let Some(transcript) = ctx.transcripts.get(file).await {
                    session.prompts = transcript.prompts;
                }
            }
        }
    }
    Found { pinned, resumable, refs, pins }
}

#[derive(Serialize)]
pub struct Page {
    pub pinned: Vec<Resumable>,
    pub sessions: Vec<Resumable>,
    pub more: bool,
}

/// The past sessions of one folder, or of all, newest first. The next page starts `before` the last one's `ts`.
pub async fn page(ctx: &Arc<Ctx>, dir: Option<&str>, before: Option<f64>) -> Page {
    // Resuming a running session starts a second copy, and a hidden page asks for no lists.
    if ctx.running_sids.lock().unwrap_or_else(|e| e.into_inner()).as_ref().is_none_or(|(at, _)| at.elapsed() >= RUNNING_TTL) {
        collect_sessions(ctx, 0, None).await;
    }
    let want = Want { limit: RESUMABLE_MAX + 1, query: None, dir, before, page: true };
    let Found { pinned, resumable: mut sessions, .. } = past_sessions(ctx, &want).await;
    let more = sessions.len() > RESUMABLE_MAX;
    sessions.truncate(RESUMABLE_MAX);
    Page { pinned, sessions, more }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::collect::sessions::tests::{quiet, seed, tempdir};
    use std::collections::HashSet;
    use std::time::Instant;

    #[tokio::test]
    async fn a_projects_past_sessions_come_in_pages_with_its_pins_first() {
        let d = tempdir("past");
        let mut hist = String::new();
        for i in 0..45 { hist.push_str(&seed(&d, &format!("a{i:02}"), "/a", 1000 + i, 3)); }
        for i in 0..80 { hist.push_str(&format!("{{\"sessionId\":\"ghost{i}\",\"project\":\"/a\",\"timestamp\":{},\"display\":\"x\"}}\n", 1021 + i % 3)); }
        hist.push_str(&seed(&d, "b00", "/b", 5000, 3));
        hist.push_str(&seed(&d, "short", "/a", 6000, 2));
        std::fs::write(d.join("history.jsonl"), hist).unwrap();
        std::fs::write(d.join("cdash-pins.json"), r#"["a03","b00"]"#).unwrap();
        let ctx = quiet(d, "");
        let sids = |v: &[Resumable]| v.iter().map(|s| s.sid.clone()).collect::<Vec<_>>();
        let one = page(&ctx, Some("/a"), None).await;
        assert_eq!((sids(&one.pinned), one.sessions.len(), one.sessions[0].sid.as_str(), one.more), (vec!["a03".into()], 20, "a44", true));
        let two = page(&ctx, Some("/a"), Some(one.sessions[19].ts)).await;
        assert_eq!((two.pinned.len(), two.sessions[0].sid.as_str(), two.sessions.len(), two.more), (0, "a24", 20, true), "history without a conversation ends no page");
        let three = page(&ctx, Some("/a"), Some(two.sessions[19].ts)).await;
        assert_eq!((sids(&three.sessions), three.more), (vec!["a04".into(), "a02".into(), "a01".into(), "a00".into()], false));
    }

    #[tokio::test]
    async fn all_past_sessions_come_in_pages_to_the_oldest() {
        let d = tempdir("past-all");
        let dirs = ["/a", "/b", "/c"];
        let mut hist = String::new();
        for i in 0..45 { hist.push_str(&seed(&d, &format!("s{i:02}"), dirs[i % 3], 1000 + 10 * i as i64, 3)); }
        for i in 0..200 { hist.push_str(&format!("{{\"sessionId\":\"ghost{i}\",\"project\":\"/a\",\"timestamp\":{},\"display\":\"x\"}}\n", 1001 + 2 * i)); }
        for (i, dir) in dirs.iter().enumerate() { hist.push_str(&seed(&d, &format!("pin{i}"), dir, i as i64, 3)); }
        std::fs::write(d.join("history.jsonl"), hist).unwrap();
        std::fs::write(d.join("cdash-pins.json"), r#"["pin0","pin1","pin2"]"#).unwrap();
        let ctx = quiet(d, "");
        let (mut before, mut got) = (None, Vec::new());
        for (pinned, sessions, more) in [(3, 20, true), (0, 20, true), (0, 5, false)] {
            let p = page(&ctx, None, before).await;
            assert_eq!((p.pinned.len(), p.sessions.len(), p.more), (pinned, sessions, more), "before {before:?}");
            before = p.sessions.last().map(|s| s.ts);
            got.extend(p.pinned.into_iter().chain(p.sessions).map(|s| s.sid));
        }
        let want: Vec<_> = (0..3).rev().map(|i| format!("pin{i}")).chain((0..45).rev().map(|i| format!("s{i:02}"))).collect();
        assert_eq!(got, want, "each once, the newest first");
    }

    #[tokio::test]
    async fn a_page_mixes_the_tools_of_one_folder_and_leaves_running_sessions_out() {
        let d = tempdir("past-tools");
        let hist = seed(&d, "run", "/proj", 500, 3) + &seed(&d, "old", "/proj", 100, 3)
            + &seed(&d, "nowhere", "", 50, 3).replace(r#""project":"","#, "");
        std::fs::write(d.join("history.jsonl"), hist).unwrap();
        std::fs::write(d.join("sessions/4242.json"), r#"{"sessionId":"run","cwd":"/proj"}"#).unwrap();
        let ctx = quiet(d, "cdash-a|4242|1785050000||/proj");
        let thread = |sid: &str, dir: &str, ts: i64| serde_json::json!({"sid": sid, "dir": dir, "ts": ts, "prompts": []});
        let codex = serde_json::json!([thread("c1", "/proj", 300), thread("c2", "/proj/sub", 250), thread("c3", "", 60)]);
        *ctx.codex_threads.lock().await = Some((Instant::now(), serde_json::from_value(codex).unwrap()));
        let opencode = serde_json::json!([thread("ses_1", "/proj", 200), thread("ses_2", "/other", 150)]);
        *ctx.opencode_threads.lock().await = Some((Instant::now(), serde_json::from_value(opencode).unwrap()));
        for (dir, want) in [("/proj", vec!["c1", "ses_1", "old"]), ("", vec!["c3", "nowhere"]), ("/pro", vec![])] {
            let r = serde_json::to_value(page(&ctx, Some(dir), None).await).unwrap();
            let got: Vec<_> = r["sessions"].as_array().unwrap().iter().map(|s| s["sid"].as_str().unwrap()).collect();
            assert_eq!((got, &r["pinned"], &r["more"]), (want, &serde_json::json!([]), &serde_json::json!(false)), "{dir}");
        }
    }

    #[tokio::test]
    async fn a_session_started_since_the_last_list_is_not_a_past_one() {
        let d = tempdir("past-started");
        std::fs::write(d.join("history.jsonl"), seed(&d, "run", "/proj", 500, 3) + &seed(&d, "ended", "/proj", 100, 3)).unwrap();
        std::fs::write(d.join("sessions/4242.json"), r#"{"sessionId":"run","cwd":"/proj"}"#).unwrap();
        let ctx = quiet(d, "cdash-a|4242|1785050000||/proj");
        for (age, listed, running) in [(0, "run", "ended"), (11, "ended", "run")] {
            let then = Instant::now().checked_sub(Duration::from_secs(age)).unwrap();
            *ctx.running_sids.lock().unwrap() = Some((then, HashSet::from(["ended".to_string()])));
            let got: Vec<_> = page(&ctx, Some("/proj"), None).await.sessions.into_iter().map(|s| s.sid).collect();
            assert_eq!(got, [listed], "a set {age} s old");
            let (at, sids) = ctx.running_sids.lock().unwrap().clone().unwrap();
            assert_eq!((at == then, sids), (age == 0, HashSet::from([running.to_string()])), "a set {age} s old");
        }
    }

    #[tokio::test]
    async fn a_session_that_changed_its_folder_is_listed_where_its_conversation_is() {
        let d = tempdir("past-moved");
        let went = |sid: &str, dir: &str, ts: i64| format!("{{\"sessionId\":\"{sid}\",\"project\":\"{dir}\",\"timestamp\":{ts},\"display\":\"look in the attic\"}}\n");
        // "stayed" was resumed in its new folder and has a conversation in both; "ghost" has none.
        let hist = seed(&d, "moved", "/proj", 100, 3) + &went("moved", "/proj/tree", 200) + &went("moved", "/proj/tree/deep", 300)
            + &seed(&d, "stayed", "/proj", 100, 3) + &seed(&d, "stayed", "/new", 250, 3)
            + &went("ghost", "/proj", 100) + &went("ghost", "/new", 400);
        std::fs::write(d.join("history.jsonl"), hist).unwrap();
        let ctx = quiet(d, "");
        let listed = |v: Vec<Resumable>| v.into_iter().map(|s| (s.sid, s.dir.unwrap(), s.ts)).collect::<Vec<_>>();
        let moved = vec![("moved".to_string(), "/proj".to_string(), 300.0)];
        assert_eq!(listed(page(&ctx, None, None).await.sessions), [moved.clone(), vec![("stayed".into(), "/new".into(), 250.0)]].concat());
        assert_eq!(listed(page(&ctx, Some("/proj"), None).await.sessions), moved);
        assert!(page(&ctx, Some("/proj/tree/deep"), None).await.sessions.is_empty());
        let query = Query::parse("attic").unwrap();
        assert_eq!(listed(collect_sessions(&ctx, 20, Some(&query)).await.resumable), moved);
    }

    #[tokio::test]
    async fn a_byte_in_the_history_that_is_no_text_hides_no_session() {
        const SID: &str = "2f8a1c94-3b7e-4d51-9a02-6c5f8e1b7d34";
        let d = tempdir("past-bytes");
        let hist = [seed(&d, SID, "/proj", 100, 3).as_bytes(), b"{\"display\":\"\xff\"}\n"].concat();
        std::fs::write(d.join("history.jsonl"), hist).unwrap();
        let ctx = quiet(d, "");
        assert_eq!(page(&ctx, Some("/proj"), None).await.sessions.len(), 1);
        assert_eq!(collect_sessions(&ctx, 20, None).await.projects.len(), 1);
        crate::collect::spawn::resume_session(&ctx, SID, None, None, None).await.expect("its folder is known");
    }

    #[tokio::test]
    async fn a_session_that_was_just_ended_is_a_past_one() {
        let d = tempdir("past-ended");
        std::fs::write(d.join("history.jsonl"), seed(&d, "ended", "/proj", 100, 3)).unwrap();
        let ctx = quiet(d, "");
        *ctx.running_sids.lock().unwrap() = Some((Instant::now(), HashSet::from(["ended".to_string()])));
        assert!(page(&ctx, Some("/proj"), None).await.sessions.is_empty(), "it still runs");
        crate::collect::spawn::kill_session(&ctx, "cdash-a").await.unwrap();
        let got: Vec<_> = page(&ctx, Some("/proj"), None).await.sessions.into_iter().map(|s| s.sid).collect();
        assert_eq!(got, ["ended"]);
    }
}
