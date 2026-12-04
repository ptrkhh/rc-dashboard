# Browser view: a stream that keeps up, and drag — design

Date: 2026-12-04. Follows the first Browser view design
(`git show 6830933:docs/superpowers/specs/2026-10-21-browser-view-design.md`).
Its goals, non-goals and anti-goals still hold; this document only changes how
frames and pointer input travel.

## Intent and the why

Browser view streams a session's browser tab to the phone. In use it has four
faults:

1. It lags.
2. It uses far too much data.
3. A page that needs a drag (a slider captcha) cannot be operated.
4. After a click the picture sometimes stays on the old state until the
   overlay is closed and opened again.

All four were reproduced or measured on a scratch browser (see Spike
evidence). Faults 1, 2 and 4 share one cause: the agent relays every frame the
browser produces, in order, and tells the browser "next" only after the phone
has taken the frame.

## Goals

- The phone always ends on the newest picture. No reopen is ever needed.
- Data use drops by about five times with no new dependency (step 1), and by
  about seventy times with a video codec (step 2).
- A press-move-release drag works: always with a mouse, and with a finger
  while a **Drag** toggle is on.
- Everything works on any Chromium-based browser. No code path and no
  document names a specific browser, and nothing depends on a browser version.
- Old and new builds of the agent and the client keep working with each other.

## Non-goals

- No hover without a held button, no right or middle button, no touch events
  sent to the page. Drag is the left mouse button only.
- No sound.
- No change to the picture size the browser is asked for (1280 wide).
- No change to launchers, the port map, tab handling, typing or navigation.

## Constraints kept from the first design

- The WebSocket is not a CDP pipe. Step 1 adds no CDP method; step 2 adds none
  either. The allowlist in the bridge's tests stays at 13 methods.
- Nothing the browser or the phone sends reaches the log or a close reason.
- The agent never reads page state (`Runtime.*`, `DOM.*`, `Network.*`).
- The browser, its window and Playwright's control of it are never disturbed.

## Spike evidence (2026-12-04, throwaway, scratch profile)

Chromium 159.0.8154.6, headless, debugging port on loopback, frames 1280×600,
the same screencast settings the agent uses (JPEG, quality 60, 1280 wide).
A still page produced no frames on any route.

**Why it lags and goes stale.** The browser keeps at most three frames in
flight without an answer. When three are out it drops newer frames and does
not resend them. The agent answers only after the phone has taken the frame,
so on a slow link the frames in flight are old, and the last frame of a
change can be one that was dropped.

A click started a 600 ms burst of repaints. Time of the last frame received,
relative to the end of the burst:

| Answer delayed by | Last frame |
|---|---|
| 0 ms | 17 ms after the end (correct) |
| 150 ms | 50 ms before the end, then nothing |
| 400 ms | 133 ms before the end, then nothing |
| 800 ms | 549 ms before the end, then nothing |

A new screencast starts with a fresh frame, which is why reopening helped.

**Why it uses so much data.** A frame is about 76 KB and nothing limits how
many are sent.

| Route | Scrolling | Animation |
|---|---|---|
| Today: every frame | 27.6 Mbit/s (44 frames/s) | 37.3 Mbit/s (60 frames/s) |
| Newest frame only, 15 a second at most | 5.3 Mbit/s | 8.2 Mbit/s |
| Same frames as H.264 (`openh264`, screen-content mode) | 0.38 Mbit/s | 0.67 Mbit/s |
| The browser's own recording (`Page.startScreenRecording`, AV1) | not measured | 0.8 Mbit/s |

**H.264 in the agent.** Per 1280×600 frame on one core of a desktop CPU:
JPEG decode 1.5 ms, colour conversion 4.5 ms, encode 10.7 ms. Picture quality
41.5 dB (luma PSNR against the quality-90 JPEG the browser produced). The
first frame was 58 KB, later frames 5 KB on average. The output is
`avc1.42c01f` (constrained baseline), one Annex B access unit per frame.
Chromium's WebCodecs decoder took those units as they are, with no
`description`: 44 in, 44 pictures out, each within 3 ms, none held back
waiting for the next unit.

**The browser's own recording is not usable live.** It is fragmented MP4 with
a fragment every 2 seconds whatever the frame rate, and a click on a still
page produced no data in the 5 seconds that followed.

**Drag.** `mouseMoved`, `mousePressed` (`button: left, buttons: 1`),
`mouseMoved` with the button held, `mouseReleased` moved a slider that only
listens to mouse events.

**Not measured:** any browser older than 159, H.264 decoding on a phone, the
agent's encode time on a phone-class CPU, and `openh264` cross-builds.

## Design

Two steps, two pull requests. Step 1 fixes all four faults. Step 2 lowers data
use further and changes nothing about step 1's protocol.

### Step 1: newest frame only, paced by the phone, and drag

#### 1.1 Pacing in the agent (`collect/browser_bridge.rs`)

- A `Page.screencastFrame` is answered to the browser at once
  (`Page.screencastFrameAck`), before anything is sent to the phone. The
  browser therefore never has three frames out and never drops one. This is
  the 0 ms row above and needs nothing from the browser but the screencast
  itself.
- The agent keeps only the newest frame of the viewed tab. A newer frame
  replaces an unsent older one. The frame stays base64 text until it is sent.
- A frame goes to the phone when both hold:
  - the phone has confirmed the previous frame (clients that confirm, see
    1.2), and
  - 66 ms have passed since the previous frame was sent (15 a second).
- The viewport used to clamp input is still the size of the last frame *sent*.
- A tab switch drops the unsent frame with the old view.

Input no longer waits for the browser's answer. Chromium answers each
`Input.dispatchMouseEvent` only after its next paint (16.6 ms measured), and a
finger sends one scroll or move per paint, so waiting kept the bridge's one
loop busy and the phone's `ack` queued behind the input. Input calls are now
written to the browser at once, in order, and their answers are checked as
they come; a failed answer still ends the connection, unless the view it was
for has ended. With 16 unanswered the bridge stops reading the phone until
answers catch up.

The frame is still written to the socket inside the bridge's one loop, so
input waits behind at most one frame write. Moving the write to its own task
is left out until input lag shows on a slow direct link.

#### 1.2 Protocol additions

The client asks for pacing in the URL, because the agent must know before it
sends the first frame:

`GET /api/browser?name=<session>&ack=1`

| Direction | Message | Meaning |
|---|---|---|
| agent → phone | `{"frame":{"deviceWidth":W,"deviceHeight":H,"seq":N}}` then the JPEG | `seq` is present only when the client sent `ack=1` |
| phone → agent | `{"ack":N}` | frame `N` was shown or thrown away; send the next |
| phone → agent | `{"press":[x,y]}` | move there, hold the left button |
| phone → agent | `{"move":[x,y]}` | move with the button held; ignored when nothing is held |
| phone → agent | `{"release":[x,y]}` | move there if needed, let go; ignored when nothing is held |

Mixed versions:

| Client | Agent | Behaviour |
|---|---|---|
| new | new | paced by `ack`, drag works |
| old | new | no `ack=1`: newest frame only and the 15 a second limit, no `seq` |
| new | old | the old agent ignores `ack=1` and unknown messages and sends no `seq`; the client then sends no `ack` and keeps the old gestures (a mouse click is a `tap`, the Drag button is disabled) |

The client must confirm every numbered frame, including one it drops (a tab
switch is pending, the picture failed to decode, a newer one is already
shown). A missing confirmation stops the stream.

While the page is hidden the client holds the confirmation back and sends it
when the page is visible again. Nothing streams to a screen nobody sees.

#### 1.3 Drag in the agent

`PhoneMsg` gains `Ack(u64)`, `Press`, `Move`, `Release`. The view remembers
the last point while the button is held.

| Message | `Input.dispatchMouseEvent` calls |
|---|---|
| `press` | `mouseMoved`; `mousePressed` with `button: left, buttons: 1, clickCount: 1` |
| `move` (held) | `mouseMoved` with `button: left, buttons: 1` |
| `release` (held) | `mouseMoved` as above if the point changed; `mouseReleased` with `button: left, clickCount: 1` |

Points are clamped to the page as for a tap. A view that ends with the button
held (tab switch, the phone leaves) releases it at the last point first, so a
page is never left mid-drag.

#### 1.4 The overlay (`public/app.js`, `public/browser/view.js`, `index.html`, `style.css`)

- The URL carries `ack=1`. After a numbered frame is shown or dropped the
  client sends `{"ack":N}`.
- **Drag** is a toggle in the key bar (eight buttons now). It is off when the
  overlay opens. While it is on, one finger presses, moves and releases; a
  second finger does nothing. Pinch and pan stay available with Drag off, and
  the zoom is kept when Drag is switched on.
- A mouse's left button always presses, moves and releases. The wheel still
  scrolls. (The key bar is hidden for a mouse, as today.)
- Scroll and move messages are merged to one per painted frame
  (`requestAnimationFrame`): scroll distances add up, a move keeps the latest
  point. A finger reports far more often than the page can follow.
- A drag may leave the picture; the point is sent as it is and the agent
  clamps it.

### Step 2: H.264

#### 2.1 Choosing the codec

The client adds `video=h264` to the URL when
`VideoDecoder.isConfigSupported({codec: 'avc1.42c01f', optimizeForLatency: true})`
says yes. WebCodecs needs HTTPS or `127.0.0.1`, which is how the dashboard is
reached already. An agent that cannot encode (older, or built without the
feature) ignores the parameter and sends JPEG. The client tells the two apart
by `codec` in the frame message:

`{"frame":{"deviceWidth":W,"deviceHeight":H,"seq":N,"codec":"avc1.42c01f","key":true}}`
followed by one Annex B access unit.

#### 2.2 The agent

- With `video=h264` the screencast is started at JPEG quality 90: the JPEG
  only crosses loopback and is the encoder's input.
- Frames are dropped before encoding, never after: the frame about to be sent
  (1.1) is decoded (`zune-jpeg`), cropped to even sides and encoded
  (`openh264`, screen-content usage, one thread, no frame skipping, no
  periodic key frames). A coded frame is never thrown away, because later
  frames depend on it.
- A key frame starts every view (connect, tab switch) and every change of
  frame size (a new encoder).
- Encoding runs off the async threads, but the bridge's loop waits for it, as
  it does for the frame write (1.1). The 66 ms between frames count from the
  start of encoding, so encoding does not lower the frame rate.
- `codec` is read from the stream's own SPS, not hard-coded.
- Both crates sit behind a cargo feature, on by default, so a target that
  cannot build C++ ships JPEG only.

#### 2.3 The client

- A `VideoDecoder` without `description` (Annex B), `optimizeForLatency: true`,
  drawing to a canvas that takes the place of the image. The confirmation
  goes out when the picture is drawn.
- A decoder error, or no picture within one second of a unit, reconnects
  without `video=h264` for the rest of that overlay session. A phone whose
  decoder holds pictures back therefore falls back to JPEG by itself.

#### 2.4 Building and licence

- `openh264` builds its C++ source through `cc`. The first task of step 2 is a
  CI run that builds every target the agent is compiled for: the two Linux
  musl binaries (one is also the binary the Android app hands to Termux), and
  the Linux and macOS desktop apps, which link the agent in. The Windows and
  Android apps are thin clients and do not contain it.
- The source is BSD-2. H.264 is patented; Cisco's royalty cover applies to its
  own prebuilt binaries, not to a source build. This is a note, not legal
  advice.

### Step 3: AV1 first, then H.264, then JPEG

At the same picture quality AV1 takes about half H.264's bytes on a scrolling
page, and a mid-range phone from the last few years decodes it in hardware or,
at this size, cheaply in software (dav1d: about 0.6 ms a frame).

#### 3.1 Choosing the codec

- The client probes each codec with `isConfigSupported` and sends the ones it
  decodes, best first: `video=av1,h264`. The agent encodes the first it can
  open; `codec` in the frame message says which (`av01.0.05M.08`, read from
  the stream's sequence header).
- A decoder error, or no picture within one second, drops that codec for the
  rest of the overlay session and reconnects with the rest, ending at JPEG.
- The agent serves the client, so the two always come from the same build;
  a step 2 agent alone would read `video=av1,h264` as no video and send JPEG.

#### 3.2 The agent

- SVT-AV1 4.2, preset 8, CRF 40, screen-content tools on, low delay without
  lookahead (one packet out per picture in), no key frames after the first,
  one thread. A 64×64 encoder is opened before the view starts, so a machine
  that cannot run it gets H.264 instead of a blank view.
- The JPEG decoding, cropping and colour conversion are step 2's.

Measured on one core of an i7-13700K, 44 frames of a scrolling page at
1280×600 (the spike's recording):

| Encoder | First frame | Later frames | Encode | PSNR |
|---|---|---|---|---|
| openh264 (step 2) | 57.6 KB | 5.0 KB | 10.5 ms | 41.5 dB |
| SVT-AV1 preset 8 | 14.1 KB | 2.2 KB | 13.6 ms | 42.3 dB |
| SVT-AV1 preset 6 | 12.8 KB | 1.7 KB | 21.6 ms | 42.7 dB |

At preset 12 the screen-content tools have no effect and frames come out
larger than H.264's (11.5 KB). An i3 or i5 laptop core is roughly half as fast (estimated, not
measured), which still fits in the 66 ms between frames.

#### 3.3 Building

- `build.rs` compiles SVT-AV1 from the unmodified upstream source that the
  `hwcodec-svt-av1-src` crate carries (pinned), with cmake, and nasm on
  x86_64. Four functions in a small C file (`av1.c`) are the whole binding, so
  there is no bindgen and no libclang.
- The `av1` cargo feature is on by default and needs `h264`. The stripped
  x86_64 agent grows by 6.3 MB, from 14.9 to 21.2 MB: SVT-AV1 carries SIMD
  kernels for every CPU level and picks one at run time.
- SVT-AV1 is BSD-3-Clause-Clear (some files BSD-2-Clause) with the Alliance
  for Open Media patent licence. This is a note, not legal advice.

## Testing

Step 1:

- `browser.rs`: `parse_phone` accepts `ack`, `press`, `move`, `release` and
  rejects malformed ones.
- `browser_bridge.rs`, with the fake browser:
  - every frame is answered to the browser at once;
  - with `ack=1`, a second frame is not sent before the first is confirmed,
    and of several waiting frames only the newest is sent;
  - without `ack=1`, frames flow and carry no `seq`;
  - `press`, `move`, `release` produce the calls in 1.3; `move` and `release`
    with nothing held produce none;
  - a held button is released when the view ends.
- `test/browser-view.test.mjs`: scroll merging.
- By hand on a real browser and a phone: the click-then-burst page ends on its
  final state; a slider drags; data use while scrolling.

Step 2 adds: encode-then-decode round trip in the agent, the key-frame rules,
and a browser check that the stream decodes.

Step 2, measured end to end (release agent, Chromium 159, 1280×600, 3 s of
scrolling, the phone's answer delayed as shown):

| Phone answers after | JPEG | H.264 |
|---|---|---|
| 0 ms | 15 frames/s, 8.97 Mbit/s | 15 frames/s, 0.54 Mbit/s |
| 150 ms | 6.7 frames/s, 4 Mbit/s | 5.7 frames/s, 0.37 Mbit/s |
| 400 ms | 2.7 frames/s, 1.6 Mbit/s | 2.3 frames/s, 0.29 Mbit/s |

In the real overlay the canvas showed the click-then-burst page's final state,
and a mouse and a finger with Drag on both moved the slider.

Step 3 adds: an AV1 encode with the key-frame rules, the codec read from a
sequence header, a bridge test that a phone offering `av1,h264` gets AV1, and
a client test that a failing AV1 decoder falls back to H.264 and then JPEG.
End to end, same setup, the phone answering at once: AV1 15 frames/s at
0.39 Mbit/s, H.264 0.51 Mbit/s, JPEG 9.0 Mbit/s. In the real overlay
Chromium decoded the AV1 stream, the click-then-burst page ended on its final
state, and a mouse and a finger with Drag on both moved the slider.

## Considered and dropped

- **The browser's own recording.** Least work and no codec in the agent, but
  two seconds behind and silent on a still page (Spike evidence).
- **Sending the DOM instead of pictures.** Fails on the pages this view exists
  for (captchas in cross-origin frames, canvas, video), needs the agent to
  read page state, and a recorder injected into the page is visible to bot
  detection. Not measured; judged from how such tools work.
- **A pure-Rust AV1 encoder (rav1e).** No C++, but too slow for a
  phone-hosted agent and without screen-content tools; step 3 uses SVT-AV1.
- **Prebuilt or system SVT-AV1.** Prebuilt downloads cover only some
  distribution releases, and system packages differ in version from one
  distribution to the next; building the pinned source works the same on
  every target.
- **`maxFramesInFlight: 1` with `sendLastFrame: true`.** Chromium 159 offers
  these and they also fix the stale picture (17 ms after the end at every
  delay tested), while letting the browser skip frames nobody will see. They
  are not used: older browsers are assumed to ignore them, and 1.1 needs no
  browser support at all. Worth adding later if the browser's CPU use matters
  (84% of a core while a page animates at 60 frames a second).

## Calls made without the user

- 15 frames a second for both steps. One constant.
- JPEG quality stays 60 in step 1.
- Drag sits second in the key bar, after Kbd.
- A mouse never scrolls by dragging any more; it drags. The wheel scrolls.
- No implementation plan document: step 1 is small enough to review as a diff.
