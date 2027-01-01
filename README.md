<p align="center">
  <img src="public/icon.svg" alt="" width="96" />
</p>

<h1 align="center">RC Dashboard</h1>

<h3 align="center">Your coding agents, from any device.</h3>

<p align="center">
  Start, chat with and resume <b>Claude Code</b>, <b>Codex</b> and <b>OpenCode</b> sessions from your phone or any browser.<br>
  They keep running, unchanged, on a computer you own.
</p>

<p align="center">
  <a href="https://github.com/ptrkhh/rc-dashboard/releases/latest"><b>Download</b></a>
  &nbsp;·&nbsp; <a href="#get-started">Get started</a>
  &nbsp;·&nbsp; <a href="#how-it-compares">How it compares</a>
  &nbsp;·&nbsp; <a href="#access-and-security">Security</a>
</p>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/hero-dark.png">
  <img src="docs/screenshots/hero-light.png" alt="The dashboard on a desktop: two sessions under Needs you, the running ones under their projects, and earlier ones with a summary. In front of it, a phone with the chat of one session open">
</picture>

## Why RC Dashboard

Coding agents do their best work while you are away from the keyboard, until they stop to ask you something. RC Dashboard puts every session in your pocket, so one question never stalls an afternoon of work.

- **Launch from anywhere.** Tap **+**, pick a project, choose Claude Code, Codex or OpenCode with the model and effort you want, and tap **Launch**. Or resume an earlier session, with a summary of where it left off.
- **A chat made for your phone.** Follow the agent as it works, answer its questions, approve its plans and attach screenshots. Queue your next message while it is still busy, or open one of its subagents to watch it and write to it.
- **One session, three ways in.** Chat in the dashboard, type in the session's real terminal, or carry on in the Claude app. All three drive the same live session.
- **Know what needs you.** Sessions that wait for you stand on top, under **Needs you**, and every project with something running has its own tab. Get a notification when a session finishes, fails or asks you something, and keep an eye on your Claude and Codex usage limits.
- **Put a job on a schedule.** Describe it once in a chat, such as a summary every morning, and it starts by itself at its times. Each run is a normal session: watch it, answer it or carry on in it. [How it works](#schedules)
- **Get your agent past the login.** When a website wants a password, a one-time code or a CAPTCHA, open the agent's browser from your phone and do that step yourself. The agent carries on from the same page.
- **See what runs on your computer.** Open JupyterLab, or the site your agent is building, on your phone through the relay, without opening a port. [Sites](#sites) shows how.
- **Runs where your code lives.** Linux, macOS, Windows (WSL), Android (Termux) or Docker. Use it directly without a dashboard account, or [link a computer to the relay](#open-it-from-anywhere) to reach it without opening a port.

## A closer look

<!-- One row: GitHub shades every second table row, which would show behind the transparent phones. -->
<table>
  <tr>
    <td width="33%" valign="top" align="center">
      <b>Launch from your phone</b><br><br>
      <img src="docs/screenshots/phone-launch.png" alt="The New session sheet on a phone, with a project folder chosen and the model menu open, listing Claude, Codex and OpenCode models"><br>
      Choose a folder and an agent: Claude Code, Codex, OpenCode or a plain shell.
    </td>
    <td width="33%" valign="top" align="center">
      <b>Answer from anywhere</b><br><br>
      <img src="docs/screenshots/phone-chat.png" alt="Phone chat where the agent asks where offline drafts should be stored, with SQLite selected"><br>
      Questions and plan approvals arrive as cards. Tap an answer and the agent carries on.
    </td>
    <td width="33%" valign="top" align="center">
      <b>Drop into the terminal</b><br><br>
      <img src="docs/screenshots/phone-terminal.png" alt="Claude Code running in the phone terminal, with Esc, Tab, Ctrl and arrow keys under it"><br>
      The session's live terminal, with the Esc, Tab, Ctrl and arrow keys a phone keyboard lacks.
    </td>
  </tr>
</table>

**Pick up where you left off.** Tap the magnifier to find a past conversation by title, folder, branch, summary or something you typed. Past sessions are listed under **Earlier**, for all projects or for one, and can include an AI summary of the work so far, written by GPT-6 Luna or Claude Haiku on the subscription you already use. Tap one, choose the model and effort, then tap **Resume**.

<p align="center"><img src="docs/screenshots/resumable.png" alt="The Earlier list on a desktop, each session with a summary below its title. Three are unfolded, one each from Claude Code, Codex and OpenCode, with the model and a Resume button" width="880"></p>

**Get your agent past the login.** Agents stall when a website asks for a password, a one-time code or a CAPTCHA. The Browser button streams the tab your agent is driving, to a desk or a phone. Do that step yourself, without putting a password in the chat, then tell the agent to carry on from the same page. You can also watch it test your app, and switch tabs, click, drag, type and scroll. It takes a [one-time setup](#more-details), or none in Docker.

<p align="center"><img src="docs/screenshots/browser-view.png" alt="Browser view streaming a payment provider's sign-in page, with a one-time code half typed in" width="880"></p>

**Every project within reach.** Browse folders on the host, star favourites and jump back to recent projects.

<p align="center"><img src="docs/screenshots/folder-picker.png" alt="Folder picker listing projects, with Browse, Recents and Favorites tabs" width="880"></p>

<p align="center"><sub>Real dashboard UI; projects, sessions and numbers are sample data.</sub></p>

## Get started

Use RC Dashboard on the computer where your projects live, with no account. To open it from your other devices too, sign in with Google or GitHub.

### On your own device

1. [Download RC Dashboard](https://github.com/ptrkhh/rc-dashboard/releases/latest) for Windows, macOS, Linux or Android and open it. On Windows, install WSL 2 first (`wsl --install`); on Android, install [Termux from F-Droid](https://f-droid.org/en/packages/com.termux/).
2. Tick the agents you want (Claude Code, Codex or OpenCode) and paste the command the app shows into a terminal: WSL on Windows, Termux on Android. It installs them, adds tmux, git and Node.js if they are missing, and ends with how to sign in. On Linux and macOS, the app skips this when you already have what it needs.
3. Tap **+**, pick a project and tap **Launch**, or resume a session under **Earlier**.

The Windows and macOS apps are not code-signed, so the first launch shows a warning:

- **Windows** says *Windows protected your PC*: choose **More info**, then **Run anyway**.
- **macOS** says the app *is damaged* or *cannot be verified*: move it to Applications, run `xattr -dr com.apple.quarantine "/Applications/RC Dashboard.app"` in Terminal once, and open it again.

### Open it from anywhere

1. **On that computer**, open **Servers** in the app's **⋯** menu and sign in with Google or GitHub. Choose **Add this computer**, then **Link**.
2. **On your other device**, sign in with the same account at **[rcdashboard.dpdns.org](https://rcdashboard.dpdns.org/)** or in the app, and choose **Open** next to the computer.

The computer must be on, with RC Dashboard running. There is no port to open. On a phone, add the page to your home screen to use it like an app, and turn on **Notifications** in the **⋯** menu to hear when a session needs you.

This goes through a hosted relay. Cloudflare and the relay operator can see traffic sent through it. See the [relay privacy policy](https://rcdashboard.dpdns.org/privacy) for what is stored or [run your own relay](docs/relay.md).

No desktop on that computer? See [On a server or in Docker](#on-a-server).

## How it compares

| | **RC Dashboard** | [Herdr TUI](https://herdr.dev/tui/) | [Herdr World](https://herdr.world/) | [Orca](https://orca.dev) | [Rex](https://superlogical.com/rex) | [T3 Code](https://t3.codes) |
|---|---|---|---|---|---|---|
| **Client devices** (where you use it) | Web (PWA), Windows, Mac, Linux, Android | Windows, Mac, Linux, inside a terminal | Web (PWA) on desktop and mobile | Web, Windows, Mac, Linux, iPhone, Android | Mac, iPhone, iPad, Windows (alpha) | Web, Windows, Mac, Linux, iPhone, Android |
| **Server devices** (where agents run) | Linux, Mac, Windows (WSL), Android (Termux), Docker | Linux, Mac, Windows | Linux, Mac, Windows via Herdr TUI or herdr-core | Linux, Mac, Windows | Linux, Mac, Windows, FreeBSD | Linux, Mac, Windows |
| **Touch friendly** | Yes | No | Yes | Partial (iPhone & Android) | Partial (iPhone & iPad) | Partial (iPhone & Android) |
| **Chat interface** | Yes | No | Yes, for [supported agents](https://herdr.world/tutorial/#chat) | Yes | No | Yes |
| **Terminal interface** | Yes | Yes | Yes | Yes | Yes | Yes |
| **Watch and use the agent's web browser** | Yes | No | No | Yes | No | Yes |
| **Continue in the Claude app** | Yes | No | No | No | No | No |
| **AI summaries of past chats** | Yes, [searchable](#a-closer-look) | No | No | No | No | No |
| **Remote access through a built-in relay** | Yes, [web and apps](#open-it-from-anywhere) | No, [SSH](https://herdr.dev/tui/docs/how-to-work/) | No, [Tailscale or SSH](https://github.com/IvoryHeart/herdr-world/blob/v0.4.0/docs/DEPLOYMENT.md#private-remote-access) | Yes, [Orca Relay for mobile](https://orca.dev/docs/mobile#pairing) | Yes, [device pairing with direct connections when possible](https://www.superlogical.com/rex/docs/security/privacy#pairing) | Yes, [T3 Connect](https://github.com/pingdotgg/t3code/blob/main/docs/user/t3-connect-troubleshooting.md) |
| **Account needed** | Only for relay access | No | No, local password or token | For Orca Cloud features, including its relay | No | Only for T3 Connect |
| **Coding agents** | Claude Code, Codex, OpenCode | Any terminal agent | Any terminal agent | Any terminal agent | Any terminal agent | Built-in and ACP agents |
| **Headless host disk footprint** | 28 MiB | 29 MiB | 159 MiB | 180 MiB | 50 MiB | 515 MiB |
| **Headless host idle memory** | 7.5 MiB | 16 MiB | 89 MiB | 496 MiB | 46 MiB | 331 MiB |
| **Client download (macOS DMG)** | 13 MiB | — | — | 266 MiB | 77 MiB | 249 MiB |
| **Client disk footprint** | 33 MiB (macOS) | 29 MiB (shared binary) | Web only | 686 MiB (macOS) | 204 MiB (macOS) | 637 MiB (macOS) |
| **Client idle memory (macOS)** | ~61 MB | ~5.8 MB | Web only | ~620 MB | ~60 MB | ~420 MB |

AI summaries checked on 1 January 2027. Footprints measured on 16 December 2026. On-disk package sizes include bundled runtimes. For desktop clients, disk footprint is the unpacked `.app` from the published DMG for Apple Silicon, including Rex's universal build. RC Dashboard uses the WebKit runtime included with macOS. [Tauri WebView documentation](https://v2.tauri.app/reference/webview-versions/#macos--ios)

Host idle memory was measured on Debian 12 (Linux x86-64), using proportional set size (PSS) summed across the headless service and its helpers. Host figures cover a fresh profile without connected clients, coding agents or a linked relay. The Herdr World host includes both the World service and herdr-core on one machine. The Herdr TUI disk figure is its Linux binary, shared by host and client.

Client idle memory was measured on a GitHub-hosted macOS 15.8.3 Apple Silicon runner, using the macOS `footprint` tool's physical footprint summed across the app and its helpers, including system WebKit processes and bundled local services. It uses published macOS apps and the Herdr TUI client process, excluding its server and terminal emulator. The apps used fresh profiles with no coding agents running; Rex was on its initial onboarding screen, and the runner did not have tmux installed. Memory figures are the median of three samples around one minute after launch and are rounded. Figures exclude Docker images, coding-agent CLIs and existing user data.

Releases measured were [RC Dashboard v0.13.0](https://github.com/ptrkhh/rc-dashboard/releases/tag/v0.13.0), [Herdr TUI v0.9.5](https://github.com/herdrdev/herdr/releases/tag/v0.9.5), [Herdr World v0.4.0](https://github.com/IvoryHeart/herdr-world/releases/tag/v0.4.0) with [herdr-core v0.1.23](https://releases.herdr.dev/core/0.1.23/manifest.json), [Orca v1.4.311](https://github.com/stablyai/orca/releases/tag/v1.4.311), [Rex v1.0.1 for Linux](https://www.superlogical.com/rex/docs/linux/installation) and [v1.0.0 for macOS](https://dl.superlogical.com/public/rex-app/stable/Rex-1.0.0-2275.dmg), and [T3 Code v0.1.16](https://github.com/pingdotgg/t3code/releases/tag/v0.1.16).

## Access and security

RC Dashboard drives live coding sessions, so treat access to it like access to your terminal.

- The agent listens on **127.0.0.1** with authentication **off** by default.
- For direct network access, set **CDASH_BIND** and a guard in **CDASH_AUTH** (password, bearer token, Cloudflare Access or a trusted proxy), or put the agent behind a protected tunnel.
- Sessions launch with broad permissions: Claude Code runs with `--dangerously-skip-permissions`. In that mode it still asks about deletes (`rm`) it finds risky, and about commands it cannot check for one. **Auto-allow risky deletes** in the main **⋯** menu, off by default, approves those too: a mistaken `rm` then runs without a question. Each approval is in the agent's log.
- The [hosted relay](#open-it-from-anywhere) grants access to linked computers through your Google or GitHub sign-in.

<details>
<summary><b>All access settings</b></summary>

| Setting | Default | Purpose |
|---|---|---|
| **PORT** | 23274 | Listening port. Set to 0 to choose an available port. |
| **CDASH_BIND** | 127.0.0.1 | Listen address. Network access requires an explicit bind address. |
| **CDASH_HOOK_PORT** | 23275 | Loopback port where Claude Code sessions send questions, plan approvals and permission prompts to chat. If another agent holds it, new sessions answer in Terminal. |
| **CLAUDE_DIR** | ~/.claude | Claude configuration and project directory. |
| **DISK_EXTRA** | — | Optional second disk mount to report, such as /mnt/d. |
| **ANTHROPIC_BASE_URL** | https://api.anthropic.com | HTTPS base URL for Claude usage lookup. |
| **CDASH_AUTH** | none | Comma-separated guard chain: none, bearer, password, trusted-proxy, cf-access. Every configured guard must pass. |
| **CDASH_TOKEN** | — | Token for the bearer guard. |
| **CDASH_PASSWORD_HASH** | — | Password hash for the password guard; create it with `cdash-agent set-password`. |
| **CDASH_PUBLIC_URL** | — | Required HTTPS public URL when password auth uses a non-loopback bind. |
| **CDASH_ALLOW_INSECURE_COOKIE** | — | Set to 1 to allow password cookies over plain HTTP. |
| **CDASH_PROXY_ALLOW** | — | Allowed source addresses for trusted-proxy. |
| **CDASH_PROXY_HEADER** | X-Forwarded-Email | Identity header for trusted-proxy. The origin must only be reachable through that proxy. |
| **CDASH_CF_TEAM_DOMAIN** | — | Cloudflare Access team URL, required for cf-access. |
| **CDASH_CF_AUD** | — | Cloudflare Access application audience, required for cf-access. |
| **CDASH_LOGIN_PENDING_MAX** | 1024 | Maximum pending password logins. |

**Cloudflare Access.** Set **CDASH_AUTH=cf-access**, **CDASH_CF_TEAM_DOMAIN** and **CDASH_CF_AUD** to validate Cloudflare Access tokens. Keep the origin reachable only through Cloudflare, such as with a tunnel or a firewall rule. If the origin may be reached directly, combine Cloudflare Access with password auth.

A tunnel that forwards only to loopback can use **CDASH_AUTH=none**, because there is no inbound origin to bypass. Keep an auth guard if other local users or services share the host.

</details>

## More details

<details id="on-a-server">
<summary><b>On a server or in Docker</b>: a VPS, a home server or a container</summary>

Sessions on an always-on host keep running while your laptop sleeps. The agent connects out to the relay, so there is no port to open.

**Docker.** The image bundles the agent, Claude Code, Codex, OpenCode, tmux and Chromium for the Browser view. It is `linux/amd64` only; for arm64, see **Docker details** below.

1. Start it. Your projects go in the `projects` folder:

   ```sh
   mkdir -p projects
   docker run -d --name rc-dashboard --hostname "$(hostname)" --init --restart unless-stopped \
     -v rc-dashboard-home:/home/node -v "$PWD/projects:/home/node/projects" \
     ghcr.io/ptrkhh/rc-dashboard:latest
   ```

2. Sign in at [rcdashboard.dpdns.org](https://rcdashboard.dpdns.org/), choose **Add a computer**, and run the command it shows inside the container:

   ```sh
   docker exec -it rc-dashboard cdash-agent link <code>
   ```

3. Choose **Open** next to the new computer. Tap **+**, choose **Terminal** in the Model menu, open the `projects` folder, pick a project and tap **Launch**. Tap the new session to open its terminal and sign in to your agents there, for example by running `claude`.

To update, run `docker pull ghcr.io/ptrkhh/rc-dashboard:latest` and `docker rm -f rc-dashboard`, then start it again as in step 1. This ends its running sessions; the volume keeps your logins, history and link. Packages installed inside the container are lost.

**Update without losing installed packages.** Replace only the agent in the existing container. Run this on the Docker host; it ends the running sessions too.

```sh
c=rc-dashboard   # with Compose: c=$(docker compose ps -q tools)
img=ghcr.io/ptrkhh/rc-dashboard:latest
docker pull "$img"
tmp=$(docker create "$img")
docker cp "$tmp:/usr/local/bin/cdash-agent" cdash-agent.new
docker rm "$tmp"
docker cp "$c:/usr/local/bin/cdash-agent" cdash-agent.old
docker cp cdash-agent.new "$c:/usr/local/bin/cdash-agent"
docker restart "$c"
```

Within a minute, `docker inspect -f '{{.State.Health.Status}}' "$c"` should say `healthy`. If it does not, copy `cdash-agent.old` back the same way and restart.

This updates the agent alone; the coding CLIs, Chromium and system packages stay as they were. If the new release changed the `Dockerfile` ([compare the two tags](https://github.com/ptrkhh/rc-dashboard/compare)), recreate the container instead. With Compose, `docker compose up -d` recreates the container once a newer image has been pulled; add `--no-recreate` to keep it.

**Standalone agent.** For a Linux host you manage yourself, without a container.

1. Install **tmux** and at least one agent CLI, and sign in to it. Codex (0.162.1 or later) and OpenCode (2.1.4 or later) also need **Node.js 22** or later; with Claude Code, Node.js adds conversation summaries.
2. Download `cdash-agent-linux-x86_64` or `cdash-agent-linux-aarch64` from the [latest release](https://github.com/ptrkhh/rc-dashboard/releases/latest) and run it:

   ```sh
   chmod +x cdash-agent-linux-x86_64
   ./cdash-agent-linux-x86_64
   ```

3. Sign in at [rcdashboard.dpdns.org](https://rcdashboard.dpdns.org/), choose **Add a computer**, and run the command it shows with that file, in a second terminal: `./cdash-agent-linux-x86_64 link <code>`. On the host itself, the dashboard is at **http://127.0.0.1:23274**.

**Your own address instead of the relay.** The Compose file in this repository runs the same image behind a Cloudflare Tunnel guarded by Cloudflare Access. For other setups, see [direct network access](#access-and-security).

1. Copy `.env.example` to `.env`.
2. In Cloudflare Zero Trust, create a tunnel with a public hostname that points at `http://tools:23274`, and an Access application for that hostname whose policy allows you. Put the tunnel token, team domain and audience tag in `.env`. **`CF_TEAM_DOMAIN` must be the full HTTPS issuer URL**, such as `https://example.cloudflareaccess.com`, with no trailing slash.
3. Create the folder named by `PROJECTS_DIR`, put your projects in it, and start the stack:

   ```sh
   docker compose pull
   docker compose up -d
   ```

Keep port 23274 unpublished so direct access goes through Cloudflare Access.

</details>

<details>
<summary><b>Linked computers</b>: removing one and signing out</summary>

The apps reopen the last viewed computer when they start. The desktop apps show notifications from the server you are viewing, the Android app from every computer you have opened in it.

Use **Remove** on [My computers](https://rcdashboard.dpdns.org/) or **Unlink** on the computer itself to remove it from your account. **Sign out everywhere** on **My computers** ends all relay sign-ins. In Docker, keep the home volume to preserve the link across container replacements.

</details>

<details>
<summary><b>Platform notes</b>: Windows, Android and running from source</summary>

| Open RC Dashboard with | Sessions run on | First-run setup |
|---|---|---|
| Linux or macOS desktop app | Natively | The app starts its included agent in-process. If tmux or every coding tool is missing, it gives you a command to paste once. |
| Windows desktop app | WSL 2 | The app gives you a setup command to paste once. |
| Android app | F-Droid Termux | The app gives you a setup command to paste once. |

**Windows.** The app connects to the agent in WSL 2 over localhost. Start the Linux distro and paste the setup command shown by the app there. It installs the agent, and the coding tools you tick above the command. Choose the x64 or ARM64 build that matches the Windows machine; WSL uses the host architecture.

**What the setup command installs.** On Linux, macOS and WSL, tmux and git come from the system's package manager, which may ask for your password; on a Mac that is Homebrew, installed if missing. Node.js, Codex and OpenCode go to `~/.local` and need no password, like Claude Code with Anthropic's own installer. What you already have is left alone. A tool the agent would not find, such as one installed through nvm, gets a link in `~/.local/bin`. To add a tool later, choose **Install coding tools** (**Update the agent** on Windows and Android) in the **⋯** menu.

**Android.** The app connects to an agent in F-Droid Termux; the Play Store Termux build cannot run the agent from its private app directory. Paste the setup command shown by RC Dashboard into Termux. It installs or updates the agent and adds a shell guard, so opening Termux starts it. It also points the agent at Termux's CA certificate bundle without overriding a custom `SSL_CERT_FILE`; paste the command again to apply this to an existing installation. To install coding tools as well, tick Claude Code, Codex or OpenCode above the command before you copy it. That also installs tmux, git and Node.js if they are missing, leaves tools you already have alone, and ends by listing how to sign in to each one. Codex and OpenCode are Termux packages. Claude Code comes from the community installer [claude-code-termux](https://github.com/gtbuchanan/claude-code-termux), which downloads it from Anthropic. If Termux cannot locate a package, its mirror is out of date: run `termux-change-repo` and pick another one. Keep the app visible beside Termux (split-screen) while you paste: the command downloads the agent from the app, and Android stops the app soon after it leaves the screen. If the paste says it could not reach the app, reopen the setup dialog, copy the new command, and paste it with the app still on screen. [Set up an Android phone](docs/android.md) has each step.
**Android upgrades.** The app can upgrade in place from v0.12.1 or later, and from v0.9.0 or earlier. To upgrade from v0.9.1 through v0.12.0, uninstall the old app first. This removes its app data.

**Android security.** Android apps share loopback access, and the local agent can control coding sessions. Use it on a phone where you trust the installed apps.

**From source.** Start the desktop wrapper with `cargo run -p cdash-tauri`, or the agent alone with `cargo run -p cdash-agent`. The host needs tmux and a coding tool (Claude Code, Codex or OpenCode); Node.js 22 or later is needed for Codex, OpenCode and conversation summaries. Building needs cmake, and nasm on x86_64, for the browser view's AV1 encoder; `cargo run -p cdash-agent --no-default-features --features h264` leaves it out.

</details>

<details>
<summary><b>Docker details</b>: logins, volumes, CLI versions and arm64</summary>

The container starts with fresh CLI configuration: host logins, plugins, trust lists and permission settings are not imported. Configure each CLI inside the container, and set Git's `user.name` and `user.email` before committing. Dashboard-launched sessions set their permissions on launch and resume, so no saved permission configuration is needed. The `home` volume keeps container logins, settings and session history across image updates and `docker compose down`; `docker compose down -v` deletes it.

Projects appear at `/home/node/projects` in the container. On Linux, the directory and project files must be writable by the container's `node` user (UID/GID 1000); creating a directory as another host user does not grant that access.

The agent runs as `node` with passwordless `sudo`, so project dependencies can be installed from the remote terminal. Elevated commands can modify mounted host files. Packages installed interactively survive a container restart but disappear when the container is removed or recreated; add lasting dependencies to the Dockerfile and build from source. The image also disables Git's ownership check for repositories, so mount repositories you trust. This does not grant filesystem write permission.

Sessions run in tmux inside the container, so `docker restart`, `docker compose down` and container replacement end them. Project files stay on the host. cloudflared waits for the agent's local healthcheck before starting.

**One tunnel per stack.** Cloudflare supports multiple connectors as replicas, but they must serve the same dashboard deployment; connectors pointing at independent stacks can send users to different code and session state. The default Compose project name is `cdash`; `-p` and `COMPOSE_PROJECT_NAME` can override it.

**Changing the project name.** Stop the old stack explicitly first, for example `docker compose -p old-project down`, without `-v` if you want to keep its home volume. A new project name normally selects a new, empty home volume. To reuse the old one, save an override such as `compose.home.yml`:

```yaml
volumes:
  home:
    external: true
    name: old-project_home
```

Replace `old-project_home` with the existing volume's name, then start the new project with `docker compose -p new-project -f docker-compose.yml -f compose.home.yml up -d`. Include the override in later Compose commands. Never run independent dashboard stacks against the same home volume.

**Building from source** (arm64 hosts, an edited Dockerfile, or other CLI versions through the `CLAUDE_CODE_VERSION`, `CODEX_VERSION` and `OPENCODE_VERSION` build args under `build.args`). Save an override such as `compose.build.yml`:

```yaml
services:
  tools:
    build: .
    image: rc-dashboard:local
```

Then run `docker compose -f docker-compose.yml -f compose.build.yml up -d --build`, and include the override in later Compose commands. To check a locally built image without CLI credentials or published ports, run `docker build -t rc-dashboard:local .` and then `bash scripts/test-docker.sh rc-dashboard:local`.

</details>

<details>
<summary><b>Chat</b>: what it does and where it stops</summary>

**Chat** is a running session's conversation inside the dashboard: tap the session to open it. It works without Claude Remote Control. It is available for Claude Code, Codex and OpenCode sessions the dashboard started. You can use Chat alongside **Terminal** and, for Claude Code, **Open in Claude**. Prompts typed through any of these appear in the same session.

- Claude Code replies arrive one finished block at a time, not word by word. Codex streams text while it is written.
- Each tool call is one line; tap it for the command, input, output and any error.
- A message sent while the session works is held by the dashboard and listed above the composer with **Send now**, **Edit** and **Remove**. When a turn ends on its own, the next held message goes out, one per turn.
- **Stop** interrupts the running turn. After a stop, from any door, held messages stay held until you choose what to do with each. A Claude Code prompt stopped before any reply is marked not sent and its text can be edited.
- Questions and plan approvals appear as cards above the composer and can be answered from chat; the first answer from any door wins and the card closes everywhere. Claude Code's permission prompts are cards too, with **Allow** and **Deny**; one from a subagent shows only in chat until it is answered. A card waits until you answer it. If you have a `PermissionRequest` hook of your own, Claude Code acts on its decision only once the card is answered too. Other dialogs still point to Terminal, as do Claude Code sessions started before upgrading until they are restarted.
- Type `/` for the session's commands. The chip at the top shows the model, effort and plan mode (for OpenCode, the variant and agent); tap it for the session settings, where a change waits for **Apply** and the context, token and plan-limit usage is shown. Claude Code's pickers work while the session is idle, and a model or effort change there also becomes the default for new Claude sessions; Codex applies changes from the next turn.
- Attach images and files with the paperclip, by pasting into the message box or by dropping them on the chat (20 MB per file, 10 per message). Images in the conversation show as thumbnails; tap one to see it full screen. Claude Code gets images as pasted attachments, Codex gets images and OpenCode images and PDFs as their own attachments, and every other file goes to the tool as a path it reads itself.
- Uploads stay on the host in `~/.cache/cdash/uploads/<session>` (or under `$XDG_CACHE_HOME`), readable only by you, and are deleted when the session ends and after 7 days. Images seen in history are kept in `~/.cache/cdash/media` and removed after 7 days unused. Codex and OpenCode sessions started before upgrading need a restart to show images.
- **Search** in the chat's top bar, or Ctrl+F (Cmd+F on a Mac), finds text in your messages and the replies, also in those that are not loaded yet. Enter goes to older matches, Shift+Enter to newer ones, Esc closes the bar. An agent from before this version searches only the loaded messages, and the bar says so.
- Chat reconnects on its own and catches up without gaps or repeats. Held messages live in the agent's memory; if the agent restarts, the device that wrote them shows them as not sent.
- Codex and OpenCode sessions started before upgrading need a restart before they have a chat.

</details>

<details id="schedules">
<summary><b>Schedules</b>: jobs that start by themselves</summary>

**Schedules**, in the main **⋯** menu, starts sessions by itself: once, or every week on the days and times you choose.

- **Setting one up.** Choose **New schedule**, pick a folder, model and effort, and tap **Set up**. A chat opens that asks what the job is, what it may do without you and when it runs. It offers to try the job once, and saves the schedule after your yes. Every run uses the folder, model and effort of that chat. To change a schedule later, open it and choose **Change in chat**. Small models follow the rules of a job less reliably, so for a job that can do damage, choose a larger one and let it work on a copy.
- **Runs.** A run is a normal session, marked with a clock. If it ends with a question, it waits under **Needs you**. A finished run is ended once a later one finishes, a failed one once a later one finishes, fails or asks. You can resume both under **Earlier**. One that waits for your answer or that you wrote in stays open. While a run is still working, the next one is skipped.
- **The computer has to be on,** and the agent running. The Linux and macOS desktop apps run it themselves, so there the app has to stay open. A run that is up to 30 minutes late still starts; you can choose another limit in the setup, or that a late run never starts. A run that comes too late is skipped, and the list of schedules says so.
- **A run has full access to the computer,** like every session the dashboard starts, and nobody is there to stop it. What you told it not to do is an instruction, not a sandbox. Text from strangers, such as mail or replies, can try to steer a run, so let it ask you before it posts or sends anything. Claude Code still asks about deletes (`rm`) it finds risky, and about commands it cannot read well enough to rule one out. In a run these go ahead unasked, whatever the **Auto-allow risky deletes** switch says, so a mistaken delete does too. Anything else it asks about, such as a command under your own "always ask" rules, is refused, and the run goes on without it.

</details>

<details>
<summary><b>Browser view setup</b></summary>

**Browser** streams a session's tab in Chromium or a Chromium-based browser such as Chrome or Edge, and forwards clicks, taps, drags, typing and scrolling. Click the streamed field to type on desktop. On touchscreens, tap the field and then **Kbd**; a finger scrolls the page until you turn on **Drag**, then it drags (sliders, maps, drag and drop). On a slow connection you get fewer frames, never old ones. Where the browser you watch from can decode AV1 or H.264 (over HTTPS or on the same computer), the view streams as video and uses a sixteenth of the data or less. Firefox for Android and browsers built on it, such as Iceraven, get JPEG: Mozilla has turned on the video decoding the view needs (WebCodecs) only in Nightly so far. To try it, set `dom.media.webcodecs.enabled` to `true` in `about:config`. Firefox also hides WebCodecs while `privacy.resistFingerprinting` is on. Switch between existing tabs or a sign-in popup using the tab strip.

1. Add `cdash-browsers.json` to `~/.claude` (or `CLAUDE_DIR`), mapping absolute session folders to debugging ports. The longest matching folder wins. Folders that share a browser profile share its port and tab list.

   ```json
   { "/home/me/projects/example": 9301 }
   ```

2. Keep your existing Chromium channel or executable and its dedicated automation profile. Add `--remote-debugging-port=9301` to its launcher. For Playwright MCP, use `--config=<file>` and append that flag to `browser.launchOptions.args`. The Browser button appears when the port answers.

Keep the debugging port on `127.0.0.1`. Local processes can control logged-in tabs through it, so use a dedicated profile and keep the browser sandbox enabled. For a Windows browser viewed by a WSL agent, mirrored networking lets WSL reach the Windows loopback port. Chrome 136 and later ignores debugging switches on its default profile.

**In Docker** none of this is needed. The container starts Chromium on a virtual display at `127.0.0.1:9222`, maps every folder to it, and registers Playwright MCP (named `playwright`) attached to it in Claude Code, Codex and OpenCode, so every session drives and streams the same browser. A `playwright` server you already configured in a CLI is left alone, and an existing `cdash-browsers.json` is kept. Its profile lives in the `home` volume, so sites you sign in to through the Browser view stay signed in. Docker's default seccomp profile leaves Chromium no sandbox, so it runs with `--no-sandbox` and the container is the boundary.

The stream shows page content. Browser dialogs, saved-password menus and operating-system prompts stay on the browser host. The dashboard logs connection status and error categories without page addresses or typed input. Over the hosted relay, Cloudflare and the relay operator can see what you type here, passwords included, like [all other traffic through it](#open-it-from-anywhere).

</details>

<details id="sites">
<summary><b>Sites</b>: JupyterLab, development servers and other websites on your computer</summary>

**Sites** opens a website that runs on your computer, such as JupyterLab or the site your agent is building, on any of your devices, without opening a port. The button is in a session's chat; on a phone or in a narrow window it is under **⋯**. It is there when you use the dashboard on the computer itself or through the relay, not over your own domain or a network address. If you run your own relay, [update it first](docs/relay.md#agents).

**JupyterLab**, once it is installed on the computer:

1. Ask the agent to run `jupyter lab --no-browser` in the background. Or start a **Terminal** session in the project's folder (**+**, then **Terminal** in the Model menu) and run it there.
2. In an agent's chat for that folder, tap **Sites** and pick **jupyter-lab**. On a Mac or Android it may have another name, so go by the port, usually 8888.
3. The first time, JupyterLab asks for its token: the part after `token=` in the address it printed. `jupyter server list` shows it again.
4. On a phone, tap the folder icon at the top left to close the file panel and get more room.

**What is listed:** websites started from the chat's folder or a folder in it. Sites you have open stay in the list, also in another chat. On Android, the list has websites from the whole phone, not only from that folder. **Other port…** opens another one by its port number. The dashboard's own ports and a browser's debugging port are never listed or opened.

**While a site is open:**

- **←** and your device's Back go back a page in the site, then hide it.
- **⟳** starts it again from its first page.
- **↗** opens it in its own tab.
- **×** hides it. It stays loaded, with what you typed, until you reload or leave the dashboard. **Close** next to it in the Sites menu ends that; the program itself keeps running.

If the dashboard says you're signed out, for example after the agent restarted, tap **Sign in again** instead of reloading. It opens a new tab: sign in there, then come back to this one. The site and your unsaved work stay. JupyterLab reconnects by itself; if it still shows "Server Connection Error", close that box.

**Who can open it:** it takes the same sign-in as the dashboard, and there are no public links. A site cannot read or control the dashboard, but a hostile one could still keep your browser out until you clear its cookies. Through the relay, Cloudflare and the relay operator can see its traffic, like the dashboard's.

**Limits:**

- A page with `http://localhost:…` addresses written into it, or with its back end on a second port, breaks on other devices. Your development server's proxy setting usually cures this.
- Only `http` sites open, not `https` ones.
- With Docker, `localhost` is the container, so the site must run inside it.
- A sign-in (with Google, for example) that returns to a `localhost` address does not come back to the site on another device.
- Once you have hidden a site and opened it again, or it has reloaded itself while hidden, Back and **←** may need extra presses, and **×** may take it back to an earlier page, losing what you typed since. JupyterLab keeps your text.
- On the computer itself, a Vite site may not reload by itself after a lost connection (**⟳** does it), and Safari opens sites in a new tab.
- In the apps, a site's links that open a new tab do nothing. **↗** opens the site in your browser, where they work.
- In the Linux and macOS apps, a site on the computer itself forgets what it stored in the browser when the app is closed, except cookies. If the app cannot keep a site's cookies, the site opens in your browser instead.

</details>

<details>
<summary><b>Notifications</b></summary>

Each device has its own switch, **Notifications**, in the main **⋯** menu; a device that leaves it off sees no change.

- A browser needs HTTPS or 127.0.0.1. On any other page the switch is disabled and says `needs HTTPS or 127.0.0.1`.
- The Windows app registers its app ID (`HKCU\Software\Classes\AppUserModelId\dev.cdash.app`, no admin rights) while notifications are on, and removes it when they are off.
- The Android app gets its notifications through Google's push service. A computer starts sending them the first time you open it in the app with notifications on, and keeps doing so while you view another one. Each notification names its computer, and a tap opens the session there.
- While the phone sleeps, a finished turn can arrive late; questions and errors are sent as urgent. If more than four sessions notify while the phone is off or asleep, some of those notifications may not arrive.
- Removing a computer or signing out in the Android app ends its notifications. If you remove or unlink the computer elsewhere, or use **Sign out everywhere**, they go on until the app next starts, so a lost phone can keep showing computer and project names on its lock screen.
- On a phone without Google Play services, or when registering fails, the Android app runs a background service instead, for the server you are viewing. It shows a quiet permanent notification (`Watching for replies`) and asks to be exempt from battery optimisation. If you decline, the service still runs, but Android may cut the connection while the phone sleeps.
- A notification appears when a session finishes a turn, stops with an error, or needs your answer, and when a scheduled run is skipped (once a day while the same run holds up several) or cannot start. The title is the project folder, or the schedule's name for a run that never became a session.
- Push services see only encrypted payloads, and the payload they carry holds only a session name, a project folder name or a schedule's name, a kind and a time. No message text, tool names or file names.

Windows notification behaviour is not yet checked on a real device. On Android, a real phone has got its address from Google's push service. Not yet checked there: a notification arriving that way, a sleeping phone, taps, removing a computer, and a phone without Google Play services.

</details>

<details>
<summary><b>Sessions, Terminal and Open in Claude</b></summary>

**Sessions** run in tmux. Launching or resuming a session prepares its Remote Control link for **Open in Claude**. Closing the dashboard leaves sessions running. **End session**, in the **⋯** menu of a chat or a terminal, stops one. For a plain shell on the host, for example to sign in to an agent, tap **+**, choose **Terminal** in the Model menu and tap **Launch**.

**Terminal** opens the session's live CLI. Closing the view detaches without stopping the session. External sessions that are not in tmux do not have this control. The browser terminal sends input to the CLI, so anyone who can reach it can control that session. Terminal connections check the page origin, and session APIs use the configured authentication guards. The log records terminal open and close events, not typed input.

What Claude Code, Codex or OpenCode copies while Terminal is open goes to the clipboard of the device showing it. If the browser blocks that, the notice that appears has a **Copy** button. So that OpenCode's copies get through, opening Terminal turns on tmux's `allow-passthrough` for that session's window, and it stays on: programs in that window can then send escape sequences straight to any terminal attached to it. Terminal never answers a request to read the clipboard.

**Open in Claude** takes you to the session's conversation in the Claude app or website through Remote Control. It needs a Claude account [set up for Remote Control](https://code.claude.com/docs/en/remote-control#requirements). Your code, tools and environment stay on the host; keep it on and reachable while you work remotely. It is the arrow icon on the session's row and an entry in its chat's **⋯** menu. When a Claude Code session's Remote Control link has not arrived 30 seconds after launch, the icon goes away and the menu says **Claude link unavailable**; Chat and Terminal still work. A session started outside the dashboard opens in Claude when you tap it. If it has no link yet, run `/remote-control` in its original terminal first.

The cloud button in the main **⋯** menu turns Remote Control off for the host, on every device: new and resumed sessions are then not registered with claude.ai, and **Open in Claude** and its link notices are hidden. Sessions already running stay registered until they are restarted. A Codex session started before Terminal was available for Codex keeps its link, because it has no other control. While Claude Code is not installed or not signed in on the host, the button shows off and says why.

**Auto-allow risky deletes**, the trash button in the same menu, is also one setting for the host. While it is off, a delete that Claude Code finds risky becomes a card in chat; while it is on, it runs without asking. The setting applies at once, also to running sessions started since the upgrade. It does nothing in projects where your Claude Code settings hold an "always ask" rule (other than for MCP tools) or `blockReadsOutsideWorkingDirectories`: Claude Code does not say which of them stopped a command, so those sessions keep asking. Rules in managed settings are not looked at.

**Claude Code sessions.** Choose a model and effort level when launching or resuming. When the Claude account supports usage lookup, meters use the same undocumented OAuth endpoint as the CLI; that endpoint may change. Missing credentials hide usage meters without blocking session controls.

**Summaries.** Sessions under **Earlier** can show conversation summaries. The agent reuses a suitable existing summary or generates one with the available supported subscription login: GPT-6 Luna through Codex first, then Claude Haiku. Summaries can omit or misstate details; the original session remains the source of truth. The selected conversation text is sent to the provider for summary generation. Tool payloads and thinking are omitted.

</details>

<details>
<summary><b>Release builds, branding and screenshots</b></summary>

The main build script produces the agents, desktop clients and Android APK:

```sh
scripts/toolchain.sh --accept-licenses
scripts/build-all.sh
```

The toolchain is pinned in **scripts/toolchain-env.sh**. Use **scripts/build-all.sh --no-apk** when Android tools are not installed. The native desktop workflow builds Linux AppImages and a macOS DMG. Publishing a release (`gh release create v1.2.3 --generate-notes`) makes CI build the artifacts below, stamped with the tag's version by **scripts/stamp-version.sh**, and attach them to it, which takes about half an hour.

| Artifact | Target |
|---|---|
| cdash-agent-linux-x86_64 | Standalone agent, Linux x86_64 |
| cdash-agent-linux-aarch64 | Standalone agent, Linux ARM64 |
| cdash-tauri-linux-x64.AppImage | Linux desktop, x64 |
| cdash-tauri-linux-arm64.AppImage | Linux desktop, ARM64 |
| cdash-tauri-windows-x64.exe | Windows desktop, x64 |
| cdash-tauri-windows-arm64.exe | Windows desktop, ARM64 |
| cdash-tauri-macos-arm64.dmg | macOS, Apple Silicon |
| cdash-dashboard-android-arm64.apk | Android, ARM64 |

The macOS DMG and the Windows installers are unsigned; [On your own device](#on-your-own-device) gives the first-launch steps. CI signs the Android APK with the key in the `ANDROID_KEYSTORE_B64` repository secret, so each release installs over the last. Builds without the secret, such as from forks, sign with a throwaway key, and a release build fails instead.

**Branding.** RC Dashboard uses the pixel Clawd mascot and S2 broadcast signal. Launcher icons use the fixed ink-and-apricot palette; the header and favicon follow the selected light or dark theme. The editable web sources are **public/icon.svg** and **public/icon-light.svg**. The Tauri icon manifest is **crates/tauri-app/icons/source.json**. Regenerate native assets with the pinned Tauri CLI 2.12.1. Keep the PWA maskable artwork and Android foreground inside their safe regions.

**Screenshots.** `node scripts/screenshots.mjs` regenerates every image in **docs/screenshots** from the real dashboard fed sample data; nothing touches a running agent. It needs Playwright (`npm i --no-save playwright && npx playwright install chromium`). It also writes the landing page's pictures in **crates/relay/page/img**, and `node scripts/check-landing.mjs` checks the landing page, or a deployed one when given its address, in a real browser.

</details>

## License

Apache-2.0. See [LICENSE](LICENSE).
