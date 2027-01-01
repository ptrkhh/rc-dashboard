//! `cdash-agent schedule`, as the tool in a setup chat calls it.
#![allow(clippy::disallowed_types)]
mod common;

use cdash_agent::schedule::text::{command, guide, remember_executable, Launch};
use serde_json::{json, Value};
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Output, Stdio};
use std::time::Duration;

/// What a shell or a careless copy would change.
const WILD: &str = "Run `date`, then $(id) and $HOME.\n\nSay \"it's done\" \\ 'done' 🎉\n\n\tIndented.\n";

/// A `CLAUDE_DIR` of this test's own, never the developer's `~/.claude`. Its name needs quoting.
fn scratch(tag: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("cdash it's {tag}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

fn feed(command: &mut Command, input: &str) -> Output {
    let mut child = command.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped()).spawn().unwrap();
    let _ = child.stdin.take().unwrap().write_all(input.as_bytes()); // it may end without reading
    child.wait_with_output().unwrap()
}

fn schedule(dir: &Path, args: &[&str], input: &str) -> Output {
    let mut command = Command::new(env!("CARGO_BIN_EXE_cdash-agent"));
    feed(command.arg("schedule").args(args).env("CLAUDE_DIR", dir).env("HOME", dir), input)
}

fn out(o: &Output) -> String {
    String::from_utf8(o.stdout.clone()).unwrap()
}

fn err(o: &Output) -> String {
    String::from_utf8(o.stderr.clone()).unwrap()
}

fn job() -> Value {
    json!({
        "name": "Client data",
        "dir": "/",
        "model": "sonnet",
        "instructions": WILD,
        "when": {"days": ["mon", "tue", "wed", "thu", "fri", "sat", "sun"], "times": ["03:00"]},
        "timeZone": "Asia/Jakarta",
    })
}

/// The id that a good `save` printed, before the line about the next run.
fn saved(o: &Output) -> String {
    assert_eq!((o.status.code(), err(o)), (Some(0), String::new()));
    let out = out(o);
    let lines: Vec<&str> = out.lines().collect();
    let [id, next] = lines[..] else { panic!("{out:?}") };
    assert!(id.len() == 8 && id.bytes().all(|b| b.is_ascii_hexdigit()), "{id}");
    assert!(next.starts_with("Next run in ") && next.ends_with(" at 03:00, Jakarta time."), "{next}");
    id.into()
}

#[test]
fn what_was_saved_is_shown_and_saves_again() {
    let dir = scratch("roundtrip");
    let id = saved(&schedule(&dir, &["save"], &job().to_string()));

    let shown = schedule(&dir, &["show", &id], "");
    assert_eq!(shown.status.code(), Some(0));
    let v: Value = serde_json::from_str(&out(&shown)).unwrap();
    assert_eq!((&v["id"], &v["instructions"], &v["on"]), (&json!(id), &json!(WILD), &json!(true)));

    assert_eq!(saved(&schedule(&dir, &["save"], &out(&shown))), id, "the same one, not a second");
    let mut again: Value = serde_json::from_str(&out(&schedule(&dir, &["show", &id], ""))).unwrap();
    again["since"] = v["since"].clone();
    assert_eq!(again, v);
    assert_eq!(std::fs::read_dir(dir.join("cdash-schedules")).unwrap().count(), 1);
    std::fs::remove_dir_all(&dir).unwrap();
}

#[test]
fn a_changed_schedule_stays_switched_off() {
    let dir = scratch("off");
    let id = saved(&schedule(&dir, &["save"], &job().to_string()));
    let file = dir.join("cdash-schedules").join(&id).join("schedule.json");
    let off = std::fs::read_to_string(&file).unwrap().replace("\"on\": true", "\"on\": false");
    std::fs::write(&file, off).unwrap();

    let mut changed = job();
    changed["id"] = json!(id);
    changed["on"] = json!(true);
    let o = schedule(&dir, &["save"], &changed.to_string());
    assert_eq!(out(&o), format!("{id}\nSwitched off, so there is no next run.\n"));
    std::fs::remove_dir_all(&dir).unwrap();
}

#[test]
fn each_problem_is_a_line_and_nothing_is_saved() {
    let dir = scratch("bad");
    let mut bad = job();
    bad["model"] = json!("gpt-4");
    bad["timeZone"] = json!("Jakarta");
    bad["late"] = json!({"run": true, "minutes": 0});
    let o = schedule(&dir, &["save"], &bad.to_string());
    assert_eq!((o.status.code(), out(&o)), (Some(2), String::new()));
    let said = err(&o);
    let fields: Vec<&str> = said.lines().map(|l| l.split(": ").next().unwrap()).collect();
    assert_eq!(fields, ["model", "timeZone", "late"], "{said}");

    // A line break in a value or a key begins no line of its own.
    let two = "/no\nway";
    for (folder, when) in [(two, json!({"once": two})), ("no\nway", json!({"days": ["mon"], "times": [two]}))] {
        let bad = json!({
            "name": two, "dir": folder, "model": two, "effort": two, "instructions": "x", "timeZone": two, "when": when, "a\nkey": 1,
        });
        let said = err(&schedule(&dir, &["save"], &bad.to_string()));
        assert_eq!(said.lines().count(), 7, "{said}");
    }

    // Only the text, without the object around it: it is not printed back.
    let o = schedule(&dir, &["save"], &json!(WILD).to_string());
    assert_eq!((o.status.code(), out(&o), err(&o)), (Some(2), String::new(), "not one JSON object\n".into()));

    assert!(!dir.join("cdash-schedules").exists());
    std::fs::remove_dir_all(&dir).unwrap();
}

#[test]
fn an_unknown_id_or_argument_is_refused() {
    let dir = scratch("unknown");
    for id in ["0123abcd", "../sessions"] {
        let o = schedule(&dir, &["show", id], "");
        assert_eq!((o.status.code(), out(&o), err(&o)), (Some(2), String::new(), format!("no schedule has the id {id}\n")));
    }
    // Never an agent that starts instead.
    for args in [&[][..], &["show"], &["save", "x"], &["list"]] {
        let o = schedule(&dir, args, "");
        assert_eq!((o.status.code(), out(&o)), (Some(2), String::new()), "{args:?}");
        assert!(err(&o).starts_with("usage: "), "{args:?}");
    }
    std::fs::remove_dir_all(&dir).unwrap();
}

/// Every command of the guide, as it stands there, through `sh`: only the agent's path is put in, as this test is no
/// agent. The shell has a `CLAUDE_DIR` of its own, which must not count.
#[test]
fn the_guides_own_commands_work() {
    let dir = scratch("guide");
    let agent = dir.join("cdash agent");
    std::os::unix::fs::symlink(env!("CARGO_BIN_EXE_cdash-agent"), &agent).unwrap();
    let quoted = |p: &Path| format!("'{}'", p.to_str().unwrap().replace('\'', r"'\''"));
    remember_executable(&dir);
    let (this, ours) = (quoted(&std::env::current_exe().unwrap()), quoted(&agent));
    assert_eq!(command(), format!("CLAUDE_DIR={} {this} schedule", quoted(&dir)));
    let launch = Launch { dir: dir.to_str().unwrap().into(), model: "haiku".into(), effort: Some("low".into()), variant: None };
    let commands = |existing: Option<&str>| -> Vec<String> {
        let text = guide(&launch, "Asia/Jakarta", existing).replace(&this, &ours);
        text.split("```\n").skip(1).step_by(2).map(str::to_owned).collect()
    };
    let sh = |script: &str| feed(Command::new("sh").arg("-c").arg(script).env("CLAUDE_DIR", dir.join("other")), "");

    let new = commands(None);
    let [weekly, once] = &new[..] else { panic!("{new:?}") };
    let o = sh(weekly);
    assert!(out(&o).ends_with(" at 07:00, Jakarta time.\n"), "{o:?}");
    let id = out(&o).lines().next().unwrap().to_owned();
    saved(&sh(once));

    let change = commands(Some(&id));
    let [show, save] = &change[2..] else { panic!("{change:?}") };
    let file = dir.join("changed.json");
    let o = sh(&format!("{} > {}", show.trim_end(), quoted(&file)));
    assert_eq!((o.status.code(), err(&o)), (Some(0), String::new()));
    let shown = std::fs::read_to_string(&file).unwrap();
    assert!(shown.contains("run `git fetch` and"), "{shown}");
    std::fs::write(&file, shown.replace("07:00", "03:00")).unwrap();
    assert_eq!(saved(&sh(&save.replace("/path/to/that/file", &quoted(&file)))), id);
    assert_eq!(std::fs::read_dir(dir.join("cdash-schedules")).unwrap().count(), 2);
    std::fs::remove_dir_all(&dir).unwrap();
}

/// Ends with the test, also when that fails.
struct Agent(Child);
impl Drop for Agent {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

/// An update replaces the agent's file while it runs, and Linux then calls the old one "… (deleted)".
#[tokio::test]
async fn a_setup_chat_gets_the_agents_path_after_its_file_was_replaced() {
    let home = scratch("replaced");
    let (dir, bin, agent) = (home.join("claude"), home.join(".local/bin"), home.join("cdash agent"));
    std::fs::create_dir_all(dir.join("sessions")).unwrap();
    std::fs::create_dir_all(&bin).unwrap();
    std::fs::write(dir.join("sessions/4242.json"), json!({"sessionId": "sid-1", "cwd": home, "status": "idle"}).to_string()).unwrap();
    let quoted = |p: &Path| format!("'{}'", p.to_str().unwrap().replace('\'', r"'\''"));
    // Copied by a child: a file this process has open for writing could not be run.
    let install = |from: &Path, to: &Path| {
        let script = "cp \"$1\" \"$2.new\" && chmod 755 \"$2.new\" && mv -f \"$2.new\" \"$2\"";
        assert!(Command::new("sh").args(["-c", script, "sh"]).args([from, to]).status().unwrap().success());
    };
    let (pastes, calls) = (home.join("pastes"), home.join("calls"));
    let models = json!([{"value": "codex:gpt-b", "model": "gpt-b", "label": "GPT B", "efforts": ["low"], "defaultEffort": "low"}]);
    for (name, script) in [
        ("tmux", format!("#!/bin/sh\nprintf '%s\\n' \"$*\" >> {}\ncase \"$1\" in\ndisplay-message) echo '4242||' ;;\nload-buffer) cat \"$4\" > {} ;;\nesac\n", quoted(&calls), quoted(&pastes))),
        ("claude", "#!/bin/sh\n".into()),
        ("codex", "#!/bin/sh\necho codex-cli 0.162.1\n".into()),
        ("node", format!("#!/bin/sh\n[ \"$1\" = --version ] && echo v22.1.0 || echo '{models}'\n")),
    ] {
        std::fs::write(home.join("stub"), script).unwrap();
        install(&home.join("stub"), &bin.join(name));
    }
    let built = Path::new(env!("CARGO_BIN_EXE_cdash-agent"));
    install(built, &agent);

    // Nothing of this computer's own agent: `~/.local/bin` comes first on its PATH, and tmux would look for its server in `home`.
    let mut server = Command::new(&agent);
    server.env_clear().env("HOME", &home).env("CLAUDE_DIR", &dir).env("TMUX_TMPDIR", &home);
    server.envs([("PATH", "/usr/bin:/bin"), ("SHELL", "/bin/false"), ("PORT", "0"), ("CDASH_HOOK_PORT", "0")]);
    let mut server = Agent(server.stdout(Stdio::piped()).spawn().unwrap());
    let mut line = String::new();
    // Kept open: the agent prints a second line when a program is missing, and would end on a closed pipe.
    let mut said = BufReader::new(server.0.stdout.take().unwrap());
    said.read_line(&mut line).unwrap();
    let addr = line.trim().rsplit_once("http://").expect("it says where it listens").1.to_string();

    install(built, &agent);
    #[cfg(target_os = "linux")]
    assert!(std::fs::read_link(format!("/proc/{}/exe", server.0.id())).unwrap().to_str().unwrap().ends_with(" (deleted)"));

    let body = json!({"dir": home, "model": "haiku", "timeZone": "Asia/Jakarta"}).to_string();
    let res = common::send(&addr, "POST", "/api/schedules/setup", &[], Some(("application/json", &body))).await;
    assert_eq!(res.status().as_u16(), 200);
    let mut guide = String::new();
    for _ in 0..300 {
        guide = std::fs::read_to_string(&pastes).unwrap_or_default();
        if guide.ends_with("step 1.") {
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    let weekly = guide.split("```\n").nth(1).expect("the guide came");
    assert!(weekly.starts_with(&format!("CLAUDE_DIR={} {} schedule save <<'SCHEDULE'\n", quoted(&dir), quoted(&agent))), "{weekly}");
    let o = feed(Command::new("sh").arg("-c").arg(weekly), "");
    assert!(out(&o).ends_with(" at 07:00, Jakarta time.\n"), "{o:?}");
    let list = common::send(&addr, "GET", "/api/schedules", &[], None).await.text().await.unwrap();
    assert_eq!(serde_json::from_str::<Value>(&list).unwrap()["schedules"][0]["name"], "Morning summary");

    // A Codex session, a job's as well, starts the agent again for its claude.ai side.
    let body = json!({"dir": home, "model": "codex", "effort": "medium"}).to_string();
    let res = common::send(&addr, "POST", "/api/launch", &[], Some(("application/json", &body))).await;
    assert_eq!(res.status().as_u16(), 200, "{}", res.text().await.unwrap());
    let calls = std::fs::read_to_string(&calls).unwrap();
    assert!(calls.contains(&format!("-e CDASH_CODEX_AGENT={} -e ", agent.display())), "{calls}");
    drop(server);
    std::fs::remove_dir_all(&home).unwrap();
}
