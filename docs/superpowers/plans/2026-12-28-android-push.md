# Android push Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Finish Android notifications over Web Push through FCM: alerts per computer, taps that open the right one, and an end to them when a computer goes.

**Architecture:** The proof (`Push.kt`, `Show.kt`) registers one Web Push instance per server, named by its base (`https://<label>.<relay>`, or this device's agent). Kotlin keeps the taps and shows the alerts; Rust decides which page a tap is for and opens it.

**Tech Stack:** Kotlin plugin `crates/tauri-plugin-cdash-watch`, Rust app `crates/tauri-app`, `org.unifiedpush.android` connector 3.3.6 and embedded-fcm-distributor 3.1.0.

**Spec:** `docs/superpowers/specs/2026-12-28-android-push-design.md`

## Global Constraints

- The agent and the page do not change; "Finished" stays not urgent.
- An alert always names its computer in small print ("This device" for the phone's own agent); the title stays the project folder.
- Phones without Google Play services behave as in v0.16.0, except for the computer's name on the alert.
- Desktop apps do not change.

## Review Focus

- A tap that starts the app while it reopens the computer viewed last: the tap's computer ends up on screen (task 2).
- A tap for a computer that is off or no longer listed: the server list says why, and nothing loops (task 2).
- The same session name on two computers: two alerts, and opening one chat clears one (task 1).
- Registering again fails while an older registration works: no background service, so no alert twice (task 1).
- Notifications switched off while a registration is on its way: it does not come back (task 1).

---

### Task 1: Alerts per computer

**Files:** `Push.kt`, `Show.kt`, `Notes.kt`, `WatchService.kt`, `WatchPlugin.kt`, `NotesTest.kt`; `crates/tauri-plugin-cdash-watch/src/lib.rs`

**Produces:** Kotlin `fun tagOf(base: String, session: String): String`; plugin commands `clear {base, session}` and `keep {servers: {base: name}}`; Rust `Watch::clear(&self, base: &str, session: &str)`, `Watch::keep(&self, servers: &BTreeMap<String, String>)`; `take_open` answers `{s, p, base}`.

- [ ] Test `tagsKeepComputersApart`: `tagOf` differs for two bases with one session, and for one base with two sessions. Run the plugin's JVM tests; it fails to compile.
- [ ] A name is stored for a base only once its agent has the subscription; until then it waits in memory. A base without a stored or waiting name is ignored by `onNewEndpoint` and `onMessage`. `stop` forgets both.
- [ ] A failed registration starts the background service only when that base has no stored name; the battery question comes on the next page load after a failure.
- [ ] `keep` unregisters every base that is not in `servers` and takes over the names of the others.
- [ ] Alerts show the time in the note's `t`, are tagged with `tagOf`, and carry the base for the tap.
- [ ] The proof's extra words go.
- [ ] JVM tests pass and the shrunken test app builds. Commit.

### Task 2: A tap opens its computer

**Files:** `crates/tauri-app/src/servers.rs`, `lib.rs`

**Consumes:** `take_open` with `base`. **Produces:** `servers::Tap`, `servers::Openings`, `fn for_page(page: &Url, home: &Url, base: &str) -> bool`.

- [ ] Tests: `a_tap_is_for_the_page_of_its_own_computer` (`for_page`: same origin yes, another computer no, the app's own page only for a base that is not `https`), `a_tap_is_tried_twice_at_most`, `the_newest_opening_wins`.
- [ ] `notify_take_open` keeps the tap until the page it is for asks. Any other page makes the app open that computer (this device: the app's own page) and gets `None`. After two tries, or when the computer cannot be opened, the tap is dropped; the second case shows the server list with the reason.
- [ ] `computer_open` goes on after its probe only while no newer opening has begun.
- [ ] A warm tap asks through the same command: the plugin has the page call `notify_take_open`.
- [ ] `cargo test -p cdash-tauri`, clippy, and `cargo check` for `aarch64-linux-android` pass. Commit.

### Task 3: Alerts end with the computer

**Files:** `crates/tauri-app/src/account.rs`, `servers.rs`, `lib.rs`; `README.md`

**Consumes:** `Watch::keep`. **Produces:** `servers::set_computers(app, Option<&Vec<Computer>>)`, `servers::alerting(local: Option<String>, computers: &[Computer], domain: Option<&str>) -> BTreeMap<String, String>`.

- [ ] Test `only_listed_servers_may_alert`: listed computers by origin with their names, this device only when it is in the list, a computer with a bad address not at all.
- [ ] Every change of the computer list, and removing this device, calls `keep` with `alerting(...)`.
- [ ] The README's Notifications section says how Android gets its alerts, and what still uses the background service.
- [ ] All tests pass. Commit, push, and build an APK for the owner.
