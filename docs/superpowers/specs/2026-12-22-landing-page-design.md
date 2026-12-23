# Landing page with a live demo

Status: **approved by the user on 2026-12-23**, with three changes that are in here and in the
mockup (v9): plain "No" in the comparison, the animal joke, and a working "Other systems".

Mockup, with the exact copy and layout the user has been reacting to:
[2026-12-22-landing-page-mockup.html](2026-12-22-landing-page-mockup.html). The mockup is a throwaway: port it, do not ship it.

## Why

The relay's page at `https://<relay-domain>/` works, but a stranger sees "My computers",
one sentence and two sign-in buttons. The user wants a landing page that says what RC
Dashboard is and convinces people of its use and advantages, with sign-in still there.

The user's own test for it: "We all already know Claude Remote Control can already do
'coding agent asks you, answer from your phone' stuff." The page must answer why someone
who has Remote Control would want this.

## Goals

- A visitor who uses Claude Code, Codex or OpenCode can tell within the first screen what
  this is, and can try it there without installing anything.
- The page answers "why not just Claude Remote Control?" directly.
- Google and GitHub sign-in are one click away on the first screen.
- Someone already signed in still lands on their computers, not on the marketing page.

## Non-goals

- The sealed (end-to-end encrypted) relay. Postponed by the user on 2026-12-22.
- The full dashboard running on sample data. The user chose a small demo in the page.
- Analytics or trackers: the privacy page promises none.
- User counts and testimonials: there are none to show yet.
- A new domain, code signing, a permission-prompt setting in the app, README rewrites. PR #110 already corrects the install steps.

## It fails if

- It sells "answer your agent from your phone", new sessions from the phone, notifications
  or model choice as things Remote Control lacks. It has all four.
- It claims something about RC Dashboard, Claude or Codex that is not true.
- Signing in, `/open?host=...` or signing out works any worse than today.

## Approaches

1. **Everything in the relay, with a small hand-made demo inside the page. Chosen by the
   user.** One thing to deploy, loads fast, seen without a click. Against: the demo is a
   copy, so it needs a touch-up when the dashboard changes a lot, and the page is down
   when the relay is.
2. The real dashboard on sample data at `/demo`, served by the relay. Always current, but
   about 1 MB more to load and one click away.
3. Page and demo on separate static hosting. Up when the relay is down, but two things to
   deploy and one address to split between them.

For the look, the user chose direction A (product first) over B (the visitor answers an
agent's question) and C (pixel art): B and C do not answer the Remote Control question.

## The page, top to bottom

Copy is in the mockup. Order and purpose:

1. **Header.** Icon, wordmark, "Already set up? Sign in with" Google, GitHub.
2. **First screen.** "One remote for Claude Code, Codex and OpenCode.", one paragraph,
   **Set it up** (goes to section 6), **Why not just Remote Control?** (goes to section 3),
   and beside the words **one live phone**, open on a question from OpenCode. The words come
   first on a phone. The caption says it is a demo and how to reach the rest of it.
   Beside the phone, a short aside with an arrow: "Why “koala”? Every new session starts out
   as an animal. A few messages in, it gets a real name." (asked for by the user on
   2026-12-23, to sound less formal). It is the page's one joke; do not add more.
3. **Comparison** with Claude Remote Control and Codex on mobile, then "When you don't
   need this". On a phone every row shows all three products, stacked. v7's table showed
   only RC Dashboard there, with nothing to say the others were a swipe away.
4. **An Android phone is enough** (asked for by the user on 2026-12-22): the agents run on
   the phone itself. Three steps up in reach, each with things you could ask: whole
   repositories, the phone through Shizuku, everything with root. Then "Try it on a spare
   phone first". Also a row in the comparison, a link in setup step 1 and a line in the
   iPhone answer. **It stays among the first sections**: the user turned down moving it
   below setup.
5. **Day to day**: one chat for all three agents, with notifications, beside a picture of
   the desktop; Claude Code history; the terminal on a phone; the agent's browser; two short
   points. On a phone the wide pictures are cut to one part that can be read.
6. **Setup in three steps**, on a dark band, with the download button and both sign-in
   buttons again. On a phone, step 1 says to do it at the computer and offers **Copy link**.
   Below it, always visible: agents started here act without asking permission first.
7. **Fair questions**: cost, who can open my computer, how agents are affected, memory,
   sleep, iPhone, install warnings, relay down. The cost answer says the relay is free with
   no guarantees and may be slow or down (the user's decision). Memory is one answer; the
   table against five other tools is gone, and so is the separate access section.
8. **Footer**: GitHub, Security (the README's section), Privacy, Run your own relay
   (`docs/relay.md`), "Apache-2.0. Not affiliated with Anthropic or OpenAI."

The user had "You're trusting whoever runs the relay" removed, and on 2026-12-23 also turned
down a "What the relay can see" link. Do not add either to the landing page; the fact stays
on the privacy page. For the same reason never write that *only* the owner's account can
open a computer: say it opens for that account and not for other users.

### Where each comparison claim comes from

Checked 2026-12-22 against `code.claude.com/docs/en/remote-control`,
`learn.chatgpt.com/docs/mobile` and `.../remote-connections`. Check again just before
launch and update the date under the table.

- Claude, starting a session: a folder must first be made available at the computer
  ("Start a new session from your phone or browser").
- Claude, old sessions and terminal: `/resume` and other terminal-interface commands work
  only from the local CLI ("Limitations").
- Claude, needs: Pro, Max, Ultra, Team or Enterprise; no API keys, Bedrock, Google Cloud
  or Foundry ("Requirements").
- Claude, the agent's browser: the docs offer no way to watch it. They do let Claude *use*
  Chrome on the computer (`--chrome`). The user chose a plain "No" over "Not in its docs".
- Codex: hosts are the ChatGPT desktop app on macOS or Windows; existing chats can be
  continued; terminal output and screenshots can be reviewed.

- Agents on the phone itself: both products' docs mention Android only as the phone you
  connect from. The cells say "No", for the same reason.

Do not claim RC Dashboard works with API keys or Bedrock: untested.

About RC Dashboard, from the code:

- Claude Code starts with `--dangerously-skip-permissions` and Codex with approvals `never`
  and full access. OpenCode starts with `--auto`, which approves whatever its settings do not
  explicitly deny (`opencode-remote.mjs`, and `opencode --help`).
- Codex needs Node.js 22 and Codex 0.162.1 or later. OpenCode needs Node.js 22 and OpenCode
  2.1.4 or later within version 2. Claude Code needs Node.js only for summaries.
- Old sessions: every Claude Code session, including those from before the install. For
  Codex and OpenCode, only sessions RC Dashboard started. Do not write "every past session"
  or "all your sessions". Listing the others would be a separate feature.
- 7.5 MiB is the agent alone on Linux with no relay linked. The desktop app uses about 61 MB
  on macOS. The memory answer gives both.
- "Agents don't stop to ask" was wrong: they do ask questions. They act without asking
  *permission*.
- Names: a session starts as `project · animal`. After the third message a title of 3 to 7
  words replaces the animal, and it is made once more at the tenth; a rename by hand always
  wins (`names.rs`, `summaries.rs`, in releases since v0.11.0, for all three agents). Without
  a summary model the animal stays, so do not promise the exact moment.
- The page says only Claude Code sessions open in the Claude app, as the README does. The code
  also makes that link for Codex and OpenCode. Say so only after trying it.

### What the Android section may claim

- The agent runs in F-Droid Termux; the Android app gives a setup command to paste once
  (README, "Platform notes"). A linked Android device is reachable through the relay (#100).
- RC Dashboard has run Codex (#34) and OpenCode (#94) on a real Android device. The user's
  earlier `termux-claude-autoremote` ran Claude Code there, with Shizuku.
- **None of the three ships an Android build.** The page says so. RC Dashboard does not
  install them either: never write "RC Dashboard installs Claude Code on your phone".
- Community builds new enough on 2026-12-22: Codex 0.175.0 (`codex-android`) and 0.163.0
  (`@mmmbuto/codex-cli-termux`, its final release); OpenCode 2.3.2
  (`C04-wq/opencode-termux`) and 2.4.2 (`MBanucu/opencode-termux-setup`). The best-known
  OpenCode build, `guysoft/opencode-termux`, is too old and names its command `opencode2`,
  so it does not work here. Claude Code: `gtbuchanan/claude-code-termux`,
  `Cir0cuit/claude-code-termux`.
- Shizuku gives what `adb shell` can do, through its `rish` command: install and remove apps,
  change settings, tap and take screenshots. Other apps' private data needs root.
- The agent's browser is not mentioned for Android: untested there.
- 2026-12-23: Termux now packages Codex 0.180.0 and OpenCode 2.6.7 itself, and the guide uses those.

**New guide, `docs/android.md`**, behind "Set it up on Android": Termux from F-Droid; which
builds to install, and that they are not official; the app's setup command; Shizuku and
`rish`; root; stopping Android from killing background processes (`signal 9`); and the
spare-phone warning. Every command in it is run on a real Android device first.

## The demo

Plain JavaScript, no network. The user asked for it to match the product without cutting too
many features, so it uses **the dashboard's own stylesheet and page structure** with sample
data. The mockup is the reference for what works.

**One phone, no switch.** A first version showed a window beside a phone, and the user found
it weird that clicking one changed the other. v6 and v7 had a Desktop / Phone switch, but the
first screen then opened on eight usage meters and showed no phone. The user agreed on
2026-12-23 to one phone, with the desktop as a picture further down. The phone layout has
every feature below, the effort dropdown included.

**It opens on a question** from OpenCode, with Submit in view on a 680 px high screen. It does
not take the focus when the page loads. When the visitor answers, `mobile-app · koala` becomes
`mobile-app · Save posts offline`, the aside says "Bye, koala. That session has a real name
now.", and the caption drops the question. Any demo session does this after three messages.
Animals come from the app's own list of 32: "otter" and most others in v8 were not on it.
Closing the chat shows the full session list.

What works in it:

- **Launch**: type or browse to a folder, choose a model from all three agents or a plain
  terminal, choose the **effort** (OpenCode shows its variants instead), press Launch.
- **Usage**: CPU, memory, disk and battery, and the Claude and Codex limits.
- **Running**: one session per agent, with branch, status, age and last message. Chat, Open in
  Claude, Terminal, Browser, rename, and end with "Sure?".
- **Pinned and Resumable**: summary, model and effort, Resume, pin, hide.
- **Search** over names, folders, branches, summaries and messages.
- **Chat**: full screen, as on a phone. Task list, Changes,
  model and effort for the session, Stop, attach (nothing is uploaded), and a question card
  to answer. Whatever is typed is shown as text, and the reply says it is a demo.
- **Terminal**: the same conversation. Typing works, `/model` opens a menu for the arrow keys,
  Enter and Esc. The phone shows the key bar.
- **Browser**: two tabs; completing a postcode clears the error and continues.
- **⋯ menu**: Remote Control, Notifications and the dark theme.

Left out: servers, remote access setup, stream codec, logs, side questions and the slash
menu. "Open in Claude" only says what it would do.

How it is built:

- The demo lives in an `<iframe>` filled by the page's own script through `srcdoc`, so the
  dashboard's phone layout responds to the frame and its styles cannot leak into the landing
  page. It loads no page, so `X-Frame-Options: DENY` stays as it is.
- The relay serves `public/style.css` as the demo's stylesheet, embedded from `public/` like
  the font, not copied. Its font address has to resolve there. A second, small stylesheet
  covers what the dashboard draws with xterm.js or video.
- On a touch screen a swipe over the open chat moves the landing page on. Behind it the
  session list is locked, or the swipe would scroll that instead and the page would seem stuck.
- The markup is still a copy of what `public/app.js` and `public/chat/` produce. When those
  change a lot, the demo needs a touch-up.

It is labelled as a live demo with sample data. It stores nothing. Delays are off under
`prefers-reduced-motion`. Everything works by keyboard, and a redraw keeps the focus where it
was. The demo appears only once it is drawn: without JavaScript, or if its script fails, it stays
hidden and the rest of the page still reads. An empty box is never shown.

## How it fits what exists

- **One address, three states.** `/` serves one document. Signed out: the landing page.
  Signed in: "My computers", unchanged. Signed out with an open waiting (`/open?host=...`
  or the stored one): today's short "Sign in to open your computer." view, not the landing
  page. `/` has to stay the sign-in return address: Supabase accepts only that exact one,
  and the README, the apps and the consent screen link to it.
- **No flash.** A signed-in visitor, or one returning from Google or GitHub, must not see
  the landing page first. The Supabase session in `localStorage` and the `code` in the
  return address are both readable before anything is drawn.
- **Sign-in** uses `app.js`'s existing `signIn`, including its check that the account
  service is up. Errors and the "You are signed out" messages must be visible and announced
  on the landing page, near the header.
- **If `/config.json` or the account service is down**, the landing page still shows; the
  error appears when someone tries to sign in.
- **House rules in `test/relay-page.test.mjs` stay**: no inline script, style or handler, no
  `innerHTML`, no origin named in the scripts or stylesheet, text from others only as text.
  Three change: "three scripts, in order"
  includes the demo's file; `index.html` may link to `#` anchors and name
  `github.com/ptrkhh/rc-dashboard` and its `raw.githubusercontent.com` files, nothing else;
  the landing page's stylesheet may use `url()` for its own font only, and the
  dashboard's stylesheet is exempt. Scripts, styles and images
  still load only from the page's own name.
- **Existing styles.** `style.css` also styles "My computers" and Privacy, which support
  dark mode. The landing page is light only, as in the mockup; the other two keep theirs.
- **Files** are embedded by `crates/relay/src/page.rs`, like today. The font comes from
  `public/vendor/`, not a second copy.
- **Caching.** The relay marks all its own answers `no-store`. Images and the font change
  to `public, max-age=86400` so Cloudflare can keep them and the operator's home connection
  is spared. Everything else the relay answers itself stays `no-store`. Answers that come
  from a computer pass through unchanged, as today.
- **Weight.** The four pictures are over 1.4 MB as PNG. Ship them as WebP, sized for how
  they are shown and loaded lazily. First load without them: under 800 KB before
  compression, of which the font is 352 KB, supabase-js 223 KB, the dashboard's stylesheet
  70 KB and the demo about 40 KB.
- **Search and sharing.** Title "RC Dashboard: one remote for Claude Code, Codex and
  OpenCode", a description, a favicon (today 404) and a share image: the retaken
  desktop screenshot at 1200 by 630, kept in `docs/screenshots` and linked from GitHub, so
  the page needs no address of its own filled in. "My computers" sets
  its own title when it shows.
- **Other people's relays** show the same page. That is accepted.

### Download button

The first-screen button says **Set it up** and goes to section 6, because setup happens at
the computer and many visitors will be on a phone. The button there names the visitor's system and
downloads that file from `releases/latest/download/`:

| Visitor's system | File |
|---|---|
| Windows | `cdash-tauri-windows-x64.exe` |
| Mac | `cdash-tauri-macos-arm64.dmg`, labelled "Mac with Apple silicon" |
| Linux | `cdash-tauri-linux-x64.AppImage` |
| Android | `cdash-dashboard-android-arm64.apk` |
| iPhone, iPad, unknown | "See all downloads", to the releases page |

**"Other systems"** opens a list in place, without JavaScript (`<details>`): Windows, Windows
on Arm, Mac with Apple silicon, Linux, Linux on Arm, a server or Docker (the README's
section), and all files for this version (the releases page). The Android app is linked in
step 3. All of these returned 200 on 2026-12-23. The install-warning answer links to the README's steps.

## Also in this work

- **The app's own tagline** says "Remote Control Dashboard for Claude Code", which
  contradicts the page. Change it to "One remote for Claude Code, Codex and OpenCode" in
  `public/index.html` (header and description) and `public/manifest.json`. It reaches
  people with the next app release.
- **Retake `docs/screenshots`** with `scripts/screenshots.mjs`: the current ones predate
  #102, #106 and #108 and show the old tagline. Add the desktop with a chat open and all
  three agents in the list, and a row of old sessions (the mockup's `-desktop.webp` and
  `-history.webp`). In the script's sample data, use animals from the app's list for running
  sessions and real titles for old ones. For the page, export pictures
  without their shadow, which stops in a hard line at the edge of the file; CSS draws it.
- **Privacy page.** It says Cloudflare and the operator "could see what passes through".
  By this project's own trust notes, whoever controls either could also open the computers
  used through the relay. Say so there in one plain sentence, and move its "Last changed"
  date.
- **`docs/relay.md`** describes `/` as the "My computers" page. Update it.

## Checks

- `node --test` for the page: the three states, no flash, sign-in from both places, the
  signed-out message, the system-to-file table, and the demo's steps including markup typed
  into the chat.
- Relay tests: new files, their types and caching; `no-store` everywhere else.
- In a real browser at 1280 and 390 px wide: no sideways scrolling, keyboard only, reduced
  motion, JavaScript off.
- Contrast at least 4.5:1 for text.
- At 390 px every comparison row shows all three products, and swiping over the demo moves
  the page.

## Before it goes live

- On a real Android device, follow `docs/android.md` from the start: launch all three agents,
  and try each example prompt shown on the page. Remove from the page whatever does not work.
- On a real phone and a Windows computer, get a notification from a finished session: the
  README says neither has been checked yet, and the page now mentions notifications.
- **Every download link must return 200**, the list under "Other systems" included. The Mac
  file was missing from v0.14.0 on 2026-12-22 and is there since.
- **Every new release has a gap** when "latest" has no files yet: 34 minutes for v0.13.0,
  most of a day for part of v0.14.0. Keep a release a draft until its files are attached.
  Check that the release workflow can attach to a draft before relying on this.
- Real sign-in with Google and with GitHub on the deployed page.
- Deploying means rebuilding the relay on the operator's machine, which drops open
  connections for a moment. Ask the user before doing it.

## Known risk

The mascot is modelled on Anthropic's Clawd. It is already the app's icon; a public page
makes it more visible. Whether Anthropic allows it has not been checked. The user has been
told.

## Codex without Claude Code

Decided by the user: fix it now. PR #110 lets Codex and OpenCode run when Claude Code is not
installed and adds the Node.js 22 requirement to the README. The page may say "whichever
agents you already use" only once a release contains that fix.

## Left to the builder

File layout inside `crates/relay/page/`, how the state is decided before the first paint,
image sizes and tooling, how the demo's code is structured, and small wording fixes that
keep the meaning.
