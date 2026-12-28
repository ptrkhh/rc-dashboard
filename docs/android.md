Not yet followed from start to finish on a real device.

# Run the agents on an Android phone

This guide sets up Claude Code, Codex and OpenCode on an Android phone, with no computer. They run inside Termux, a free terminal app, and RC Dashboard shows their sessions.

## Use a spare phone first

Agents started by RC Dashboard act without asking for permission. A wrong step is carried out before you can stop it.

- The agent on the phone asks for no password. Android lets apps on the same phone reach each other, so any installed app could drive your agents, and through them whatever Shizuku or root allows.
- With [Shizuku](#let-the-agents-control-the-phone-shizuku), agents can remove apps, change settings, tap and take screenshots. That means they can act inside any app you are signed in to.
- Once Termux may read your files (`termux-setup-storage`, used in the Shizuku steps), agents can read and delete your photos and downloads.
- With [root](#if-your-phone-is-rooted), agents can do anything on the phone.

Use a spare phone, with no banking apps and without your main account signed in. Install only apps you trust on it.

You need a 64-bit ARM phone (almost every recent one) and enough free space for the tools. After installing Termux you can check the processor:

```sh
uname -m
```

You should see `aarch64`.

## Install Termux

Get Termux from [F-Droid](https://f-droid.org/en/packages/com.termux/). You can download the APK from that page with **Download APK**; the F-Droid app is not required.

Do not use the Google Play version. It cannot run the RC Dashboard agent from its private app directory. If you have it, uninstall it first; this deletes its files.

If Termux shows an error the first time you open it, before you see the `$` prompt, your phone may use 16 KB memory pages. A community project [saw Termux 0.118.3 fail this way](https://github.com/Ameer-Jamal/codex-android#what-you-need) on an Android 17 emulator with such pages. This guide does not work on such a phone for now. Use another one.

Open Termux and update it. You type each command and press Enter. If it asks a question, pressing Enter keeps the default answer.

```sh
pkg update && pkg upgrade
```

## Install RC Dashboard and the agents

Anthropic, OpenAI and the OpenCode team do not offer Android versions, so you get builds made by the community:

- **Codex** and **OpenCode** are packages that Termux volunteers build from the published source code.
- **Claude Code** comes from [claude-code-termux](https://github.com/gtbuchanan/claude-code-termux), which downloads Anthropic's own program, about 240 MB, and adjusts it so that Termux can start it. [What its script changes](#claude-code) is listed below.

1. Download the [Android app](https://github.com/ptrkhh/rc-dashboard/releases/latest/download/cdash-dashboard-android-arm64.apk) and install it. Android asks you to allow installing apps from your browser.
2. Open it and tap **Use this device**. A window titled **Can't reach the agent** shows a setup command.
3. Under **Install coding tools too?**, tick the agents you want. The command then installs them, and tmux, git and Node.js if they are missing. If one of these cannot start because your Termux packages are too old, the command upgrades all of them. If you see no checkboxes, your app is version 0.14.0 or older: update it.
4. Put RC Dashboard and Termux side by side (on most phones, open the recent apps, tap an app's icon and choose **Split screen**). The app must stay on screen: the command downloads the agent from the app, and Android stops the app soon after it leaves the screen.
5. Tap **Copy**, paste into Termux (press and hold, then **Paste**) and press Enter.
6. If Android asks whether Termux may ignore battery optimisation, allow it. This keeps the agent running.
7. Wait until Termux is back at the `$` prompt. Above it, **Ready to use** lists the agents that work. If one is under **Not working**, read the error above the list, then run the command shown next to its name. If that does not help, [install it by hand](#if-an-agent-did-not-install).
8. Back in the app, tap **Try again** if the window is still open. The dashboard appears.

If Termux says it could not reach the app, open RC Dashboard again, tick the agents again, copy the command and paste it with the app still on screen. If you closed the window with **X**, open the **⋯** menu and tap **Update the agent** to get it back. In that window the button reads **Done**, not **Try again**.

To add an agent later, open the same window, tick it, and copy and paste the command again. Agents already on the phone are left alone, so [update](#update-the-agents) an old one yourself: RC Dashboard needs Codex 0.162.1 or later and OpenCode 2.1.4 or later.

The command also makes Termux start the agent whenever you open it. Keep Termux running; after restarting the phone, open Termux once.

## Sign in to the agents

Do this in Termux, once for each agent you installed.

**Claude Code:** start it, sign in as it asks, and leave it with `/exit`:

```sh
claude
```

**Codex:** this shows a web address and a code to enter in your browser. For a personal ChatGPT account, first turn on device code login in ChatGPT's security settings.

```sh
codex login --device-auth
```

When you have entered the code in the browser, check the sign-in. It should say that you are logged in:

```sh
codex login status
```

**OpenCode:** start it, type `/connect` to add a model provider, then leave it with `/exit`:

```sh
opencode
```

Now tap **+** in RC Dashboard, pick a project and tap **Launch**. If the phone has no project yet, clone one in Termux first (`git clone <repository address>`) and pick its folder. Launching in a folder that does not exist fails: RC Dashboard does not create it.

If your projects use Python, install it with `pkg install python`.

## Update the agents

Codex and OpenCode, with everything else in Termux:

```sh
pkg upgrade
```

Claude Code:

```sh
claude-code-termux-update
```

That updates only Anthropic's program. To update the community launcher around it, run [its install line](#claude-code) again. Do not install a current Claude Code with `npm` or with Anthropic's installer: neither runs in Termux.

## Open the phone's sessions from your laptop

This goes through the relay. What the relay can see is described under [Open it from anywhere](../README.md#open-it-from-anywhere); you can also [run your own](relay.md).

1. In the app, open the **⋯** menu and tap **Servers**.
2. Sign in with Google or GitHub.
3. Under **This device**, tap **Add this computer**, then **Link**.
4. On your laptop, open [My computers](https://rcdashboard.dpdns.org/), sign in to the same account and select **Open** next to the phone.

The phone must be on and online, with Termux running.

## Let the agents control the phone (Shizuku)

Skip this if the agents only need to work on code. [Shizuku](https://shizuku.rikka.app/) is a free app that lets them run Android's own admin commands without root: install and remove apps, change settings, tap and take screenshots.

### Start Shizuku

1. Install the APK from [Shizuku's releases](https://github.com/RikkaApps/Shizuku/releases/latest).
2. Turn on Developer options: in Android's settings, under **About phone**, tap **Build number** seven times. In Developer options, turn on **USB debugging**.
3. On Android 11 or later, connect to Wi-Fi. In Shizuku, under **Start via Wireless debugging**, tap **Pairing**, and allow Shizuku's notifications. In Developer options, turn on **Wireless debugging**, tap **Pair device with pairing code**, and type the code into Shizuku's notification.
4. Go back to Shizuku and tap **Start**. It shows that Shizuku is running.

On Android 10 or earlier you need a computer with Google's [platform tools](https://developer.android.com/tools/releases/platform-tools). Connect the phone with USB debugging on, tap **View command** in Shizuku and run that command on the computer.

Shizuku stops when the phone restarts, or if you turn off Developer options or USB debugging. Start it again. On Android 13 and later, after a restart Shizuku can start again by itself if the phone is on a Wi-Fi network you trust. Android turns **Wireless debugging** off when the network changes, so turn it on again before starting Shizuku by hand. [Shizuku's setup guide](https://shizuku.rikka.app/guide/setup/) covers problems with particular phone brands.

### Give Termux the `rish` command

1. In Shizuku, tap **Use Shizuku in terminal apps**, then **Export files**.
2. In the file picker, make a new folder named `rish` inside **Download** and choose it. You get two files, `rish` and `rish_shizuku.dex`.
3. In Termux, let it read your files, and tap **Allow**:

```sh
termux-setup-storage
```

On Android 11, reading can fail with `Permission denied` even after you allowed it. Then, in Android's settings for Termux, remove the storage permission and grant it again.

4. Copy both files into Termux:

```sh
cp ~/storage/downloads/rish/rish ~/storage/downloads/rish/rish_shizuku.dex $PREFIX/bin/
```

5. Tell the script that it runs in Termux:

```sh
sed -i 's/"PKG"/"com.termux"/' $PREFIX/bin/rish
```

6. Make the script runnable, and the other file read-only, which Android 14 and later require:

```sh
chmod +x $PREFIX/bin/rish
chmod 400 $PREFIX/bin/rish_shizuku.dex
```

Steps 4 to 6 print nothing when they work.

7. Try it. If Shizuku asks whether to allow Termux, allow it.

```sh
rish -c 'id'
```

You should see a line with `uid=2000(shell)`, or `uid=0(root)` if Shizuku was started with root.

Tell an agent to use `rish` when a task needs the phone, for example: "Use rish to list the installed apps."

## If your phone is rooted

Shizuku can then start directly with root, without pairing. If you do that and allow Termux in Shizuku, `rish` is root: every agent has root, whatever your root manager says. To avoid this, start Shizuku through wireless debugging instead, which needs Android 11 or later. If your Shizuku already runs as root, first take away its root access in your root manager, then restart the phone and start it through wireless debugging. Without the first step it starts as root again by itself.

Separately, if your root manager asks whether Termux may have root, saying yes lets every agent on the phone do anything: read and delete system files and other apps' data, or leave the phone unable to start. Say no unless a task needs it.

This guide does not explain how to root a phone.

## If an agent did not install

These are the same installs as the setup command's, one step at a time. First the tools all three need:

```sh
pkg install git nodejs tmux
```

It ends back at the `$` prompt with no error. If Termux is `unable to locate` a package, run `termux-change-repo`, pick another mirror and try again. If a program could not be linked, run `pkg upgrade` first.

### Claude Code

The line below runs the install script of [claude-code-termux](https://github.com/gtbuchanan/claude-code-termux). The script:

- adds a second package source (`glibc-repo`) and installs `glibc-runner`, `patchelf-glibc` and `jq`
- downloads Claude Code from Anthropic, about 240 MB, and changes which system loader the file asks for
- edits `~/.claude/settings.json`, which turns off Claude's automatic updates
- links `~/.local/bin/claude`

```bash
curl -fsSL https://raw.githubusercontent.com/gtbuchanan/claude-code-termux/main/install.sh | bash
```

Look for the line `claude-code-termux: ready`. The script says `Done` even when this step failed. If you see `binary not fetched` instead, read the error above it. After a network problem, run `claude-code-termux-update`.

If the error says Claude Code can't run on this device, the installer suggests an old version from `npm`. Whether RC Dashboard works with it is unknown. To try it:

```sh
pkg uninstall claude-code-termux
npm install -g @anthropic-ai/claude-code@2.1.112
```

### Codex

This is the [`codex` package](https://github.com/termux/termux-packages/tree/master/packages/codex) that Termux volunteers build from OpenAI's source code.

```sh
pkg install codex
```

Check the version. RC Dashboard needs 0.162.1 or later:

```sh
codex --version
```

### OpenCode

This is the [`opencode` package](https://github.com/termux/termux-packages/tree/master/packages/opencode) that Termux volunteers build from OpenCode's source code.

```sh
pkg install opencode
```

Check the version. RC Dashboard needs version 2, at 2.1.4 or later, under the command name `opencode`:

```sh
opencode --version
```

The older, well-known [guysoft/opencode-termux](https://github.com/guysoft/opencode-termux) does not work with RC Dashboard. Its stable build is OpenCode 1, and its version 2 preview is older than 2.1.4 and installs as `opencode2`.

Then [sign in](#sign-in-to-the-agents).

## If Termux stops with `signal 9`

Android 12 and later can kill programs that Termux runs in the background. You see `[Process completed (signal 9) - press Enter]`, and sessions end. [Termux's issue about it](https://github.com/termux/termux-app/issues/2366) and the [detailed explanation](https://github.com/agnostic-apollo/Android-Docs/blob/master/en/docs/apps/processes/phantom-cached-and-empty-processes.md) it links have the background.

**Android 14 and later:** turn on Developer options (in Android's settings, under **About phone**, tap **Build number** seven times). In Developer options, turn on **Disable child process restrictions**. Keep Developer options on, or the limit returns.

**Android 12L and 13:** with [Shizuku and `rish`](#let-the-agents-control-the-phone-shizuku) set up, run:

```sh
rish -c 'settings put global settings_enable_monitor_phantom_procs false'
```

To check it, this should answer `false`:

```sh
rish -c 'settings get global settings_enable_monitor_phantom_procs'
```

**Android 12:** run:

```sh
rish -c '/system/bin/device_config put activity_manager max_phantom_processes 2147483647'
```

To check it, this should answer `2147483647`:

```sh
rish -c '/system/bin/device_config get activity_manager max_phantom_processes'
```

On phones with Google Play services this value can be reset at any time, especially after a restart, so run it again if the message returns. Android 12 also kills programs that use a lot of processor time, and this does not stop that.
