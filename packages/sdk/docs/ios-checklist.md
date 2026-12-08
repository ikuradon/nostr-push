# iOS manual check (Home Screen web app)

Automated tests cannot cover this: a real iPhone or iPad decides when the permission prompt
may appear. Run it once per release that changes `enable()`, and on a new major iOS version.

Needs: an iPhone or iPad on iOS 16.4 or later; an app build with the managed API (for example
one of the README recipes) served over HTTPS with a web app manifest (`"display":
"standalone"`, otherwise iOS opens it as a Safari page without Web Push) and the Service Worker
that installs `@nostr-push/sw` registered; a gateway it can reach; and a signer that can log in
on the device.

## Steps

1. Open the app in Safari (not added yet). The settings page shows the "add to Home Screen"
   hint (`state.support` is `installRequired`), no "Turn on" button.
2. Share → Add to Home Screen, then open the app from the Home Screen icon. Log in.
3. Open the settings page and wait until "Turn on" is enabled (`state.signer` is no longer
   `pending`, the gateway is loaded).
4. Tap "Turn on" once. The app must call `enable()` directly in that tap's handler, with
   nothing awaited before it.
   - Expected: the system permission prompt appears right after the tap. Allow.
   - Expected: the page shows on (`status: "on"`), no error.
5. Close the app: swipe it away in the app switcher, so the next tap starts it cold. Lock the
   device. From another account, reply to or mention the logged-in account.
   - Expected: a notification arrives with the right title.
6. Tap the notification.
   - Expected: the app starts and opens on that note (cold tap), or on the generic
     notifications page if the note cannot be fetched from the approved relays.
7. With the app open in the foreground, send another mention and tap its notification.
   - Expected: the app moves to that note (warm tap).
8. Turn off, then turn on again with one tap.
   - Expected: no prompt this time (permission already granted), on again.

## What to report

For each step: pass or fail, the iOS version and device model, and on a failure what the page
showed (`reason` / `detail` of the outcome, if shown) and whether the prompt appeared, did not
appear, or appeared only after a second tap (step 4 is the one this check exists for). No
screenshots of notification contents, keys or account names are needed.
