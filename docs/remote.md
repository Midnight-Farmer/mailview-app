# Phone and second Mac

Choose a computer to run Mailview while you are away. This is the **host**. Keep it awake and connected to your tailnet. Closing the window on a Mac hides it. Stay signed in unless you turn on standby.

There are two ways to use a second device:

- **Browser or installed phone page:** the host signs in to Google, keeps the mail cache and runs commands. The other device needs no Google setup. It does not keep an offline mailbox.
- **Linked Mac app:** the second Mac has its own sign-ins, sync and cache. Linking lets it use the host for scheduled sends, attachment downloads and sorting. It is not a substitute for signing in on that Mac.

## Set up the host

1. [Install Mailview and sign in](../README.md#install-from-source). Install Tailscale on both devices. Use a tailnet where you control who can reach the host. Check that your tailnet permits HTTPS and Tailscale Serve.
2. Mailview listens on `127.0.0.1:7811` by default. On the host, publish that loopback address to the tailnet with **Serve**, never Funnel:

   ```sh
   tailscale serve --bg --https=7443 http://127.0.0.1:7811
   ```

   With the macOS app, use `/Applications/Tailscale.app/Contents/MacOS/Tailscale` in place of `tailscale` if it isn't on your path.
3. On the host, open **Settings → Devices** and find **Address**. Use that exact HTTPS `.ts.net` address and port `7443`, not a LAN address or the loopback URL. If it is missing, check `tailscale serve status`, wait a few seconds and reopen Devices.

Do not forward this port to the internet or substitute a public proxy. Mailview relies on the identity supplied by Serve.

## Keep phone mail on after logout

On the host Mac, turn on **Settings → Devices → Keep phone mail on when nobody is logged in**. It is off by default. You can also run `mailview standby on` and `mailview standby status` on the host. Turn off the switch or run `mailview standby off` to remove the background job.

- **Waiting:** the desktop app owns the mail cache. A separate background job keeps Google and connected Slack sign-ins in memory, not in a new file. If the app exits, it waits a few seconds before taking over. **Stop Mailview completely** or Ctrl+C in `mailview serve` prevents takeover until you start Mailview again.
- **Serving since…:** the job runs sync, queued mail, paired devices and [agent tools](agents.md#use-the-terminal) without a window or desktop notifications. The phone reconnects automatically. Opening Mailview hands control back to the app.
- **Cannot read sign-ins:** unlock the login keychain and check again in a minute. The job can use sign-ins it already holds, but if it restarts with the keychain locked it may need you to log in again. If it reports a damaged account list, repair that file before continuing.

The Mac must stay awake and Tailscale Serve must still work after logout. Standby cannot unlock FileVault. After a full restart, unlock the disk and sign in before relying on the phone.

Use `scripts/install.sh` or `mailview build` to update. The installer stops standby first and starts it again with the replacement app. If the installation is interrupted, rerun the installer. Installing an older bundle without `standby` leaves the job off. Before a manual downgrade, run `mailview standby off` with the current app.

## Install on phone

1. [Set up the host](#set-up-the-host), connect the phone to Tailscale and open the host's HTTPS address.
2. On iPhone, open the page in Safari and choose **Share → Add to Home Screen**. On Android, choose **Install app** in Chrome.
3. Launch Mailview from the new icon **before pairing**. A Home Screen app can have different cookies from the browser.

## Pair a browser or phone

1. Open the installed web app or the host address in the browser you plan to use.
2. On the host choose **Settings → Devices → Pair a device**, or run `mailview pair` with the [CLI](agents.md#use-the-terminal).
3. On the new device, enter the six-digit code, check **Name for this device** and choose **Pair**.

Each code works once, for five minutes. Five wrong attempts end it. Reopen **Settings → Devices** to see the time and login of the last attempt that ended a code since Mailview started. If you don't recognize it, check the host's tailnet access policy. A new code replaces the old one. Pair each browser profile separately. Only pair a trusted device: it can read, change and send mail as you.

Allow cookies and site storage. If you clear site storage, pair again and remove the old entry on the host. If Mailview cannot read `devices.json`, check its permissions and repair the JSON or restore it from a trusted backup. Check the device list after restoring: an older copy may include devices you removed.

## Use the phone

- Tap the title to choose an inbox. Use the menu for views, splits, Sorter, Commands and Settings.
- Switch between **Mail**, **Calendar** and **Chats** along the bottom. In Mail, **Compose** is at the right end of that tab bar.
- Pull down to refresh. Swipe **right for Done** or **left for Snooze**.
- Tap **Select**, then tap rows. You can also tap initials or press and hold a row. **Select all** picks the list. **Clear** ends selection. Selecting a row this way doesn't mark it read.
- Tap **Search mail** and choose an account or All inboxes. Search starts in the host's cache. Choose **Search all of Gmail** for older mail.
- In a conversation use **Done**, **Snooze**, **Reply**, **Trash** or **More**. Back closes the top sheet, returns to the list or saves and closes the composer. Unsent quick replies last only while the page stays open.
- After Send, **wait for Undo before locking the phone**. That confirms the host has saved the message. If an answer is lost, check Send later and Sent before starting a new draft.
- The calendar starts with three days. Swipe sideways to move. Press and hold, then drag to create an event over a time range.

The service worker caches no mail. The phone can keep app files, a pairing cookie, a second device key, appearance settings, recent searches, calendar choices and senders you allowed for links or images. When you remove the device, Mailview clears its saved searches, senders and other preferences on the next contact with the host, keeping only the theme and density.

Files you download remain on that device. Notifications and the dock badge stay on the desktop. The browser opens links and files locally.

Manage accounts, sign in again, set the people-notes folder and connect or disconnect Slack on the host. A remote page cannot attach a file by naming a host path, save files to the host or open its applications.

## Link a second Mac app

Install Mailview on both Macs and sign in separately. Start the apps. Make a new pairing code on the host. On the second Mac use the [CLI](agents.md#use-the-terminal) and replace both arguments with the host address and fresh code:

```sh
mailview link '<host HTTPS address>' '<six-digit code>'
```

The app stores the host address as `remoteHost` in its config and both device keys in its keychain. The host does not get the second Mac's Google tokens. A browser pairing on the same Mac is separate. To return to standalone use, remove the pairing on the host, remove `remoteHost` from the second Mac's config and restart that app.

Each Mac handles its own notifications. A change to Watch or Silence on the linked Mac is saved there and sent to the host. Mailview reports if the host missed it. A saved attachment is written on the requesting Mac, using bytes fetched from the host. The host never reads the other Mac's disk.

## Send later on a linked Mac

**Send** uses the Mac you are on, including its offline queue. **Send later** normally goes to the host so the other Mac can sleep. Files referenced by local path are read on the second Mac and transferred as data.

If the host cannot be reached and the request did not get through, Mailview holds the message locally and tells you. That Mac must stay awake with Mailview running to send on time. A refusal or uncertain result does not create a second local copy. Check the queue after reconnecting rather than scheduling it again.

Send later, `mailview scheduled` and `list_scheduled` show host entries plus local entries marked as such. Cancel acts on the computer holding the entry. If Mailview cannot fetch the host's list it reports an error rather than presenting a partial list as complete.

## How a device is checked

Serve supplies the Tailscale login at pairing and on subsequent requests. The browser receives one random key in an `HttpOnly`, `Secure`, `SameSite=Strict` cookie and saves another in `localStorage`. Cookies can reach other HTTPS ports on the same host. Site storage is separate for each port. The host keeps SHA-256 digests of the keys, not the keys themselves, along with the login and device details in `devices.json` (mode `0600`) in the [data folder](guide.md#where-data-lives).

The pairing page and a small set of app assets are public to callers that can reach the service. Protected pages require the cookie and the same nonempty Tailscale login. Commands and the live event stream also require the second key in `X-Mailview-Key`. POSTs require `X-Mailview: 1`. When the browser supplies an Origin, its host and port must match the request's Host. Mailview checks the host's exact `.ts.net` name when known and also accepts loopback. A paired device cannot run host-only commands.

**After updating:** update the host first, then the linked app, and reload open browser tabs. Existing pairings get their second key automatically. Only the first key used stays valid. Until then the old cookie and matching login can still claim one, and **Settings → Devices** marks the device as not updated. Keep other services on that host trusted, and remove unused pairings. If a device must pair again right after the update and you did not remove it, something else used its old cookie: remove the pairing on the host. If you suspect a cookie was exposed, remove the pairing and make a new one. If an older tab stops working during a send, check Sent and Send later before trying again.

## Revoke access

On the host, open **Settings → Devices**. Choose **Remove** next to a lost or unused device. Its key will no longer authorize requests. This cannot erase files already downloaded or data already displayed.

To turn off Serve for this port, run `tailscale serve --https=7443 off` on the host. To stop the local listener too, set `"remote": false` in `~/.config/mailview/config.json` and restart Mailview.
