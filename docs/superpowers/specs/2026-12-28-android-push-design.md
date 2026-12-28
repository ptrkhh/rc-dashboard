# Android notifications through Google's push service

Status: approved by the owner, 2026-12-28, with "Finished" left as it is, and built in pull request #126. An
alert arrived in the proof's one-minute test on their phone the same day, but probably through the background service:
Google gave the phone an address, and linked computers then refused it (fixed in 7b34202). So it is still open whether
an alert arrives through Google. They dropped the test with the phone asleep: it is to be
released without it, with what no phone has checked yet listed in the README and the release notes.

Replaces, for Android:

- the "no Firebase Cloud Messaging" non-goal of `2026-11-13-chat-push-reliability-design.md`. Its reason was that FCM
  needs a developer key and an account. Web Push through FCM needs neither.
- the "alerts from every server at once" non-goal of `2026-12-05-remote-access-design.md`. What that document says about
  the Android service now holds only where the service still runs.

## Why

The Android app keeps its own connection open in the background. That costs a permanent notification, a battery
question and battery, it follows only the computer being viewed, and Google advises against it. FCM is Android's
own way: one connection for all apps, which also works while the phone sleeps.

## Decided by the owner (2026-12-28)

- Web Push through FCM, before 1.0, with the background service kept for phones without Google Play services.
- A computer alerts the phone from the first time it is opened in the app with notifications on, and keeps doing
  so while another one is viewed.
- An alert always names its computer, in small print. The title stays the project folder.
- Proof first, in the same pull request: an alert must arrive on the owner's phone while it is locked. "And asleep" was
  part of this until they dropped it (see Status).

## Approaches

1. **Web Push through FCM, with the UnifiedPush libraries (picked).** The agent already sends Web Push to browsers;
   the app becomes one more subscriber. No Firebase project, nothing central. Google does not document this way for
   apps, though it is what Chrome uses.
2. **Firebase SDK.** Google's documented way. Sending needs a secret that cannot ship with every agent, so a central
   server would send for everyone, and an agent without the relay would have no notifications.
3. **Keep the background service.** Nothing to build, and all the costs above stay.

## Behaviour

- **On:** the switch asks for the notification permission only. The battery question and the permanent notification
  come only with the background service.
- **Off:** every computer's registration goes, and no computer can alert the phone any more.
- **Tap:** opens the computer the alert came from, then the chat, also when another computer is on screen.
- **Opening a chat** clears that session's alert, of that computer only.
- **Removing a computer or signing out** in the app ends its alerts. Done anywhere else, that ends them only when the
  app next starts or shows its Servers list (see Known limits).
- **This device, when it is linked too,** alerts once, as "This device".
- **Time:** the alert shows when it happened, because one that was sent while the phone was offline arrives later
  (for up to a day, as in browsers today).
- **Fallback:** without Google Play services, or when Google gives no address for a computer's first registration or the
  computer refuses it, the background service runs as today. A computer that is off or signed out just then has refused
  nothing: its page tries again the next time it loads. Nor does the service start while an earlier registration is kept.
- **Update:** whoever has notifications on moves over the next time they open the app; the permanent notification goes.
- **"Finished" is not urgent,** as today (the owner's choice): a sleeping phone may show it late, sometimes only when
  it is picked up. Questions and errors are urgent and arrive at once. The agent does not change.
- **Privacy:** as with browsers. Google sees that an alert is sent, when and from which internet address, whether it is
  urgent, and a code that stays the same for a session (the `Topic`). It does not see what is in it.

## Known limits

- **A lost phone keeps getting alerts until its app next starts.** "Sign out everywhere", which
  `2026-12-05-remote-access-design.md` calls the answer to a lost phone, ends the phone's sessions on every computer. So
  do removing the computer on the relay's page and unlinking it on the host, for that computer. But the agent keeps the
  phone's push address, as it does a browser's. Only the app gives the address up, when it refreshes its list of
  computers at its next start (after "Sign out everywhere" its old token can still work for up to an hour). Until then
  the lock screen can show the names of the computer and the project folder, and the kind of alert. With the background
  service, alerts ended with the session. Ending them here too needs a change in the agent: each address would have to
  remember the sign-in it came from.
- **At most four sessions can wait at Google.** It keeps four collapsible messages, per registration or per device (its
  documentation says both), without saying which four, and the agent's `Topic` makes each session's alerts one of them.
  So when more sessions than that send one while the phone is off or asleep, some may never arrive. Read in the
  documentation, not tried.
- **Switching off or removing a computer while the phone is offline** ends the alerts, but not the registration at
  Google, because the library does not try again. The agent goes on sending, and the phone drops what arrives.
- **When Google replaces an address** while its computer is off, or after that computer's agent has restarted (its
  sessions are in memory), the agent does not get the new one until the computer is opened again.

## Not in it

Other push services (ntfy and the like), a switch per computer, answering from the notification, message text in the
notification, and changes to the desktop apps.

## Left to the builder

How registrations are kept per computer, and the tests of the pure rules, in the plugin's JVM tests and the app's Rust
tests. The proof's extra words ("push, 2 s" on alerts, "push failed: …" on the service) go before the merge.
