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
- A run that was skipped, failed or takes too long says so. Nothing is missed
  silently, and a run with no news stays quiet.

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
   must never do. For anything public or sent to others, always ask this.
4. Settle what happens when it is unsure: **decide** itself and list what it
   assumed, or **ask** and wait.
5. Use each account or tool the job needs once, read-only, and say which ones
   do not work.
6. Settle when: days, times and time zone, or one date and time. Then the late
   rule: on or off, and the limit. Then how long a run may take before the
   user is told.
7. Show the whole schedule, wait for a yes, and save it switched off.
8. Offer a test run (below), put what it taught into the instructions, and
   switch the schedule on when the user agrees.

The instructions it writes must stand alone: a run knows nothing of the setup
chat.

It saves with a new subcommand of the agent, beside `link`:

```
cdash-agent schedule save        # one schedule as JSON on stdin; prints its id, or what is wrong
cdash-agent schedule show <id>
cdash-agent schedule test <id>
cdash-agent schedule report <run> result|nothing|held|still-held   # used by the runs
```

`save` checks everything and names each problem, so the tool can correct
itself. The guide contains the full path of the agent's executable and the
time zone of the user's browser. **(my call)**

**Test run.** A real run, in its own session, under the same conditions as at
night, but its first message adds: this is a test; prepare everything, and do
not post, send or change anything outside the folder. The user can allow the
real thing in the setup chat; the guide then says so in the test. **(my
call)**

**Change in chat** on a schedule opens the same kind of chat with the current
schedule in its first message.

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
- one small file per run with what it reported.

**One agent runs them.** Two agents can share one `CLAUDE_DIR`, and both would
start every run. So the agent that holds a file lock runs the schedules, as
`cdash-remote.lock` does for remote access. The other still shows the list and
says that another agent runs them.

Deleting a schedule deletes this folder. Its past sessions stay in Earlier.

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
that moment as handled. A one-time schedule switches itself off after its time
was handled.

Example, 03:00 with a limit of 30: the computer is back at 03:20, it runs. Back
at 03:40, it is skipped.

**The previous run is still going.** The new one waits, under the same limit,
then is skipped with that reason. A previous run that waits for the user does
not hold it up.

**A run that takes too long.** After "tell me after" minutes the user is
notified once. The run goes on: ending it could leave work half done **(my
call)**.

**Clock changes.** A time that does not exist that day runs at the shifted
time; one that comes twice runs once. The `time` crate has no time zone rules,
so this needs `jiff` with its bundled time zone data. It is already in
`Cargo.lock`.

**Windows (WSL).** The keep-alive today holds the distro only while a session
exists (`host/keepalive.rs`). It must also hold it while any schedule is on.

## What a run is

1. `launch_session` with the schedule's folder, model and effort. The session
   is marked with a tmux option, `@cdash_schedule`, beside `@cdash_kind`, so
   it is known after an agent restart.
2. Wait until its chat can take a message, at most 90 seconds.
3. Send the first message through the hub, as a browser would. The run counts
   as started once a turn begins. If none does, it failed.

An agent that restarts between 1 and 3 records that run as failed and notifies.

The first message is a fixed opening and then the saved instructions. The
opening says: which schedule this is, when it was due and how late it is; that
nobody is watching; the rule for being unsure; where the notes are; and which
earlier runs still wait for the user.

**What it reports.** As its last step a run says how it ended, with the
command and run id that the opening gives it:

| Report | Main screen | Notification |
|---|---|---|
| `result` | Finished | Finished |
| `nothing` | Seen | none |
| `held`: something new waits for the user | Needs you | Needs your answer |
| `still-held`: only items the user was already told about | Needs you | none |

A run that reports nothing at all is treated like any session today. A failed
turn always counts as failed.

**Nothing stops it:**

| | Permission prompts | Questions and plans, when unsure = decide |
|---|---|---|
| Claude Code | skipped already (`--dangerously-skip-permissions`), except what the user's own "ask" rules name and a few dangerous deletes: these are refused and the run is told | the question and plan tools are switched off for the session |
| Codex | none already (`approvalPolicy: never`, full access) | told to decide; a question that comes anyway is dismissed |
| OpenCode | approved already (`--auto`); what its settings deny stays denied | told to decide; forms are dismissed |

Refusing, not approving, what the user asked to be asked about is **(my
call)**: it never hangs and never overrides a rule of theirs. The test run
shows it if a job needs such a step.

With **ask**, questions stay possible and show under "Needs you" as today.
Permission prompts are handled the same in both modes.

Some forms, such as those of an MCP server like Composio, may only be
answerable in Terminal. Where a tool offers no way to dismiss one, the run
waits: "Needs your answer" goes out at once, and "tell me after" also covers
it.

This gives a run the same power as every session the dashboard starts. The
limits a user sets in the instructions are instructions, not a sandbox. The
setup guide says that in one sentence.

**Not doing things twice.** Each schedule has a notes file. The opening tells
each run to read it first and, right after each item it handled or held, to
write that down there. So the next check skips a reply that is answered, or
that waits for the user in an earlier run.

**One waiting session per schedule.** The notes also hold what each held item
is and the proposed answer. A run ends its reply with the whole list of items
that still wait, old and new, and asks about them. So the newest run always has
everything, and the user answers in one place.

**Closing runs.** Once a run has ended without failing, earlier runs of the
same schedule are ended too. An earlier run that holds something is only ended
when the later one reported `held` or `still-held`, so it has taken the items
over. One stays open while a turn or something else still runs in it, or while
someone is looking at it. Ended runs are in Earlier and can be resumed.

## What the user sees

```
Schedules                                   [New schedule]
──────────────────────────────────────────────────────────
Morning summary                                      (on)
Mon–Fri 07:00 Asia/Jakarta · next tomorrow 07:00
Last run: finished, today 07:00

Client data                                          (on)
Every day 03:00 Asia/Jakarta · next tomorrow 03:00
Last run: skipped, computer was off until 03:41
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
schedule. Web, desktop and Android need this and the new texts. Desktop and
Android apps from before it do not show the new kinds; an open web page from
before it shows "Open the dashboard".

## Access

The new routes sit behind the same guards as `/api/launch`: list, save, on and
off, run now, delete, start setup. Whoever can use them can already start a
session with full access, so nothing new is exposed. The subcommand works for
whoever can write to `CLAUDE_DIR`.

## Proving it

**First, before the rest is built:** that a first message reaches a brand-new
session of each tool with no browser open, and that a turn begins. Reading the
code says it can; nobody has run it. Then: that Claude runs with its
question and plan tools switched off, that its permission hook can refuse what
an "ask" rule names, and which forms of Codex, OpenCode and MCP servers can be
dismissed.

Tests that must exist:

- Due times: weekdays, several a day, once, both clock changes, a changed time
  zone.
- The late rule: on, off, just inside and just outside the limit, several
  missed, previous run still going, a crash between "handled" and the start.
- `save` refuses each bad field by name.
- Which earlier runs are closed, and which are not, after each kind of report
  and after a failure.
- Each report's notification, and a run that reports nothing at all.
- Two agents on one `CLAUDE_DIR` start a run once.
- One real run per tool, end to end, on a machine with nobody attached.

## Left to the builder

File and function names, wording of the guide and the opening (both reviewed by
reading three real setups, one per job above), layout details within the
existing styles, and the order of work after the first proof.
