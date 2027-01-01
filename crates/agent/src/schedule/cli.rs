//! `schedule save` and `schedule show <id>`: how the tool in a setup chat saves and reads a schedule. Only files
//! under the agent's `CLAUDE_DIR` are touched; the agent that runs the schedules finds them by itself.

use super::clock::next_text;
use super::{check, load, save};
use crate::collect::sessions::now_ms;
use crate::http::serve::claude_dir_from_env;
use std::io::Read;

/// Runs before Tokio and either executable start anything else, as `codex_proxy::run_if_requested` does.
pub fn run_if_requested() -> bool {
    let args: Vec<String> = std::env::args_os().skip(1).map(|a| a.to_string_lossy().into_owned()).collect();
    let args: Vec<&str> = args.iter().map(String::as_str).collect();
    let answer = match args[..] {
        ["schedule", "save"] => answer(None),
        ["schedule", "show", id] => answer(Some(id)),
        ["schedule", ..] => Err((2, "usage: schedule save < one schedule as JSON | schedule show <id>".into())),
        _ => return false,
    };
    match answer {
        Ok(text) => println!("{text}"),
        Err((code, why)) => {
            eprintln!("{why}");
            std::process::exit(code);
        }
    }
    true
}

/// What to print, or the exit code and what is wrong: 2 for what the caller gave, 1 for what the disk did.
#[tokio::main(flavor = "current_thread")]
async fn answer(show: Option<&str>) -> Result<String, (i32, String)> {
    let dir = claude_dir_from_env();
    if let Some(id) = show {
        let s = load(&dir, id).await.map_err(|e| (1, format!("schedule {id} cannot be read: {e}")))?;
        let s = s.ok_or_else(|| (2, format!("no schedule has the id {id}")))?;
        return serde_json::to_string_pretty(&s).map_err(|e| (1, e.to_string()));
    }
    let mut json = String::new();
    std::io::stdin().read_to_string(&mut json).map_err(|e| (2, format!("not one JSON object: {e}")))?;
    let now = now_ms() as i64;
    let draft = check(&dir, &json, now).map_err(|wrong| (2, wrong.join("\n")))?;
    let s = save(&dir, draft, now).await.map_err(|e| (1, format!("not saved: {e}")))?;
    Ok(format!("{}\n{}", s.id, next_text(&s, now, now, true)))
}
