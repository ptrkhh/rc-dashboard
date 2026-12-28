# Android notifications through Google's push service

Status: approved by the owner, 2026-12-28, with "Finished" left as it is. The proof's one-minute test passed on their
phone the same day; the test with the phone asleep is still to come, and the pull request stays a draft until then.
Replaces, for Android, the "no Firebase Cloud Messaging" non-goal of `2026-11-13-chat-push-reliability-design.md`.
Its reason was that FCM needs a developer key and an account. Web Push through FCM needs neither.

## Why

The Android app keeps its own connection open in the background. That costs a permanent notification, a battery
question and battery, it follows only the computer being viewed, and Google advises against it. FCM is Android's
own way: one connection for all apps, which also works while the phone sleeps.

## Decided by the owner (2026-12-28)

- Web Push through FCM, before 1.0, with the background service kept for phones without Google Play services.
- A computer alerts the phone from the first time it is opened in the app with notifications on, and keeps doing
  so while another one is viewed.
- An alert always names its computer, in small print. The title stays the project folder.
- Proof first, in the same pull request: an alert must arrive on the owner's phone while it is locked and asleep.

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
- **Removing a computer or signing out** in the app ends its alerts.
- **Time:** the alert shows when it happened, because one that was sent while the phone was offline arrives later
  (for up to a day, as in browsers today).
- **Fallback:** without Google Play services, or when registering fails, the background service runs as today.
- **Update:** whoever has notifications on moves over the next time they open the app; the permanent notification goes.
- **"Finished" is not urgent,** as today (the owner's choice): a sleeping phone may show it late, sometimes only when
  it is picked up. Questions and errors are urgent and arrive at once. The agent does not change.
- **Privacy:** as with browsers. Google sees that an alert is sent and when, not what is in it.

## Not in it

Other push services (ntfy and the like), a switch per computer, answering from the notification, message text in the
notification, and changes to the desktop apps.

## Left to the builder

How registrations are kept per computer, and the tests of the pure rules, in the plugin's JVM tests and the app's Rust
tests. The proof's extra words ("push, 2 s" on alerts, "push failed: …" on the service) go before the merge.
