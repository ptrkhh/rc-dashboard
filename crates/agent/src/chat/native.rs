//! The Codex and OpenCode engine: NDJSON over the supervisor's unix socket.
//! The supervisor (`chat-feed.mjs`) numbers events and replays from a
//! position, so this side only remembers the last position and epoch it saw.

use super::hub::{Answer, AsideChunk, Attachment, Engine, EngineMsg, NotSent, Sent, ToAgent, NO_ANSWER};
use super::sub::pass_on;
use crate::host::log::LogBuffer;
use serde::Serialize;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::unix::OwnedWriteHalf;
use tokio::net::UnixStream;
use tokio::sync::{mpsc, oneshot};

/// How long a send waits for its ack, and a page for the source.
pub(crate) const ACK_WAIT: Duration = Duration::from_secs(10);
/// It was asked, and can have done it all the same.
const RETRY: Duration = Duration::from_secs(1);
/// Consecutive failed connects before the session counts as gone.
const GIVE_UP: u32 = 5;

#[derive(Serialize)]
struct Hello<'a> {
    after: u64,
    epoch: Option<&'a str>,
    /// Whose feed: a subagent's, or the session's own.
    #[serde(skip_serializing_if = "Option::is_none")]
    agent: Option<&'a str>,
}

#[derive(Serialize)]
struct SendFrame<'a> {
    t: &'static str,
    cid: &'a str,
    text: &'a str,
    steer: bool,
    #[serde(skip_serializing_if = "<[Attachment]>::is_empty")]
    files: &'a [Attachment],
}

type Acks = Mutex<HashMap<String, oneshot::Sender<Result<Sent, NotSent>>>>;

type Reqs = Mutex<HashMap<u64, oneshot::Sender<Result<Value, String>>>>;

struct Shared {
    reqs: Reqs,
    /// Side questions in flight, by id; `done` or a dropped connection removes them.
    asides: Mutex<HashMap<String, mpsc::Sender<AsideChunk>>>,
    next_rid: AtomicU64,
    writer: tokio::sync::Mutex<Option<OwnedWriteHalf>>,
    acks: Acks,
    /// The supervisor's epoch the reader last saw.
    epoch: Mutex<Option<String>>,
}

pub struct NativeEngine {
    shared: Arc<Shared>,
    sock: PathBuf,
    agent: Option<String>,
}

impl NativeEngine {
    async fn write(&self, line: String) -> Result<(), String> {
        let mut w = self.shared.writer.lock().await;
        let Some(w) = w.as_mut() else { return Err("not connected".into()) };
        w.write_all(format!("{line}\n").as_bytes()).await.map_err(|_| "not connected".to_string())
    }

    /// One request/response round trip; concurrent requests are matched by `rid`.
    pub async fn request(&self, op: &str, fields: Value) -> Result<Value, String> {
        let rid = self.shared.next_rid.fetch_add(1, Ordering::Relaxed);
        let mut frame = if fields.is_object() { fields } else { json!({}) };
        frame["t"] = json!("req");
        frame["rid"] = json!(rid);
        frame["op"] = json!(op);
        let (tx, rx) = oneshot::channel();
        self.shared.reqs.lock().unwrap_or_else(|e| e.into_inner()).insert(rid, tx);
        if let Err(e) = self.write(frame.to_string()).await {
            self.shared.reqs.lock().unwrap_or_else(|e| e.into_inner()).remove(&rid);
            return Err(e);
        }
        match tokio::time::timeout(ACK_WAIT, rx).await {
            Ok(Ok(r)) => r,
            Ok(Err(_)) => Err(NO_ANSWER.into()),
            Err(_) => {
                self.shared.reqs.lock().unwrap_or_else(|e| e.into_inner()).remove(&rid);
                Err(NO_ANSWER.into())
            }
        }
    }
}

impl Engine for NativeEngine {
    async fn send(&self, text: &str, steer: bool, cid: &str, files: &[Attachment]) -> Result<Sent, NotSent> {
        // A request to pass something on has no `cid`. A late answer to one must not count for the next.
        let own = cid.is_empty().then(|| format!("pass-{}", self.shared.next_rid.fetch_add(1, Ordering::Relaxed)));
        let cid = own.as_deref().unwrap_or(cid);
        // It may have arrived, and called refused it would be sent again. The record shows whether it did.
        let lost = |e: &str| if own.is_some() { Ok(Sent::Unconfirmed) } else { Err(NotSent::from(e)) };
        let (tx, rx) = oneshot::channel();
        self.shared.acks.lock().unwrap_or_else(|e| e.into_inner()).insert(cid.to_string(), tx);
        let line = serde_json::to_string(&SendFrame { t: "send", cid, text, steer, files }).map_err(|e| e.to_string())?;
        if let Err(e) = self.write(line).await {
            self.shared.acks.lock().unwrap_or_else(|e| e.into_inner()).remove(cid);
            return Err(e.into());
        }
        match tokio::time::timeout(ACK_WAIT, rx).await {
            // The supervisor's own API confirmed it: the hub need not wait for the record.
            Ok(Ok(r)) => r,
            // The connection dropped, but the text had left.
            Ok(Err(_)) => lost(NO_ANSWER),
            Err(_) => {
                self.shared.acks.lock().unwrap_or_else(|e| e.into_inner()).remove(cid);
                lost(NO_ANSWER)
            }
        }
    }

    async fn stop(&self) -> Result<(), String> {
        self.write(r#"{"t":"stop"}"#.into()).await
    }

    async fn to_agent(&self, id: &str, text: &str) -> Result<ToAgent, String> {
        let taken = match self.request("agent_send", json!({"id": id, "text": text})).await {
            // "timed out" is what the supervisor says of an operation that it still waits for.
            Err(e) if [NO_ANSWER, "timed out"].contains(&e.as_str()) => return Ok(ToAgent::Unsure),
            r => r?,
        };
        if taken["typed"] == true {
            return Ok(ToAgent::Typed);
        }
        if taken["unsure"] == true {
            return Ok(ToAgent::Unsure);
        }
        let path = taken["path"].as_str().ok_or("not supported")?;
        Ok(ToAgent::PassOn(pass_on(id, Some(path), text)))
    }

    async fn answer(&self, id: &str, a: &Answer) -> Result<(), String> {
        self.request("answer", json!({"id": id, "answer": a})).await.map(|_| ())
    }

    async fn set(&self, what: &str, value: &Value) -> Result<(), String> {
        self.request("set", json!({"what": what, "value": value})).await.map(|_| ())
    }

    async fn menu(&self) -> Value {
        self.request("menu", json!({})).await.unwrap_or_else(|_| json!({}))
    }

    async fn rewind(&self, uuid: &str, files: bool) -> Result<String, String> {
        let data = self.request("rewind", json!({"uuid": uuid, "files": files})).await?;
        Ok(data["text"].as_str().unwrap_or_default().to_string())
    }

    async fn rewind_undo(&self) -> Result<(), String> {
        self.request("rewind_undo", json!({})).await.map(|_| ())
    }

    async fn aside(&self, id: &str, text: &str) -> Result<mpsc::Receiver<AsideChunk>, String> {
        let (tx, rx) = mpsc::channel(64);
        self.shared.asides.lock().unwrap_or_else(|e| e.into_inner()).insert(id.to_string(), tx);
        if let Err(e) = self.request("aside", json!({"id": id, "text": text})).await {
            self.shared.asides.lock().unwrap_or_else(|e| e.into_inner()).remove(id);
            return Err(e);
        }
        Ok(rx)
    }

    async fn aside_cancel(&self, id: &str) {
        self.shared.asides.lock().unwrap_or_else(|e| e.into_inner()).remove(id);
        let _ = self.request("aside_cancel", json!({"id": id})).await;
    }

    /// A second connection that resumes after `from - 1`; the supervisor's
    /// replay ends with its `state` line. The hub bounds how long it waits.
    async fn history(&self, from: u64, to: u64) -> Result<Vec<Value>, String> {
        let epoch = self.shared.epoch.lock().unwrap_or_else(|e| e.into_inner()).clone().ok_or("not connected")?;
        let (r, mut w) = UnixStream::connect(&self.sock).await.map_err(|e| e.to_string())?.into_split();
        let hello = serde_json::to_string(&Hello { after: from.saturating_sub(1), epoch: Some(&epoch), agent: self.agent.as_deref() }).map_err(|e| e.to_string())?;
        w.write_all(format!("{hello}\n").as_bytes()).await.map_err(|e| e.to_string())?;
        let (mut lines, mut out) = (BufReader::new(r).lines(), Vec::new());
        while let Ok(Some(line)) = lines.next_line().await {
            let Ok(mut v) = serde_json::from_str::<Value>(&line) else { continue };
            match v["t"].as_str() {
                Some("hello") if v["epoch"].as_str() != Some(epoch.as_str()) => return Err("the session restarted".to_string()),
                Some("ev") => {
                    let seq = v["seq"].as_u64().unwrap_or(0);
                    if (from..=to).contains(&seq) {
                        out.push(v["ev"].take());
                    }
                    if seq >= to {
                        break;
                    }
                }
                Some("state") => break,
                _ => {}
            }
        }
        Ok(out)
    }
}

/// Reads the session's own feed, or with `agent` that of its subagent. The first message of a subagent's is then a `Sub`
/// with its title, or `Ended` if the supervisor does not know it.
pub fn start(sock: PathBuf, log: Arc<LogBuffer>, name: String, agent: Option<String>) -> (NativeEngine, mpsc::Receiver<EngineMsg>) {
    // Roomy: the hub reads this channel while it waits on an ack the reader
    // routes, and Codex streams deltas.
    let (tx, rx) = mpsc::channel(4096);
    let shared = Arc::new(Shared { reqs: Mutex::new(HashMap::new()), asides: Mutex::new(HashMap::new()), next_rid: AtomicU64::new(1), writer: tokio::sync::Mutex::new(None), acks: Mutex::new(HashMap::new()), epoch: Mutex::new(None) });
    tokio::spawn(run(sock.clone(), Arc::clone(&shared), tx, log, name, agent.clone()));
    (NativeEngine { shared, sock, agent }, rx)
}

async fn run(sock: PathBuf, shared: Arc<Shared>, tx: mpsc::Sender<EngineMsg>, log: Arc<LogBuffer>, name: String, agent: Option<String>) {
    let mut after = 0u64;
    let mut epoch: Option<String> = None;
    let mut failures = 0;
    let mut can = false;
    loop {
        let stream = match UnixStream::connect(&sock).await {
            Ok(s) => s,
            Err(e) => {
                failures += 1;
                if failures >= GIVE_UP {
                    log.push(format!("chat feed gone {name}: {e}"));
                    let _ = tx.send(EngineMsg::Ended).await;
                    return;
                }
                tokio::time::sleep(RETRY).await;
                continue;
            }
        };
        failures = 0;
        let (r, mut w) = stream.into_split();
        // A subagent's writer waits here until the feed has said that it is the subagent's.
        let mut unproven = None;
        {
            // Stored before the first line goes out, so a send right after the
            // supervisor's hello finds the connection.
            let mut slot = shared.writer.lock().await;
            let hello = serde_json::to_string(&Hello { after, epoch: epoch.as_deref(), agent: agent.as_deref() }).unwrap_or_default();
            if w.write_all(format!("{hello}\n").as_bytes()).await.is_ok() {
                *(if agent.is_some() { &mut unproven } else { &mut *slot }) = Some(w);
            }
        }
        let mut lines = BufReader::new(r).lines();
        let (mut greeted, mut stranger) = (false, false);
        loop {
            let line = tokio::select! {
                line = lines.next_line() => line,
                // The supervisor keeps a subagent's feed for as long as somebody reads it.
                _ = tx.closed() => break,
            };
            let Ok(Some(line)) = line else { break };
            let Ok(mut v) = serde_json::from_str::<Value>(&line) else { continue };
            if let (Some(id), false) = (&agent, std::mem::replace(&mut greeted, true)) {
                // A supervisor started before this version shows everyone the session's own conversation.
                stranger = v["t"] != "hello" || v["agent"] != id.as_str();
                if stranger {
                    break;
                }
                *shared.writer.lock().await = unproven.take();
                if tx.send(EngineMsg::Sub(json!({"title":v["title"]}))).await.is_err() {
                    break;
                }
            }
            let msg = match v["t"].as_str() {
                Some("hello") => {
                    let e = v["epoch"].as_str().map(str::to_string);
                    let replaced = epoch.is_some() && e != epoch;
                    epoch = e;
                    shared.epoch.lock().unwrap_or_else(|e| e.into_inner()).clone_from(&epoch);
                    if agent.is_none() && can != (v["agents"] == true) {
                        can = !can;
                        if tx.send(EngineMsg::Agents(can)).await.is_err() {
                            break;
                        }
                    }
                    if !replaced {
                        continue;
                    }
                    // A new supervisor: its positions start again.
                    after = 0;
                    EngineMsg::Reset
                }
                Some("ev") => {
                    let seq = v["seq"].as_u64().unwrap_or(0);
                    if seq <= after {
                        continue;
                    }
                    after = seq;
                    EngineMsg::Ev(v["ev"].take())
                }
                Some("state") => EngineMsg::Status {
                    working: v["working"].as_bool().unwrap_or(false),
                    waiting: v["waiting"].as_bool().unwrap_or(false),
                    waiting_for: None,
                },
                Some("asks") => EngineMsg::Asks(v["asks"].as_array().cloned().unwrap_or_default()),
                Some("settings") => EngineMsg::Settings(v["settings"].take()),
                Some("usage") => EngineMsg::Usage(v["usage"].take()),
                Some("tasks") => EngineMsg::Tasks(v["tasks"].as_array().cloned().unwrap_or_default()),
                Some("waits") => EngineMsg::Waits(v["waits"].as_array().cloned().unwrap_or_default()),
                Some("aside") => {
                    let id = v["id"].as_str().unwrap_or_default();
                    let done = v["done"] == true;
                    let sender = {
                        let mut asides = shared.asides.lock().unwrap_or_else(|e| e.into_inner());
                        if done { asides.remove(id) } else { asides.get(id).cloned() }
                    };
                    if let Some(tx) = sender {
                        let chunk = AsideChunk { text: v["text"].as_str().unwrap_or_default().to_string(), done, error: v["error"].as_str().map(str::to_string) };
                        // Never wait on the asker: this reader also routes the hub's responses.
                        // A full or closed channel drops the sender, which the socket reads as a failure.
                        if tx.try_send(chunk).is_err() {
                            shared.asides.lock().unwrap_or_else(|e| e.into_inner()).remove(id);
                        }
                    }
                    continue;
                }
                Some("res") => {
                    let waiter = v["rid"].as_u64().and_then(|rid| shared.reqs.lock().unwrap_or_else(|e| e.into_inner()).remove(&rid));
                    if let Some(w) = waiter {
                        let result = if v["ok"] == true { Ok(v["data"].take()) } else { Err(v["error"].as_str().unwrap_or("failed").to_string()) };
                        let _ = w.send(result);
                    }
                    continue;
                }
                Some("ready") => EngineMsg::Ready,
                Some("delta") => EngineMsg::Delta {
                    id: v["id"].as_str().unwrap_or_default().to_string(),
                    text: v["text"].as_str().unwrap_or_default().to_string(),
                },
                Some("ack") => {
                    let cid = v["cid"].as_str().unwrap_or_default();
                    let waiter = shared.acks.lock().unwrap_or_else(|e| e.into_inner()).remove(cid);
                    if let Some(w) = waiter {
                        let error = v["error"].as_str().unwrap_or("not sent");
                        let result = if v["ok"] == true {
                            Ok(if v["done"] == true { Sent::Done } else { Sent::Confirmed })
                        } else {
                            let unknown = v["unknown"] == true;
                            if unknown {
                                log.push(format!("chat send unanswered {name}: {error}"));
                            }
                            Err(NotSent { why: error.into(), unknown })
                        };
                        let _ = w.send(result);
                    }
                    continue;
                }
                _ => continue,
            };
            if tx.send(msg).await.is_err() {
                break; // the hub is gone
            }
        }
        *shared.writer.lock().await = None;
        // Waiters for acks on the dropped connection learn it at once.
        shared.acks.lock().unwrap_or_else(|e| e.into_inner()).clear();
        shared.reqs.lock().unwrap_or_else(|e| e.into_inner()).clear();
        // Dropping the senders ends pending side answers (the socket reads that as a failure).
        shared.asides.lock().unwrap_or_else(|e| e.into_inner()).clear();
        if tx.is_closed() {
            return;
        }
        drop((lines, unproven));
        if stranger {
            log.push(format!("chat feed of another conversation {name}"));
            let _ = tx.send(EngineMsg::Unreadable).await;
            let _ = tx.send(EngineMsg::Ready).await;
            return tx.closed().await;
        }
        if agent.is_some() && !greeted {
            // It was hung up on: no subagent of this session has that id.
            let _ = tx.send(EngineMsg::Ended).await;
            return;
        }
        tokio::time::sleep(RETRY).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::chat::sub::pass_on;
    use crate::chat::tmux_io::tests::tempfile_path;
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
    use tokio::net::UnixListener;

    fn log() -> Arc<LogBuffer> {
        Arc::new(LogBuffer::new())
    }

    /// The supervisor side, driven line by line by the test.
    struct FakeSup {
        listener: UnixListener,
        conn: Option<(BufReader<tokio::net::unix::OwnedReadHalf>, tokio::net::unix::OwnedWriteHalf)>,
    }
    impl FakeSup {
        async fn conn(&mut self) -> &mut (BufReader<tokio::net::unix::OwnedReadHalf>, tokio::net::unix::OwnedWriteHalf) {
            if self.conn.is_none() {
                let (s, _) = tokio::time::timeout(std::time::Duration::from_secs(30), self.listener.accept()).await.expect("the engine connects").unwrap();
                let (r, w) = s.into_split();
                self.conn = Some((BufReader::new(r), w));
            }
            self.conn.as_mut().unwrap()
        }
        async fn read_line(&mut self) -> String {
            let (r, _) = self.conn().await;
            let mut line = String::new();
            tokio::time::timeout(std::time::Duration::from_secs(30), r.read_line(&mut line)).await.expect("a line within 30 s").unwrap();
            line.trim_end().to_string()
        }
        async fn write_line(&mut self, line: &str) {
            let (_, w) = self.conn().await;
            w.write_all(format!("{line}\n").as_bytes()).await.unwrap();
        }
        async fn drop_connection(&mut self) {
            self.conn = None;
        }
    }

    fn fake_supervisor(tag: &str) -> (PathBuf, FakeSup) {
        let dir = tempfile_path(&format!("native-{tag}"));
        std::fs::create_dir_all(&dir).unwrap();
        let sock = dir.join("chat.sock");
        let listener = UnixListener::bind(&sock).unwrap();
        (sock, FakeSup { listener, conn: None })
    }

    #[tokio::test]
    async fn events_state_and_ready_flow_through_and_a_dropped_socket_resumes_without_repeats() {
        let (sock, mut sup) = fake_supervisor("flow");                      // accepts connections, exposes read_line()/write_line()
        let (_engine, mut rx) = start(sock, log(), "cdash-a".into(), None);
        assert_eq!(sup.read_line().await, r#"{"after":0,"epoch":null}"#);
        sup.write_line(r#"{"t":"hello","epoch":"e1","head":1}"#).await;
        sup.write_line(r#"{"t":"ev","seq":1,"ev":{"type":"result","subtype":"success"}}"#).await;
        sup.write_line(r#"{"t":"state","working":true,"waiting":false}"#).await;
        sup.write_line(r#"{"t":"ready"}"#).await;
        sup.write_line(r#"{"t":"delta","id":"m1","text":"Hi"}"#).await;
        assert!(matches!(rx.recv().await, Some(EngineMsg::Ev(_))));
        assert!(matches!(rx.recv().await, Some(EngineMsg::Status { working: true, waiting: false, waiting_for: None })));
        assert!(matches!(rx.recv().await, Some(EngineMsg::Ready)));
        assert!(matches!(rx.recv().await, Some(EngineMsg::Delta { .. })));
        sup.drop_connection().await;
        assert_eq!(sup.read_line().await, r#"{"after":1,"epoch":"e1"}"#, "resumes from where it was");
        sup.write_line(r#"{"t":"hello","epoch":"e2","head":0}"#).await;      // the supervisor was replaced
        assert!(matches!(rx.recv().await, Some(EngineMsg::Reset)));
    }
    #[tokio::test]
    async fn a_subagents_feed_is_asked_for_by_id_and_says_whose_it_is() {
        let (sock, mut sup) = fake_supervisor("agent");
        let (engine, mut rx) = start(sock, log(), "cdash-a/a1".into(), Some("a1".into()));
        assert_eq!(sup.read_line().await, r#"{"after":0,"epoch":null,"agent":"a1"}"#);
        assert_eq!(engine.stop().await, Err("not connected".into()), "nothing goes out before it has said whose it is");
        sup.write_line(r#"{"t":"hello","epoch":"k1","head":1,"agent":"a1","title":"Scout"}"#).await;
        sup.write_line(r#"{"t":"ev","seq":1,"ev":{"type":"result","subtype":"success"}}"#).await;
        assert!(matches!(rx.recv().await, Some(EngineMsg::Sub(s)) if s == json!({"title":"Scout"})));
        assert!(matches!(rx.recv().await, Some(EngineMsg::Ev(_))));
        engine.stop().await.unwrap();
        assert_eq!(sup.read_line().await, r#"{"t":"stop"}"#);
        // Older pages too are asked for with its id.
        let engine = Arc::new(engine);
        let e = Arc::clone(&engine);
        let reading = tokio::spawn(async move { e.history(1, 1).await });
        assert_eq!(answer_once(&sup, concat!(r#"{"t":"hello","epoch":"k1","agent":"a1"}"#, "\n", r#"{"t":"ev","seq":1,"ev":{"n":1}}"#, "\n")).await, r#"{"after":0,"epoch":"k1","agent":"a1"}"#);
        assert_eq!(reading.await.unwrap(), Ok(vec![json!({"n":1})]));
        // Nobody reads it any more: the supervisor hears of it at once, not with the next line it writes.
        drop((rx, engine));
        assert_eq!(sup.read_line().await, "", "closed");
    }
    #[tokio::test]
    async fn another_conversation_than_the_subagents_is_not_read() {
        for hello in [r#"{"t":"hello","epoch":"e1","head":1}"#, r#"{"t":"hello","epoch":"e1","head":1,"agent":"a2"}"#, r#"{"t":"ev","seq":1,"ev":{"n":1}}"#] {
            let (sock, mut sup) = fake_supervisor("stranger");
            let (engine, mut rx) = start(sock, log(), "cdash-a/a1".into(), Some("a1".into()));
            sup.read_line().await;
            sup.write_line(&format!("{hello}\n{}\n{}", r#"{"t":"ev","seq":1,"ev":{"type":"user"}}"#, r#"{"t":"ready"}"#)).await;
            assert!(matches!(rx.recv().await, Some(EngineMsg::Unreadable)), "{hello}");
            assert!(matches!(rx.recv().await, Some(EngineMsg::Ready)));
            assert_eq!(engine.send("hi", false, "c1", &[]).await, Err("not connected".into()));
            assert_eq!(sup.read_line().await, "", "and it is not asked again");
            assert!(tokio::time::timeout(RETRY * 2, sup.listener.accept()).await.is_err());
            assert!(rx.try_recv().is_err(), "{hello}");
            let _ = std::fs::remove_dir_all(tempfile_path("native-stranger"));
        }
        // An id that the supervisor does not know: it hangs up.
        let (sock, mut sup) = fake_supervisor("unknown");
        let (_engine, mut rx) = start(sock, log(), "cdash-a/a1".into(), Some("a1".into()));
        sup.read_line().await;
        sup.drop_connection().await;
        assert!(matches!(rx.recv().await, Some(EngineMsg::Ended)));
        assert!(rx.recv().await.is_none());
    }
    #[tokio::test]
    async fn the_supervisor_says_whether_subagents_can_be_opened_and_how_one_is_written_to() {
        let (sock, mut sup) = fake_supervisor("to-agent");
        let (engine, mut rx) = start(sock, log(), "cdash-a".into(), None);
        sup.read_line().await;
        sup.write_line(r#"{"t":"hello","epoch":"e1","head":0,"agents":true}"#).await;
        assert!(matches!(rx.recv().await, Some(EngineMsg::Agents(true))));
        let engine = Arc::new(engine);
        for (answer, taken) in [
            (json!({"ok":true,"data":{"path":"/root/scout"}}), Ok(ToAgent::PassOn(pass_on("a1", Some("/root/scout"), "hi")))),
            (json!({"ok":true,"data":{"typed":true}}), Ok(ToAgent::Typed)),
            (json!({"ok":true,"data":{"unsure":true}}), Ok(ToAgent::Unsure)),
            (json!({"ok":false,"error":"timed out"}), Ok(ToAgent::Unsure)),
            (json!({"ok":true,"data":null}), Err("not supported".to_string())),
            (json!({"ok":false,"error":"no such agent in this session"}), Err("no such agent in this session".to_string())),
        ] {
            let e = Arc::clone(&engine);
            let asking = tokio::spawn(async move { e.to_agent("a1", "hi").await });
            let mut req: Value = serde_json::from_str(&sup.read_line().await).unwrap();
            let mut res = answer.clone();
            (res["t"], res["rid"]) = (json!("res"), req["rid"].take());
            assert_eq!(req, json!({"t":"req","rid":null,"op":"agent_send","id":"a1","text":"hi"}));
            sup.write_line(&res.to_string()).await;
            assert_eq!(asking.await.unwrap(), taken, "{answer}");
        }
        let e = Arc::clone(&engine);
        let asking = tokio::spawn(async move { e.to_agent("a1", "hi").await });
        sup.read_line().await;
        // One started before this version took its place.
        sup.drop_connection().await;
        assert_eq!(asking.await.unwrap(), Ok(ToAgent::Unsure), "it was asked, and may have done it");
        sup.read_line().await;
        sup.write_line(r#"{"t":"hello","epoch":"e2","head":0}"#).await;
        assert!(matches!(rx.recv().await, Some(EngineMsg::Agents(false))));
    }
    #[tokio::test]
    async fn a_request_to_pass_on_whose_answer_is_lost_may_have_arrived() {
        let (sock, mut sup) = fake_supervisor("lost");
        let (engine, _rx) = start(sock, log(), "cdash-a".into(), None);
        let engine = Arc::new(engine);
        sup.read_line().await;
        sup.write_line(r#"{"t":"hello","epoch":"e1","head":0}"#).await;
        let send = |text: &'static str, cid: &'static str| {
            let e = Arc::clone(&engine);
            tokio::spawn(async move { e.send(text, true, cid, &[]).await })
        };
        let cid = |line: String| serde_json::from_str::<Value>(&line).unwrap()["cid"].as_str().unwrap().to_string();
        let first = send("one", "");
        let one = cid(sup.read_line().await);
        sup.drop_connection().await;
        assert_eq!(first.await.unwrap(), Ok(Sent::Unconfirmed), "the record tells; asked again, it would arrive twice");
        sup.read_line().await;
        sup.write_line(r#"{"t":"hello","epoch":"e1","head":0}"#).await;
        while engine.stop().await.is_err() { tokio::time::sleep(Duration::from_millis(5)).await; }
        sup.read_line().await;
        let second = send("two", "");
        let two = cid(sup.read_line().await);
        assert_ne!(one, two, "a late answer to the first is none to the second");
        sup.write_line(&json!({"t":"ack","cid":two,"ok":false,"error":"no turn"}).to_string()).await;
        assert_eq!(second.await.unwrap(), Err("no turn".into()));
        let own = send("three", "c3");
        sup.read_line().await;
        sup.drop_connection().await;
        assert_eq!(own.await.unwrap(), Err(NO_ANSWER.into()), "the session's own says that nothing can tell");
    }
    #[tokio::test]
    async fn send_waits_for_the_ack_and_stop_is_fire_and_forget() {
        let (sock, mut sup) = fake_supervisor("send");
        let (engine, _rx) = start(sock, log(), "cdash-a".into(), None);
        sup.read_line().await;
        sup.write_line(r#"{"t":"hello","epoch":"e1","head":0}"#).await;
        let sending = tokio::spawn(async move { (engine.send("hi", true, "c1", &[]).await, engine) });
        assert_eq!(sup.read_line().await, r#"{"t":"send","cid":"c1","text":"hi","steer":true}"#);
        sup.write_line(r#"{"t":"ack","cid":"c1","ok":true}"#).await;
        let (sent, engine) = sending.await.unwrap();
        assert_eq!(sent, Ok(Sent::Confirmed), "the supervisor confirmed it");
        let doing = tokio::spawn(async move { (engine.send("/compact", false, "c3", &[]).await, engine) });
        sup.read_line().await;
        sup.write_line(r#"{"t":"ack","cid":"c3","ok":true,"done":true}"#).await;
        let (done, engine) = doing.await.unwrap();
        assert_eq!(done, Ok(Sent::Done), "the supervisor ran it itself");
        let failing = tokio::spawn(async move { (engine.send("no", false, "c2", &[]).await, engine) });
        sup.read_line().await;
        sup.write_line(r#"{"t":"ack","cid":"c2","ok":false,"error":"no turn"}"#).await;
        let (failed, engine) = failing.await.unwrap();
        assert_eq!(failed, Err("no turn".into()));
        engine.stop().await.unwrap();
        assert_eq!(sup.read_line().await, r#"{"t":"stop"}"#);
    }
    /// Accept the next connection on the supervisor's socket, answer it with
    /// `reply`, and return the hello it was sent.
    async fn answer_once(sup: &FakeSup, reply: &str) -> String {
        let (s, _) = tokio::time::timeout(std::time::Duration::from_secs(30), sup.listener.accept()).await.expect("a second connection").unwrap();
        let (r, mut w) = s.into_split();
        let mut hello = String::new();
        BufReader::new(r).read_line(&mut hello).await.unwrap();
        w.write_all(reply.as_bytes()).await.unwrap();
        hello.trim_end().to_string()
    }

    #[tokio::test]
    async fn history_reads_a_range_over_a_second_connection_and_refuses_another_epoch() {
        let (sock, mut sup) = fake_supervisor("history");
        let (engine, mut rx) = start(sock, log(), "cdash-a".into(), None);
        sup.read_line().await;
        sup.write_line(r#"{"t":"hello","epoch":"e1","head":4}"#).await;
        sup.write_line(r#"{"t":"ready"}"#).await;
        assert!(matches!(rx.recv().await, Some(EngineMsg::Ready)));
        let engine = Arc::new(engine);
        let e = Arc::clone(&engine);
        let reading = tokio::spawn(async move { e.history(2, 3).await });
        let hello = answer_once(&sup, concat!(
            r#"{"t":"hello","epoch":"e1","head":4}"#, "\n",
            r#"{"t":"ev","seq":2,"ev":{"n":2}}"#, "\n",
            r#"{"t":"ev","seq":3,"ev":{"n":3}}"#, "\n",
            r#"{"t":"ev","seq":4,"ev":{"n":4}}"#, "\n",
        )).await;
        assert_eq!(hello, r#"{"after":1,"epoch":"e1"}"#);
        assert_eq!(reading.await.unwrap(), Ok(vec![serde_json::json!({"n":2}), serde_json::json!({"n":3})]));
        let e = Arc::clone(&engine);
        let reading = tokio::spawn(async move { e.history(1, 1).await });
        answer_once(&sup, concat!(r#"{"t":"hello","epoch":"e2","head":0}"#, "\n")).await;
        assert!(reading.await.unwrap().is_err(), "another supervisor's positions are not these");
    }

    #[tokio::test]
    async fn requests_carry_their_own_rid_and_each_resolves_with_its_response() {
        let (sock, mut sup) = fake_supervisor("req");
        let (engine, _rx) = start(sock, log(), "cdash-a".into(), None);
        let engine = Arc::new(engine);
        sup.read_line().await;
        sup.write_line(r#"{"t":"hello","epoch":"e1","head":0}"#).await;
        let (a, b) = (Arc::clone(&engine), Arc::clone(&engine));
        let set = tokio::spawn(async move { a.set("plan", &json!(true)).await });
        let first: Value = serde_json::from_str(&sup.read_line().await).unwrap();
        assert_eq!((first["t"].as_str(), first["op"].as_str(), first["what"].as_str(), &first["value"]), (Some("req"), Some("set"), Some("plan"), &json!(true)));
        let menu = tokio::spawn(async move { b.menu().await });
        let second: Value = serde_json::from_str(&sup.read_line().await).unwrap();
        assert_ne!(first["rid"], second["rid"]);
        sup.write_line(&json!({"t":"res","rid":second["rid"],"ok":true,"data":{"commands":[{"name":"compact"}]}}).to_string()).await;
        sup.write_line(&json!({"t":"res","rid":first["rid"],"ok":false,"error":"nope"}).to_string()).await;
        assert_eq!(menu.await.unwrap()["commands"][0]["name"], "compact");
        assert_eq!(set.await.unwrap(), Err("nope".to_string()));
        let answer = tokio::spawn(async move { engine.answer("41", &Answer { choice: Some("yes".into()), ..Default::default() }).await });
        let third: Value = serde_json::from_str(&sup.read_line().await).unwrap();
        assert_eq!((third["op"].as_str(), third["id"].as_str(), &third["answer"]), (Some("answer"), Some("41"), &json!({"choice":"yes"})));
        sup.write_line(&json!({"t":"res","rid":third["rid"],"ok":true}).to_string()).await;
        assert_eq!(answer.await.unwrap(), Ok(()));
    }
    #[tokio::test]
    async fn asks_and_settings_lines_become_engine_messages() {
        let (sock, mut sup) = fake_supervisor("asks");
        let (_engine, mut rx) = start(sock, log(), "cdash-a".into(), None);
        sup.read_line().await;
        sup.write_line(r#"{"t":"hello","epoch":"e1","head":0}"#).await;
        sup.write_line(r#"{"t":"asks","asks":[{"id":"41","kind":"question"}]}"#).await;
        sup.write_line(r#"{"t":"settings","settings":{"model":"m"}}"#).await;
        assert!(matches!(rx.recv().await, Some(EngineMsg::Asks(a)) if a[0]["id"] == "41"));
        assert!(matches!(rx.recv().await, Some(EngineMsg::Settings(s)) if s["model"] == "m"));
    }

    #[tokio::test(start_paused = true)]
    async fn a_request_times_out_ignores_its_late_response_and_a_dropped_connection_fails_pending_ones() {
        let (sock, mut sup) = fake_supervisor("reqtimeout");
        let (engine, _rx) = start(sock, log(), "cdash-a".into(), None);
        let engine = Arc::new(engine);
        sup.read_line().await;
        sup.write_line(r#"{"t":"hello","epoch":"e1","head":0}"#).await;
        let e = Arc::clone(&engine);
        let slow = tokio::spawn(async move { e.request("x", json!({})).await });
        let first: Value = serde_json::from_str(&sup.read_line().await).unwrap();
        assert_eq!(slow.await.unwrap(), Err("no answer from the session".to_string()));
        sup.write_line(&json!({"t":"res","rid":first["rid"],"ok":true}).to_string()).await;
        let e = Arc::clone(&engine);
        let pending = tokio::spawn(async move { e.request("y", json!({})).await });
        sup.read_line().await;
        sup.drop_connection().await;
        assert_eq!(pending.await.unwrap(), Err("no answer from the session".to_string()));
    }

    #[tokio::test(start_paused = true)]
    async fn a_supervisor_that_is_gone_ends_the_engine() {
        let sock = tempfile_path("gone").join("chat.sock");                  // nothing listens there
        let (engine, mut rx) = start(sock, log(), "cdash-a".into(), None);
        assert_eq!(engine.to_agent("a1", "hi").await, Err("not connected".into()), "sure not to have arrived");
        assert!(matches!(rx.recv().await, Some(EngineMsg::Ended)));
    }

    #[tokio::test]
    async fn attachments_travel_to_the_supervisor_as_paths_never_bytes() {
        use crate::chat::hub::Kind;
        let (sock, mut sup) = fake_supervisor("files");
        let (engine, _rx) = start(sock, log(), "cdash-a".into(), None);
        sup.read_line().await;
        sup.write_line(r#"{"t":"hello","epoch":"e1","head":0}"#).await;
        let files = [Attachment { path: "/u/up/a.png".into(), kind: Kind::Image, mime: "image/png".into(), name: "a.png".into(), size: 8 }];
        let sending = tokio::spawn(async move { engine.send("look", false, "c3", &files).await });
        assert_eq!(sup.read_line().await, r#"{"t":"send","cid":"c3","text":"look","steer":false,"files":[{"path":"/u/up/a.png","kind":"image","mime":"image/png","name":"a.png","size":8}]}"#);
        sup.write_line(r#"{"t":"ack","cid":"c3","ok":true}"#).await;
        assert_eq!(sending.await.unwrap(), Ok(Sent::Confirmed));
    }
    #[tokio::test]
    async fn usage_tasks_and_side_answers_reach_the_hub_and_the_asker() {
        let (sock, mut sup) = fake_supervisor("p5");
        let (engine, mut rx) = start(sock, log(), "cdash-a".into(), None);
        sup.read_line().await;
        sup.write_line(r#"{"t":"hello","epoch":"e1","head":0}"#).await;
        sup.write_line(r#"{"t":"usage","usage":{"cwd":"/w"}}"#).await;
        sup.write_line(r#"{"t":"tasks","tasks":[{"id":"b1"}]}"#).await;
        sup.write_line(r#"{"t":"waits","waits":[{"id":"a1"}]}"#).await;
        assert!(matches!(tokio::time::timeout(Duration::from_secs(30), rx.recv()).await, Ok(Some(EngineMsg::Usage(u))) if u["cwd"] == "/w"));
        assert!(matches!(rx.recv().await, Some(EngineMsg::Tasks(t)) if t.len() == 1));
        assert!(matches!(tokio::time::timeout(Duration::from_secs(30), rx.recv()).await, Ok(Some(EngineMsg::Waits(w))) if w == [json!({"id":"a1"})]));
        let asking = tokio::spawn(async move { let r = engine.aside("q1", "why?").await; (r, engine) });
        let req: Value = serde_json::from_str(&sup.read_line().await).unwrap();
        assert_eq!((req["op"].as_str(), req["id"].as_str(), req["text"].as_str()), (Some("aside"), Some("q1"), Some("why?")));
        sup.write_line(&json!({"t":"res","rid":req["rid"],"ok":true}).to_string()).await;
        let (answer, engine) = asking.await.unwrap();
        let mut answer = answer.unwrap();
        sup.write_line(r#"{"t":"aside","id":"q1","text":"Be","done":false}"#).await;
        sup.write_line(r#"{"t":"aside","id":"q1","text":"cause.","done":true}"#).await;
        assert_eq!(answer.recv().await.unwrap().text, "Be");
        let last = answer.recv().await.unwrap();
        assert!(last.done && last.text == "cause." && last.error.is_none());
        assert!(answer.recv().await.is_none(), "done removed the receiver's sender");
        // A failed request unregisters; a cancel unregisters and asks the supervisor.
        let e = Arc::new(engine);
        let (e2, e3) = (Arc::clone(&e), Arc::clone(&e));
        let failing = tokio::spawn(async move { e2.aside("q2", "x").await });
        let req: Value = serde_json::from_str(&sup.read_line().await).unwrap();
        sup.write_line(&json!({"t":"res","rid":req["rid"],"ok":false,"error":"busy"}).to_string()).await;
        assert_eq!(failing.await.unwrap().unwrap_err(), "busy");
        let asking = tokio::spawn(async move { e3.aside("q3", "y").await });
        let req: Value = serde_json::from_str(&sup.read_line().await).unwrap();
        sup.write_line(&json!({"t":"res","rid":req["rid"],"ok":true}).to_string()).await;
        let mut third = asking.await.unwrap().unwrap();
        let cancelling = { let e = Arc::clone(&e); tokio::spawn(async move { e.aside_cancel("q3").await }) };
        let req: Value = serde_json::from_str(&sup.read_line().await).unwrap();
        assert_eq!((req["op"].as_str(), req["id"].as_str()), (Some("aside_cancel"), Some("q3")));
        sup.write_line(&json!({"t":"res","rid":req["rid"],"ok":true}).to_string()).await;
        cancelling.await.unwrap();
        assert!(third.recv().await.is_none(), "cancel drops the sender");
    }

    #[tokio::test]
    async fn a_dropped_connection_ends_pending_side_answers() {
        let (sock, mut sup) = fake_supervisor("p5-drop");
        let (engine, _rx) = start(sock, log(), "cdash-a".into(), None);
        sup.read_line().await;
        sup.write_line(r#"{"t":"hello","epoch":"e1","head":0}"#).await;
        let asking = tokio::spawn(async move { let r = engine.aside("q1", "why?").await; (r, engine) });
        let req: Value = serde_json::from_str(&sup.read_line().await).unwrap();
        sup.write_line(&json!({"t":"res","rid":req["rid"],"ok":true}).to_string()).await;
        let (answer, _engine) = asking.await.unwrap();
        let mut answer = answer.unwrap();
        sup.drop_connection().await;
        assert!(answer.recv().await.is_none(), "the sender is dropped with the connection");
    }

    #[tokio::test]
    async fn rewind_and_undo_are_requests_whose_results_come_back() {
        let (sock, mut sup) = fake_supervisor("p5-rewind");
        let (engine, _rx) = start(sock, log(), "cdash-a".into(), None);
        let engine = Arc::new(engine);
        sup.read_line().await;
        sup.write_line(r#"{"t":"hello","epoch":"e1","head":0}"#).await;
        let e = Arc::clone(&engine);
        let rewinding = tokio::spawn(async move { e.rewind("u2", true).await });
        let req: Value = serde_json::from_str(&sup.read_line().await).unwrap();
        assert_eq!((req["op"].as_str(), req["uuid"].as_str(), &req["files"]), (Some("rewind"), Some("u2"), &json!(true)));
        sup.write_line(&json!({"t":"res","rid":req["rid"],"ok":true,"data":{"text":"two"}}).to_string()).await;
        assert_eq!(rewinding.await.unwrap(), Ok("two".to_string()));
        let undoing = tokio::spawn(async move { engine.rewind_undo().await });
        let req: Value = serde_json::from_str(&sup.read_line().await).unwrap();
        assert_eq!(req["op"].as_str(), Some("rewind_undo"));
        sup.write_line(&json!({"t":"res","rid":req["rid"],"ok":false,"error":"nothing to undo"}).to_string()).await;
        assert_eq!(undoing.await.unwrap(), Err("nothing to undo".to_string()));
    }
    #[tokio::test]
    async fn an_asker_that_never_reads_cannot_stall_the_reader() {
        let (sock, mut sup) = fake_supervisor("p5-slow");
        let (engine, _rx) = start(sock, log(), "cdash-a".into(), None);
        let engine = Arc::new(engine);
        sup.read_line().await;
        sup.write_line(r#"{"t":"hello","epoch":"e1","head":0}"#).await;
        let e = Arc::clone(&engine);
        let asking = tokio::spawn(async move { e.aside("q1", "why?").await });
        let req: Value = serde_json::from_str(&sup.read_line().await).unwrap();
        sup.write_line(&json!({"t":"res","rid":req["rid"],"ok":true}).to_string()).await;
        let mut answer = asking.await.unwrap().unwrap(); // never read until the end
        for _ in 0..70 {
            sup.write_line(r#"{"t":"aside","id":"q1","text":"x","done":false}"#).await;
        }
        let e = Arc::clone(&engine);
        let setting = tokio::spawn(async move { e.set("plan", &json!(true)).await });
        let req: Value = serde_json::from_str(&sup.read_line().await).unwrap();
        sup.write_line(&json!({"t":"res","rid":req["rid"],"ok":true}).to_string()).await;
        assert_eq!(tokio::time::timeout(Duration::from_secs(30), setting).await.expect("the reader still routes responses").unwrap(), Ok(()));
        let mut n = 0;
        while answer.recv().await.is_some() {
            n += 1;
        }
        assert!(n <= 64, "the sender was dropped once the asker fell behind");
    }
}
