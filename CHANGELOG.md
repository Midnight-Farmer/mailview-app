# Changelog

## Unreleased

- The keys of Apple Mail work in the app: `⌘N`, `⌘R`, `⇧⌘R`, `⇧⌘F`, `⌘F`, `⇧⌘N` (check mail), `⌃⌘A` (archive), `⌫`, `⇧⌘U`, `⇧⌘L`, `⌘S`, `⇧⌘A` (attach), `⇧⌘7` `8` `9` (lists, quote), `Home`, `End` and `⌘?`. All keys work when the focus is on a link in a mail.
- `⌘A` selects all conversations and `⌘Z` takes back your last change. Before, the Edit menu took both and nothing happened.
- `⌘+` and `⌘-` make text and content larger and smaller (75 to 200 %), `⌘0` goes back. This works in the list, in a mail and while you write, and in the View menu. Each Mac keeps its size. At a large size a wide newsletter scrolls sideways.
- A message goes out once, also when Gmail's answer is lost or late, the clock is wrong or Mailview stops in the middle. Without proof of delivery Mailview keeps the message, looks in Sent and asks before it sends again.
- A draft opened on two devices is sent once. The second device asks first.
- Sending a scheduled message or saving an old one no longer replaces newer text in its draft. A message whose attached file is gone is held, not sent.
- Moving a conversation to Trash offline no longer takes along mail that arrived later. A failing account no longer holds back changes in the others.
- The composer stays open until your text is saved. Undo a discarded draft with `z`. A reminder stays with its draft.
- Undo stays available when no answer came, keeps its place, and a second fast press no longer repeats a change.
- A new chat, a chat group or a VIP address stays in its field when saving fails.
- The command list finds people from your list again.
- Files that you attach from the short reply field are always added.
- Label conversations from several accounts together.
- Before an unsubscribe email, see the address, subject and text. Mailview blocks images and asks before opening links when Gmail could not verify the sender.
- A draft from an agent opens beside your own message, never in its place, and says who made it, why and what changed.
- Phones and linked Macs get a second key that other services on the host cannot read. Update the host first. Existing pairings upgrade by themselves the next time you open Mailview there.
- Keep phone mail on after logout with **Settings → Devices** or `mailview standby on`. Run Mailview without a window with `mailview serve`.
- `mailview build` now keeps a backup of the old app. An installer or agent that opens Mailview no longer passes its API keys to the app.

## 0.2.0

- Set up your Google client inside Mailview. Read several Gmail accounts together. Search cached mail as you type, then press Enter to search Gmail.
- Press `?` to find a shortcut by key or action. Select several conversations, mark them done, snooze them or undo a change.
- Open the Sorter to preview rules, see what moved or put a conversation back.
- Reply below a conversation or open the composer for formatting and files. Check spelling offline and save drafts to Gmail.
- Undo a send for five seconds. Open Send later to edit, reschedule or cancel. Mailview queues changes offline and checks Sent before retrying an interrupted send.
- Preview pictures and PDFs. Watch a conversation for replies or silence it.
- See Agenda beside mail, answer invitations and chat in Google Chat or Slack.
- Pair a phone or another Mac over Tailscale. On a phone, swipe right for Done or left for Snooze.
- Search and prepare drafts from the terminal or an agent without a send tool. Agents can check scheduled delivery times and errors without seeing the queued message body.

### Settings that moved out of the code

- `sort.keepReceiptsFor`: list the accounts where receipts should stay in the inbox. The list starts empty.
- `attachmentCache.keepDaysByAccount`: choose how many days to keep files for each account. No accounts have an override by default.
- `vaultPeople`: choose a folder for people notes. Mailview looks for notes only if you set one.

See the [settings guide](docs/guide.md#advanced-settings) for the config file.
