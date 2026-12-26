# Architecture

One Rust process owns the desktop window, local database, Google sessions and background work. Tauri 2 loads the files in `ui/` into the system web view. A browser on the tailnet uses the same screens but a different command bridge. There is no hosted Mailview backend.

```mermaid
flowchart LR
    UI[Desktop web view] <-->|Tauri commands and events| Core[Rust core]
    Phone[Paired browser] <-->|HTTPS| Serve[Tailscale Serve]
    Serve <-->|Loopback HTTP| Remote[Remote command checks]
    Remote <--> Core
    CLI[CLI and MCP bridge] <-->|Private Unix socket| Tools[Mail and draft tools]
    Tools <--> Core
    Core <--> DB[(SQLite and local files)]
    Core <--> Keys[System keyring]
    Core <-->|OAuth| Google[Gmail, Calendar, Chat and People]
    Core <-->|Optional| Slack[Slack]
    Core -->|Optional headers and rules| Model[Configured model CLI]
```

## Core and access boundaries

Paths below are relative to `src-tauri/src/` unless noted.

- `main.rs` starts the window and background workers, registers desktop commands and emits changes. Closing the window hides it. On macOS the launch agent starts the executable with `--background` so it can distinguish a crash from a clean stop.
- `gmail.rs` loads the OAuth client, keeps access tokens in memory and uses the system keyring for secrets. Browser sign-in uses PKCE, a state value and a one-time loopback listener. Mail access is required. Calendar access is optional. Chat adds scopes when the user turns it on.
- `mail.rs` reads message and conversation data. `mime.rs` builds outgoing messages. `features.rs` handles drafts, scheduled work, invites and unsubscribe. `extras.rs` includes offline changes, settings, people and notifications. `grammar.rs` runs Harper locally.
- `remote.rs` serves the browser over loopback behind Tailscale Serve. It checks pairing, identity, Host, POST headers and allowed commands. `ui/remote.js` supplies the browser's command and event bridge. A dropped connection must not interrupt a write halfway through. The client can retry reads and specifically identified queue operations, not arbitrary writes. Mail responses are not stored by the service worker. Static assets can use compression and ETags. See [device checks](remote.md#how-a-device-is-checked).
- `mcp.rs` exposes a separate tool list over a private socket. `cli.rs` derives arguments and help from that schema. It is not a generic Tauri command tunnel. Mail and event drafts stop at review. There are no tools for sending or changing an existing event. See [agent boundaries](agents.md).

## Cache and search

`store.rs` opens `cache.db` in SQLite write-ahead log mode. A conversation key includes **account and thread ID**. Rows for the list are separate from full message bodies. The FTS5 index covers subject, people and body text. Search uses prefix matches with label filters. The UI searches locally while typing and can merge Gmail results on Enter.

A newer history ID must not be overwritten by a slow older fetch. A label-only change can update a matching body in place. A changed message set invalidates stale content. The UI also tracks which rows changed so refreshing a list need not redraw every open message. Cache misses still need Gmail.

`attcache.rs` keeps attachment metadata in SQLite and file bytes separately. Prefetch runs beside sync with at most three concurrent downloads. It honors per-account retention and quota waits. `attach.rs` handles user-requested saves separately: sanitize the name, check the destination, then install a new file without overwriting an existing one. See [storage and limits](guide.md#attachment-cache).

## Sync and quota

1. On first use, or when the history point expires, read the account's current Gmail history ID. Fetch up to two 100-thread inbox pages and one page each of Starred and Sent. Compare cached history IDs and refresh missing or changed rows. This is not a full mirror of the mailbox.
2. Normally use Gmail history from the saved point. Accounts sync concurrently. Each reports results when ready. A failed fetch holds the sync point until it succeeds or the thread reaches three consecutive non-quota failures. A quota wait does not count toward that limit.
3. Warm bodies for the newest 40 inbox conversations per account beside the main loop. When those are ready, add 10 older ones per pass until the newest 500 have a body, then stop. A stored body is not fetched again until its conversation changes. After three answers without a usable body, that conversation also waits for a change. The next pass waits about 20 seconds or wakes on request, including on focus or return to the foreground. A separate backfill loop waits 40 seconds between passes and requests one older page per account, up to `backfillPages` (default 10).
4. Apply inbox actions to the cache first. Network failures leave pending operations in SQLite. The sync loop flushes them in order. This queue is separate from outgoing mail.

Each account has six Gmail request slots. Background calls can take at most three. The rolling one-minute budget defaults to 2,000 units per account (`quotaPerMinute`). Background work waits once usage reaches 60% of that budget. An account also uses at most 250 units in one second, Gmail's limit. Background work stops at 150 of them, so a send (100 units) always has room. Many sends due together leave at about two per second. The history poll does not use a background slot. A history request costs two units in this accounting. Fetching changed threads costs extra. On a quota response Mailview backs off that account for one minute. Other accounts and the cache remain available.

## Send queue

The composer and quick reply submit a send ID and a five-second delay. The core persists the request before acknowledging it. Undo can take an unclaimed item back. Send later uses a future due time. A linked Mac may hand scheduled work to the host, but an uncertain response is not permission to queue another copy locally.

The worker claims a due row before delivery and records the attempt. Mailview adds `X-Mailview-Send-Id` because Gmail can replace `Message-ID`. After an interruption, the worker checks recent Sent headers before retrying. If it finds the earlier message it records success rather than sending again. If the check fails it does not send. An edited version may need fresh confirmation. The send log is pruned at startup using a three-day window.

Offline work waits a minute between attempts. Other immediate-send failures are held for review. Scheduled messages get up to six attempts five minutes apart for other failures. A reminder or draft-cleanup error after delivery must not cause another delivery. The [guide](guide.md#offline-changes-and-delivery) explains the recovery controls.

## Calendar, chats and sorting

`calendar.rs` and `ics.rs` handle events and invitations. Edits and deletions check permissions and guest notification choices in the core. `chat.rs` and `slack.rs` keep conversation summaries, not full chat histories. The sync loop waits a minute between passes. Google Chat lists spaces and refreshes the newest message and read state for changed spaces. Slack lists conversations and checks details and the latest message for up to 20 per workspace per pass, or 40 when the list is empty. It prioritizes new conversations and direct messages. Workspace rate limits still apply.

`sort.rs` checks eligibility, runs rules and optionally classifies headers through a model CLI. It logs planned changes and limits them to a Mailview label and optional removal of `INBOX`. Undo restores the inbox and removes only labels added by that run. `sorter.rs` handles activity and proposed rules. A model response is checked as data, never executed.

## Screen structure

If no Google client is available, the desktop loads `ui/setup.html`. `ui/setup.js` submits the client to the core. `gmail.rs` stores the ID in settings and the secret in the system keyring. The app can then start without a manual config edit.

`ui/index.html` loads plain ES modules. `ui/app.js` is the entry point. It initializes screens and connects core events, focus and sync. The other mail modules live in `ui/`:

| Module | Responsibility |
| --- | --- |
| `state.js` | Shared state, core handles, preferences, theme, formatting and notices |
| `welcome.js` | First sign-in, progress, recovery and opening the inbox |
| `widgets.js` | Shared icons, key hints, menus and phone sheets |
| `shell.js` | Accounts, views, splits, phone navigation and sync status |
| `list.js` | Rows, selection, refresh and touch gestures |
| `thread.js` | Conversation reader, mail frames, links, inline pictures, quick reply and invites |
| `toolbar.js` | Actions shared by the reader, selection bar and message menus |
| `person.js` | Person panel, notes and recent conversations |
| `preview.js` | PDF.js, image preview and file actions |
| `actions.js` | Mail changes, undo, labels, snooze, scheduled items and notifications |
| `composer.js` | Draft lifecycle, delivery, attachments, paste, spelling and address suggestions |
| `settings.js` | Account and device settings, sorting preferences and signatures |
| `commands.js` | Shortcut table for help and Commands, keyboard dispatch, React bridge and search |

`calendar.js`, `chats.js` and `sorter.js` manage their own screens. Agenda, the person panel and the Sorter share the space beside the reader. On a phone they open as sheets.

`ui/app.css` contains tokens, base styles and shared controls. `ui/css/` holds `welcome.css`, `shell.css`, `list.css`, `thread.css`, `composer.css`, `settings.css`, `panels.css`, `overlays.css`, `calendar.css`, `chats.css` and `sorter.css`.

`web/` builds the React and TypeScript pieces with Vite into `ui/react/`. Mailview's components use Base UI and Tailwind. The command palette and spelling popover use the `#mv-react` host. Composer controls mount on `#composer`. Styles and portals stay in shadow roots and share the window theme. The editable `#cBody` stays in the light DOM, assigned to a slot, because WebKit selection and rich-text commands do not reliably cross a shadow boundary. The bridge on `window.mailview` calls the existing mail actions.

## Mail content is untrusted

`ui/thread.js` puts message HTML in a sandboxed `srcdoc` frame without script permission. The parent handles sizing, quoted text and links. With remote images blocked, a frame policy denies external resources and permits inline styles, embedded fonts and local image sources. The parent fills `cid:` images from parts of the same message. Links go to the external browser rather than navigating the app.

The desktop and remote app each have a content security policy in addition to the message sandbox. The shadow roots used for styling are **not** a security boundary. Keep mail HTML out of the app DOM. See [Security](../SECURITY.md).
