# Landing page with a live demo

Status: draft, waiting for the user's approval. 2026-12-22.

Mockup, with the exact copy and layout the user has been reacting to:
[2026-12-22-landing-page-mockup.html](2026-12-22-landing-page-mockup.html). Its
`/files/...` images are `docs/screenshots/*.png`, `public/icon.svg` and
`public/vendor/InterVariable.woff2`. The mockup is a throwaway: port it, do not ship it.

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
- A new domain, code signing, a permission-prompt setting in the app, README rewrites
  beyond the lines named below.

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
   **Download** (goes to section 7), **Why not just Remote Control?** (goes to section 3),
   and the demo beside it (below it on narrow screens).
3. **Comparison** with Claude Remote Control and Codex on mobile, then "When you don't
   need this".
4. **Screenshots**: old sessions, terminal on a phone, browser view, plus three short points.
5. **Memory and disk** against Herdr TUI, Rex, Herdr World, T3 Code and Orca, from the
   README's measurements, linking to how they were measured.
6. **How access to your computer works**: other users can't get in, nothing to open on
   your router, agents run without asking permission.
7. **Setup in three steps**, with the download button and both sign-in buttons again.
8. **Fair questions**: cost, how agents are affected, sleep, iPhone, install warnings,
   relay down. The cost answer says the relay is free with no guarantees and may be slow
   or down (the user's decision).
9. **Footer**: GitHub, Security (the README's section), Privacy, Run your own relay
   (`docs/relay.md`), "Apache-2.0. Not affiliated with Anthropic or OpenAI."

The user asked for the "You're trusting whoever runs the relay" item to be removed from
section 6. Do not add it back to the landing page. The fact stays on the privacy page.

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
- Claude, the agent's browser: the docs do not mention it. **The cell must say "Not in its
  docs", not the mockup's "No".**
- Codex: hosts are the ChatGPT desktop app on macOS or Windows; existing chats can be
  continued; terminal output and screenshots can be reviewed.

Do not claim RC Dashboard works with API keys or Bedrock: untested.

## The demo

Hand-made, plain JavaScript, no network. A window ("Your computer, in any browser") beside
a phone. The mockup's behaviour is what the user approved seeing:

- **Launch**: choose a project and an agent; a card appears and the phone shows it start.
- **Resume**: an old session moves to Running and says where it left off.
- **Chat**: whatever is typed is shown as text, and the reply says it is a demo.
- **Terminal**: the arrow keys and Enter change the model; Esc cancels. Tab, Ctrl, left
  and right are shown and do nothing.
- **Browser**: completing a postcode clears the error and lets the visitor continue.

It is labelled as a demo with sample data. It stores nothing. Animations and delays are
off under `prefers-reduced-motion`. Everything works by keyboard and has a label. Without
JavaScript the demo is hidden and the rest of the page still reads.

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
  The rule "three scripts, in order" changes to include the demo's file.
- **Existing styles.** `style.css` also styles "My computers" and Privacy, which support
  dark mode. The landing page is light only, as in the mockup; the other two keep theirs.
- **Files** are embedded by `crates/relay/src/page.rs`, like today. The font comes from
  `public/vendor/`, not a second copy.
- **Caching.** The relay marks all its own answers `no-store`. Images and the font change
  to `public, max-age=86400` so Cloudflare can keep them and the operator's home connection
  is spared. Everything else stays `no-store`, and so must every answer for a computer's
  name.
- **Weight.** The three screenshots are 1.4 MB as PNG. Ship them as WebP, sized for how
  they are shown and loaded lazily. First load without them: under 700 KB before
  compression, of which the font is 352 KB and supabase-js 223 KB.
- **Search and sharing.** Title "RC Dashboard: one remote for Claude Code, Codex and
  OpenCode", a description, a favicon (today 404) and a share image. "My computers" sets
  its own title when it shows.
- **Other people's relays** show the same page. That is accepted.

### Download button

The first-screen button always goes to section 7, because setup happens at the computer
and many visitors will be on a phone. The button there names the visitor's system and
downloads that file from `releases/latest/download/`:

| Visitor's system | File |
|---|---|
| Windows | `cdash-tauri-windows-x64.exe` |
| Mac | `cdash-tauri-macos-arm64.dmg`, labelled "Mac with Apple silicon" |
| Linux | `cdash-tauri-linux-x64.AppImage` |
| Android | `cdash-dashboard-android-arm64.apk` |
| iPhone, iPad, unknown | "See all downloads", to the releases page |

"Other systems" goes to the releases page, and "On a server or in Docker" to the README's
section. The install-warning answer links to the README's steps.

## Also in this work

- **The app's own tagline** says "Remote Control Dashboard for Claude Code", which
  contradicts the page. Change it to "One remote for Claude Code, Codex and OpenCode" in
  `public/index.html` (header and description) and `public/manifest.json`. It reaches
  people with the next app release.
- **Retake `docs/screenshots`** with `scripts/screenshots.mjs`: the current ones predate
  #102, #106 and #108 and show the old tagline.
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

## Before it goes live

- **The Mac download returns 404** on v0.14.0: its build job was cancelled. Fix the release
  or point Mac visitors to v0.13.0 first. Every download link must return 200.
- Real sign-in with Google and with GitHub on the deployed page.
- Deploying means rebuilding the relay on the operator's machine, which drops open
  connections for a moment. Ask the user before doing it.

## Known risk

The mascot is modelled on Anthropic's Clawd. It is already the app's icon; a public page
makes it more visible. Whether Anthropic allows it has not been checked. The user has been
told.

## Left to the builder

File layout inside `crates/relay/page/`, how the state is decided before the first paint,
image sizes and tooling, how the demo's code is structured, and small wording fixes that
keep the meaning.
