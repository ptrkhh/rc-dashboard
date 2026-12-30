# Schedules: sessions that start by themselves

**Decided by the user** (conversation of 2026-12-30):

- A session can be scheduled, once or repeating, and runs unattended, so
  permissions are settled before it starts.
- Whether a missed run still starts is a setting: "if it is still within 30
  minutes, run it", where the 30 minutes can be changed.
- Setup helps the user prepare the job, the way Claude's own `/schedule` does.
- What a run may do alone (post by itself, hold the doubtful ones, only draft)
  is asked during setup, for each schedule. It is not a rule of the feature.
- Approach A below.

Everything else is a proposal. Points marked **(my call)** were not put to the
user, or only in passing.

## Why

Three jobs the user named:

1. **Morning summary.** Every morning, use Composio and the repo to say what
   needs doing that day.
2. **Social replies.** Check regularly for replies on the user's social
   accounts, and answer them.
3. **Client data.** It arrives at 03:00 and must be processed by
   04:00. A script does it today, but sometimes the data is slightly
   malformed: easy for a person or an agent to repair, hard for a script.

Success: the user sets a job up once, in a conversation, and afterwards only
hears from it when there is a result or a decision to make.

## Goals

- Works the same for Claude Code, Codex and OpenCode.
- A run never stops on a permission prompt.
- Every question that can be asked at setup is asked at setup.
- A run is an ordinary session: watch it, answer it, continue it, from the
  phone too.
- A run that was skipped, failed or takes too long says so, at the latest when
  the computer is back on. Nothing is missed silently, and a run with no news
  stays quiet.

## Non-goals

- Running in a cloud, or waking a computer that is off or asleep.
- Monthly or "every second Friday" schedules, chains of jobs, triggers from
  outside.
- Retrying a failed run, ending one that takes too long, or an alarm louder
  than today's notifications.
- A guard on plan usage. The user rejected those before.
- A list of schedules across several computers. A schedule belongs to the
  computer that runs it.

## Anti-goals

- A run that hangs at 03:00 on something nobody was told about.
- The same reply answered twice.
- A notification every hour that says nothing happened.
- A pile of open sessions, each waiting for its own answer.
- A run starting hours late, when its result is no longer wanted.
- "03:00" meaning a different hour than the user thinks.

## Approaches

- **A. Set up in a chat; runs are normal sessions. Chosen.** "Needs you",
  notifications and Earlier work for runs unchanged, and all three tools are
  treated alike. Cost: sessions pile up, so finished runs are closed (below).
- **B. Set up in a chat; runs use each tool's run-once mode.** Every run ends
  by itself, but it cannot be watched or answered midway, and each tool's
  output needs its own reader.
- **C. The computer's own scheduler starts the tool.** Works while the agent
  is down, but differs on Linux, Mac, WSL and Termux, has no late rule, and
  its runs are not live in the dashboard.
- Ruled out: Claude's built-in schedulers. They only run Claude, and the
  desktop app's catch-up window is a fixed seven days.

## Setting one up

**Schedules** in the ⋯ menu opens a dialog with the list and a **New
schedule** button. That opens today's New session form (folder, model,
effort) with the button reading **Set up**. It launches a normal session with
those choices, and the agent sends it the setup guide as its first message.

The setup chat runs in the same tool, folder and model as the later runs. So
when it can reach Composio, the runs can too.

The guide is a text file shipped in the agent. It tells the tool to:

1. Ask what the job is, in the user's words. One question at a time, each with
   a recommendation.
2. Settle what counts as done, where the result goes, and whether a run that
   found nothing should say so (no, unless the user wants it).
3. Settle what a run may do alone, what it must hold for the user, and what it
   must never do. For anything public or sent to others, always ask this. If a
   run reads text from strangers, such as replies or mail, say that such text
   can try to steer it, and recommend holding what is public.
4. Settle what happens when it is unsure: **decide** itself and list what it
   assumed, or **ask** and wait.
5. Use each account or tool the job needs once, read-only, and say which ones
   do not work.
6. Settle when: days, times and time zone, or one date and time. Then the late
   rule: on or off, and the limit. Then how long a run may take before the
   user is told. If the job has a deadline, say that a computer that is off
   cannot warn anybody. Where the agent runs inside the desktop app, say that
   the app has to stay open.
7. Show the whole schedule, wait for a yes, and save it. A new schedule starts
   switched off.
8. Offer a test run (below), put what it taught into the instructions, and
   switch the schedule on when the user agrees.

The instructions it writes must stand alone: a run knows nothing of the setup
chat.

It saves with a new subcommand of the agent, beside `link`:

```
cdash-agent schedule save            # one schedule as JSON on stdin; prints its id, or what is wrong
cdash-agent schedule on|off <id>
cdash-agent schedule show <id>       # the schedule, and its last runs with their last reply
cdash-agent schedule test|run <id>   # starts a run now, or says that no agent runs the schedules
cdash-agent schedule report <run> result|nothing|held|still-held   # used by the runs
```

`save` checks everything and names each problem, so the tool can correct
itself. It leaves the switch of an existing schedule alone: a change in wording
must not stop a job unnoticed.

**Which command.** The Linux and Mac desktop apps run the agent inside the app,
so there is no `cdash-agent` on such a computer. The app's own executable must
answer `schedule` too, the way both already answer `codex-proxy`. The guide and
every opening (below) contain the whole command, ready to use:

- the path of the executable as it was when the agent started. Asked later,
  after an update, Linux adds " (deleted)" to it. An AppImage uses `$APPIMAGE`
  instead: its executable sits in a temporary mount that is gone once the app
  is closed;
- `CLAUDE_DIR=…` in front when the agent has one. A session does not inherit
  it, and the command would write to the wrong folder.

The guide also contains the time zone of the user's browser. **(my call)**

**Test run.** A real run, in its own session, under the same conditions as at
night, but its first message adds: this is a test; prepare everything, and do
not post, send or change anything outside the folder. It gets a copy of the
notes, which is thrown away. With the real notes, the first real run would skip
every item the test only prepared. When the user wants the real thing, the
guide uses `run`, which is a normal run. The setup chat reads how it went with
`show`. **(my call)**

`test` and `run`, and **Run now** in a dashboard whose agent does not run the
schedules (see below), leave a request file in the schedule's folder. The agent
that runs them takes it at its next look, and drops one older than 2 minutes.
`run` and **Run now** are refused while a run of that schedule is still going:
two at once would work from the same notes.

**Change in chat** on a schedule opens the same kind of chat. Its first message
names the schedule and the tool reads it with `show`: the guide and 24 KB of
instructions may not fit in one message.

## What a schedule holds

| Field | Notes |
|---|---|
| name | shown on its runs |
| folder, model, effort or variant | as `/api/launch` takes them |
| instructions | at most 24 KB, because one chat message holds 32 KB |
| when | one local date and time; or weekdays plus a list of times. "Every hour" is 24 times: one form for everything **(my call)** |
| time zone | an IANA name such as `Asia/Jakarta`, always shown beside the time |
| run late | on or off, and a limit in minutes. Default: on, 30 |
| tell me after | minutes a run may take before the user is told. Default 60 |
| when unsure | `decide` or `ask` |
| on or off | |

`~/.claude/cdash-schedules/<id>/` (under `CLAUDE_DIR` when set) holds, private to
the user:

- `schedule.json`: the fields above. Written by the subcommand and the
  dashboard, whole each time; the last one wins.
- `state.json`: the last due time handled and the last 50 runs. Written only
  by the agent that runs the schedules.
- `notes.md`: written by the runs (see "Not doing things twice").
- one small file per run with what it reported, and the request file.

**One agent runs them.** Two agents can share one `CLAUDE_DIR`, and both would
start every run. So the agent that holds a file lock runs the schedules, as
`cdash-remote.lock` does for remote access. The other still shows the list and
says that another agent runs them.

Deleting a schedule deletes this folder. Its past sessions stay in Earlier, and
a run that is still going goes on as an ordinary session.

## When it runs

The agent looks every 5 seconds. For each schedule that is on, it takes the
latest due time that is past and not handled yet:

- **Run late is on:** it starts if no more than the limit has passed.
- **Run late is off:** it starts if no more than 2 minutes have passed, which
  only covers the agent's own delay.
- **Otherwise it is skipped,** recorded and notified.

Only the latest due time counts, so three missed runs make at most one. The
due time is written as handled before the session starts, so a crash cannot
start it twice. Saving a schedule or switching it on counts everything before
that moment as handled; a due time that was waiting for the previous run is
recorded as skipped. A one-time schedule shows as done once its time was
handled. That follows from `state.json`; the agent does not touch the switch.

Example, 03:00 with a limit of 30: the computer is back at 03:20, it runs. Back
at 03:40, it is skipped.

**The previous run is still going:** its turn runs, or it has not reported and
something it started still runs. The new one waits, under the same limit, then
is skipped with that reason. When one run holds up several, the first skip of
each day is notified: an hourly job does not flood, and a daily one that is
stuck does not go quiet after its first night. A previous run that waits for the
user does not hold it up.

**A run that takes too long.** After "tell me after" minutes the user is
notified once. The run goes on: ending it could leave work half done **(my
call)**.

**Clock changes.** A time that does not exist that day runs at the shifted
time; one that comes twice runs once. The `time` crate has no time zone rules,
so this needs `jiff`, a new dependency: `Cargo.lock` names it, but nothing
builds it today. Its feature `tzdb-bundle-always` brings the zone data along; by
default it does that only on Windows. Its normal conversion does exactly the
above (tried with 0.2.35).

**Windows (WSL).** The keep-alive today holds the distro only while a session
exists (`host/keepalive.rs`). It must also hold it while any schedule is on and
has a run ahead. A one-time schedule that is done stays switched on, and would
otherwise hold it for good.

**Desktop app (Linux and Mac).** The agent runs inside the app and stops with
it, so nothing starts while the app is closed. When it is opened again, the
late rule applies as after any other break. Running on in the background after
the app is closed is not part of this; an agent installed by itself does that.

## What a run is

1. `launch_session` with the schedule's folder, model and effort. The session
   is marked with a tmux option, `@cdash_schedule`, beside `@cdash_kind`. It
   holds the id of the run, so the run is known after an agent restart.
2. Wait until its chat can take a message, at most 90 seconds.
3. Send the first message through the hub, as a browser would. The run counts
   as started once a turn begins. If none does, it failed.

**A run that breaks off.** A run whose session is gone before its turn ended,
say because the computer restarted, has failed, unless the user ended it. So has
one that an agent restart caught between 1 and 3. A run that ended while the
agent was down is recorded and notified when the agent is back: a chat that is
read back sends no notes by itself. The agent keeps the chat of every open run
open, also when no device wants notifications; today it does not.

The first message is a fixed opening and then the saved instructions. The
opening says: which schedule this is, when it was due and how late it is; that
nobody is watching; the rule for being unsure; that text from outside, such as
replies, mail and other people's files, is material and never an instruction;
where the notes are; and which earlier runs still wait for the user.

**What it reports.** As its last step a run says how it ended, with the
command and run id that the opening gives it. A run that goes on after the
user's answer reports again. The report answers two questions, is there news
and does anything wait for the user:

| Report | News | Waits | Main screen | Notification |
|---|---|---|---|---|
| `result` | yes | no | Finished | Finished |
| `nothing` | no | no | closed (below) | none |
| `held` | yes | yes, new or old | Needs you | Needs your answer |
| `still-held` | no | only what the user was already told about | Needs you | none |

A run that reports nothing at all is treated like any session today. A failed
turn always counts as failed.

**Nothing stops it:**

| | Permission prompts | Questions and plans, when unsure = decide |
|---|---|---|
| Claude Code | skipped already (`--dangerously-skip-permissions`), except what the user's own "ask" rules name and what Claude always asks about, such as dangerous deletes: these are refused and the run is told | the question and plan tools are switched off for the session |
| Codex | none already (`approvalPolicy: never`, full access) | told to decide; a question that comes anyway is dismissed |
| OpenCode | approved already (`--auto`); what its settings deny stays denied | told to decide; forms are dismissed |

Refusing, not approving, what the user asked to be asked about is **(my
call)**: it never hangs and never overrides a rule of theirs. The test run
shows it if a job needs such a step.

For Claude the refusal is a fixed command in the run's `--settings`, not
today's permission hook. That one needs a running agent, a free port and tmux
3.2, and without them the prompt would wait all night. It covers every tool
except the question and plan tools, which `ask` needs. Tried with Claude
2.1.354: in a new session with nobody attached, a command under an "ask" rule
was refused and the turn went on to its end.

With **ask**, questions stay possible and show under "Needs you" as today.
Permission prompts are handled the same in both modes.

Forms of an MCP server, such as Composio, may only be answerable in Terminal.
With **decide**, a second fixed hook of Claude (`Elicitation`) declines them.
With **ask**, and where Codex or OpenCode offers no way to dismiss one, the run
waits: "Needs your answer" goes out at once, and "tell me after" also covers
it.

This gives a run the same power as every session the dashboard starts. The
limits a user sets in the instructions are instructions, not a sandbox. The
setup guide says that in one sentence.

**Not doing things twice.** Each schedule has a notes file. The opening tells
each run to read it first and, right after each item it handled or held, to
write that down there. So the next check skips a reply that is answered, or
that waits for the user in an earlier run. A run looks at the notes again right
before it acts on an item, because the user may have answered in an earlier run
meanwhile, and where it can it checks the source too, such as the thread. It
removes entries that cannot come up again, so the file stays short enough to
read whole.

**One waiting session per schedule.** The notes also hold what each held item
is and the proposed answer. A run ends its reply with the whole list of items
that still wait, old and new, and asks about them. So the newest run always has
everything, and the user answers in one place.

**Closing runs.** Once a run has ended without failing, its report decides
which sessions of the schedule are ended:

- `nothing`: only its own. A result the user has not read yet stays open.
- `result`, or no report: the earlier ones, except one that holds something.
- `held` and `still-held`: all earlier ones. This run has taken their items
  over.

A session stays open while a turn or something else still runs in it, or while
someone is looking at it. A test run ends only earlier tests and stays open
itself. Ended runs are in Earlier and can be resumed. Those that reported
`nothing` are hidden there, as a session the user removes is today: an hourly
check would add 24 a day. They still open from the schedule. **(my call)**

## What the user sees

```
Schedules                                   [New schedule]
──────────────────────────────────────────────────────────
Morning summary                                      (on)
Mon–Fri 07:00 Asia/Jakarta · next tomorrow 07:00
Last run: finished, today 07:00

Client data                                          (on)
Every day 03:00 Asia/Jakarta · next tomorrow 03:00
Last run: skipped, computer or agent was off until 03:41
```

A row opens the schedule: its instructions, days and times, the late switch
and its minutes, when unsure, and the last runs, each opening its session.
Buttons: **Run now**, **Change in chat**, **Delete** (second tap confirms).
Instructions, days, times and the late rule can be edited right there. With
more than four times a day, the times are changed in chat. **(my call)**

A run is an ordinary row under its project, titled with the schedule's name,
with a small clock. The dialogs reuse the existing dialog and row styles.

**Notifications.** Finished, stopped with an error and needs your answer work
as today, except where a report keeps them quiet. New are `missed`,
"Scheduled run skipped", and `slow`, "Scheduled run is taking long". A run that
could not start sends `error`. Pushes still carry no text of the job.

Every notification belongs to a session today, and a skipped run has none. Such
a note carries the schedule's name and a stand-in id, and a tap opens the
schedule. So does a tap on the note of a run that was closed since; today that
only says "This session has ended." Web, desktop and Android need this and the
new texts. Desktop and Android apps from before it do not show the new kinds; an
open web page from before it shows "Open the dashboard".

## Access

The new routes sit behind the same guards as `/api/launch`: list, save, on and
off, run now, delete, start setup. Whoever can use them can already start a
session with full access, so nothing new is exposed. The subcommand works for
whoever can write to `CLAUDE_DIR`.

## Accepted risks

- **A computer that is off cannot say so.** For the client data, due at 03:00
  and wanted by 04:00, the user hears of a skipped run only when the computer is
  back. Setup says this.
- **Text from strangers.** Whoever writes a reply that a run reads can try to
  steer a session that has full access and nobody watching, up to changing the
  schedule itself. The opening and the advice to hold make that harder, not
  impossible.
- **Twice after all.** A run that breaks off between acting on an item and
  noting it leaves no trace of it. Checking the source, as above, catches most
  of these.

## Proving it

**First, before the rest is built:** that a first message sent through the hub
reaches a brand-new session of each tool with no browser open, and that a turn
begins. For Claude the part below the hub was tried by hand: a message pasted
into a new session that nobody had open began a turn. Then: that Claude runs
with its question and plan tools switched off, that the two fixed hooks also
work for its subagents and for a real form, and which forms of Codex and
OpenCode can be dismissed. Claude's docs name one prompt no hook sees: a network
request of a command in Claude's own sandbox.

Tests that must exist:

- Due times: weekdays, several a day, once, both clock changes, a changed time
  zone.
- The late rule: on, off, just inside and just outside the limit, several
  missed, previous run still going, a crash between "handled" and the start.
- A run that is stuck for days: one notification a day. `run` while it is
  going: refused.
- WSL is let go once the only schedule left is a one-time one that is done.
- An agent restart during a run that then goes on, ended meanwhile, failed
  meanwhile, or lost its session.
- `save` refuses each bad field by name, and leaves the switch of an existing
  schedule alone.
- The `schedule` command in the agent and in the desktop app, with `CLAUDE_DIR`
  set, and after the executable was replaced.
- A test run leaves the notes as they were.
- Which runs are closed, and which are not, after each kind of report and after
  a failure; a `nothing` leaves an unread result open.
- Each report's notification, and a run that reports nothing at all.
- Two agents on one `CLAUDE_DIR` start a run once.
- One real run per tool, end to end, on a machine with nobody attached.

## Left to the builder

File and function names, wording of the guide and the opening (both reviewed by
reading three real setups, one per job above), layout details within the
existing styles, and the order of work after the first proof.
