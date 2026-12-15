# One Servers dialog, "Add this computer", shorter codes

A small change to Part 2 of `2026-12-05-remote-access-design.md`, built on its
branch (PR #92).

## Why

Linking the computer you are sitting at means copying a pairing code out of
the Servers dialog and pasting it into the Remote access dialog of the same
app. The two dialogs are two halves of one job, so they become one, and the
app hands the code over itself. The code is also long to type for the case
that remains (a computer you are not at).

## Goals

- **One button, one dialog** in the apps: the Servers list, this device's
  link to the account, and Sign out.
- **"Add this computer"**: one click and a confirmation, no code to copy.
- **Pairing codes of 8 characters** in two groups (`K7QM-4XPA`), down from 12.
- **Rename and remove as icons**, the ones the home screen's Running cards use.

Not in scope: the browser's dialog (no account in the page, so it stays the
Remote access dialog it is today, with Sign out added); a limit on wrong
guesses.

## Approaches

- **One dialog holding both (chosen).** "Add this computer" needs the account
  (to make a code) and this device's agent (to take it) in one place.
- A menu with two entries opening the two dialogs as they are. Fewer buttons,
  but the code would still be copied from one dialog to the other.
- Code length: 12 (today), 8, 6, 4. Anyone can ask the account service whose
  a code is, and the answer carries the owner's email; that is what lets the
  computer's side work before it is signed in. 4 or 6 characters can be
  guessed once enough codes are out at once, unless the account service
  limits wrong guesses, and a shared limit is one an attacker can trip to
  stop everyone linking. 8 needs no limit. The user chose 8.

## Design

**The app's own page.** The header keeps one Servers button; the Remote
access button goes. The dialog:

```
Servers                                          ✕
This device                                  [Open]
  Not linked to your account   [Add this computer]
  Or enter a pairing code: [________] [Check code]
My computers
  Desktop ✎                               [Open] ✕
  Laptop ✎                                [Open] ✕
  [Add a computer]   Signed in as …    [Sign out]
```

- Under "This device" sits what Remote access shows today for this device's
  agent: the code field when unlinked; the address, owner and Unlink when
  linked; the reason when remote access is unavailable or handled elsewhere.
- **Add this computer** appears when the app is signed in and this device's
  agent is unlinked. It asks "Link this computer to <email>?", then gets a
  pairing code from the account and gives it to the agent's existing link
  call. The list then shows the new computer.
- **✎** is Running's pencil button, right after the name; it opens the rename
  form there today. **✕** is Running's red X, at the end of the row; it opens
  the removal warning there today (not Running's quick "Sure?", since removing
  a computer means linking it again with a new code).

**A computer's page opened in the app.** The Servers button opens the same
dialog with that computer's link (address, owner, Unlink), Sign out, and an
"All servers" button that goes back to the list, focused first.

**Codes.** A new migration replaces `new_pairing_code` with an 8-character
one. Agents, the app and the relay page pass codes through untouched, and the
account service already ignores dashes, spaces and case, so nothing else
changes. The live account service gets the migration before the next
release. `docs/relay.md` says to apply every migration in name order; the
spec's pairing section says 8 characters in two groups.

## Left to the builder

- How this device's row and the same computer under "My computers" relate
  once linked. *My call:* the "My computers" row gets a "this device" note,
  and stays, so it can still be renamed.
- Whether the code field stays beside "Add this computer". *My call:* yes, so
  a device can be linked to an account other than the app's.
- The device check in PR #92 gains rows for Add this computer, the icons, and
  a typed 8-character code.
