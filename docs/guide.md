# Using Mailview

[Install Mailview](../README.md#install-from-source) on the desktop. The setup page guides you through [creating a Google client](../README.md#set-up-google-sign-in). Keep the secret in Mailview, not in a message or issue.

Choose **Add your Gmail account**. Finish in the browser. If the tab didn't open, choose **Open the page again**. Cancel or press Esc to stop. If sign-in fails, use **Check Google setup** to correct the client details. Check that the Gmail API is on and the address is a test user in the same project.

Choose **Open inbox** after the first sync. You can **Add another account** or choose **Show me the shortcuts**. Later, use **Add account** in the sidebar or **Settings → Accounts**. Sign in on the desktop, not on a [paired phone](remote.md#install-on-phone).

## Read and find mail

Choose **All inboxes** or one account. A colored dot marks the account beside the sender's initials. A clip means there are files. A reply arrow means you wrote last. Mailview groups conversations by date except in search, Snoozed, Send later and Waiting.

Use **More** in the desktop sidebar to find Waiting, Done and All mail. The sidebar also shows sync status. The desktop window is at least 800 pixels wide. Below 1100 pixels the sidebar folds into icons. Open it with the toggle at the top. At 760 pixels or less the browser shows one pane at a time. See [phone controls](remote.md#use-the-phone).

Point at a row for Done, Snooze and Star. Click the initials or Cmd-click a row to select it without opening it. Shift-click to select a range. Use the selection bar to act on several conversations at once.

Select a conversation to read it. Expand earlier quoted mail with the three dots. Forwards stay expanded. Move between messages to answer one in particular, or use its own Reply, Reply all or Forward button. Without a focused message, replies target the newest one.

Press `/` and type to search the cache. Local search matches word prefixes and understands `from:`, `to:`, `subject:`, `is:unread`, `is:starred`, `in:inbox` and `in:sent`. Both address operators search the local people field. Message text is searched for the newest 500 inbox conversations of each account and for every conversation you opened. Files that Mailview keeps ready follow the same limit in the inbox. For other cached mail, local search covers the subject, the people and Gmail's preview line. For exact Gmail behavior, older mail or operators such as `before:` and `has:attachment`, press Enter to include Gmail results. Remove an operator by closing its chip. Focus an empty search box for the last eight submitted searches.

Press `p` for the person panel. It shows recent conversations and lets you mark someone as a VIP. To show a Markdown note, set **Settings → People notes → Notes folder** (`vaultPeople`). There is no default folder. Mailview looks for the address in the note or a full name matching its title. It can show `summary`, `company` and `role` from the note's front matter. [Connected agents](agents.md) can also read these details.

## Keyboard shortcuts

Use Ctrl for Cmd on Linux. Uppercase letters mean Shift. Press letters in sequence for combinations such as `g i`. After `g` you have 2.5 seconds. A wrong second key does nothing. A few overlapping actions, including mute, stay suppressed briefly to prevent accidental changes.

### Navigation and search

| Keys | Action |
| --- | --- |
| `?` or `Cmd+/` | Search shortcuts by key or action |
| `Cmd+\` | Toggle the sidebar |
| `Cmd+K` outside the composer, `Cmd+Shift+P` including in the composer | Open commands. Type to filter, use arrows and Enter to run |
| `Cmd+,` | Settings |
| `Cmd++` `Cmd+-` `Cmd+0` | Text and content larger, smaller, actual size (also in the **View** menu; the app only, a browser has its own) |
| `Cmd+1`, `Cmd+2`, `Cmd+3` or `g m`, `g y`, `g c` | Mail, calendar, chats |
| `g i`, `g s`, `g t` | Inbox, starred, sent |
| `g d`, `g e`, `g a` | Drafts, done, all mail |
| `g h`, `g l`, `g w` | Snoozed, send later, waiting for reply |
| `Tab`, `Shift+Tab` | Next or previous inbox when no field or control has focus |
| `0`, `1`–`9` | All accounts, or an individual inbox by position |
| `j` or `↓`, `k` or `↑` | Next or previous conversation |
| `Enter`, `o` | Open. Enter again in an open conversation replies to all |
| `Esc` | Close the top layer, clear selection, go back or leave search |
| `/`, then `↓` or `Enter` | Focus search, then move to the first result or include Gmail |
| `Space`, `Shift+Space` | Scroll the conversation down or up |
| `n` or `]`, `N` or `[` | Focus the next or previous message |
| `p`, `y`, `Shift+S` | Person panel, agenda, sorter |
| `v` | Preview a PDF or picture. Esc closes it |
| `D` | Toggle light or dark mail in Night. In preview, `d` or `D` toggles dark pages |
| `i` | Load remote images for this conversation |

### Keys from Apple Mail

In the Mac app only: in a browser the `Cmd` keys belong to the browser. `Delete`, `Home`, `End`, `Page Down` and `Page Up` work there too.

| Keys | Action |
| --- | --- |
| `Cmd+N` | New message, event or chat |
| `Cmd+R`, `Shift+Cmd+R`, `Shift+Cmd+F` | Reply, reply all, forward |
| `Cmd+F` | Search |
| `Shift+Cmd+N` | Check for new mail |
| `Ctrl+Cmd+A`, `Delete` or `Cmd+Delete` | Archive, Trash. After `Cmd+A` Mailview asks first |
| `Shift+Cmd+U`, `Shift+Cmd+L` | Read or unread, star |
| `Cmd+Z`, `Cmd+A` | Undo the last change, select all conversations. In a text field they work on the text |
| `Home` or `Cmd+↑`, `End` or `Cmd+↓` | First, last conversation. In an open one: its start, its end |
| `Page Down`, `Page Up` | Scroll the conversation |
| `Cmd+S`, `Shift+Cmd+A` | In a draft: save now, attach files |
| `Shift+Cmd+7`, `8`, `9` | In a draft: numbered list, bullets, quote |

### Mail actions

| Keys | Action |
| --- | --- |
| `c`, `r`, `a`, `f` | Compose, reply, reply all, forward. `R`, `A`, `F` also work for the last three |
| `q` | Focus quick reply. Cmd+Enter sends, Esc leaves the field |
| `e`, `Shift+E` | Done (archive), not done (return to inbox or unsnooze) |
| `#` | Trash. In Drafts, delete the draft. In Send later, cancel the send |
| `Enter` in Drafts or Send later | Edit the selected message |
| `s`, `u` or `U` | Toggle star, toggle read status |
| `x`, Cmd-click or Ctrl-click | Toggle selection of a row |
| `Shift+↓`, `Shift+↑`, `J`, `K` | Extend selection while moving |
| `Cmd+A` | Select the list. Use `e`, `#`, `s` or `u` to act on selected rows |
| `z` or `Z` | Undo. A pending send takes priority |
| `h` or `H` | Snooze. Choose a numbered preset or type a time |
| `l` or `L` | Toggle labels. Type a new name and press Enter to create it |
| `m` | Mute the conversation |
| `w` | Cycle Watch, Silence and Default notifications |
| `b b` or `Cmd+B` twice | Block the sender |
| `Cmd+U` | Review how to unsubscribe |
| `Shift+C` | New calendar event |

### Writing and pickers

| Keys | Action |
| --- | --- |
| `Cmd+B`, `Cmd+I`, `Cmd+U`, `Cmd+K` in the body | Bold, italic, underline, link selected text |
| `Cmd+.` | Show spelling or grammar suggestions at the caret. Pick a numbered suggestion with `1`–`5` |
| `Cmd+Enter`, `Cmd+Shift+Enter` | Send, send later |
| `Esc` in the composer | Save and close, after closing any open picker |
| `↑`, `↓`, `Enter` | Move and choose in lists of commands, labels, times or address suggestions |
| `Tab` in address suggestions | Accept the selected address |
| Number shown beside a time | Choose that preset when the time field is empty |
| `Enter` in the Sorter instruction box | Preview a rule. Shift+Enter adds a line |
| `←`, `→` on a Sorter tab | Switch tabs |

### Calendar and chats

| Context | Keys | Action |
| --- | --- | --- |
| Calendar | `j`, `→` or `n`; `k`, `←` or `p` | Next or previous period |
| Calendar | `t`, `r` | Today, refresh |
| Calendar | `d`, `3`, `w`, `m` | Day, three days, week, month |
| Calendar | `c` or `C`, `e` | New event, edit the open event if allowed |
| Event form | `Cmd+Enter`, `Esc` | Submit or close |
| Chats | `j` or `↓`, `k` or `↑`, `/` | Next, previous, filter |
| Chats | `c`, `r`, `u` | New chat, reply, toggle read status |
| Chats | `s`, `m`, `l` | Star, mute, choose a group |
| Chat text | `Enter`, `Shift+Enter` | Send on desktop, new line. On touch screens use Send or Cmd+Enter |
| Chat text or picture | `Esc` | Leave the reply field or close the picture |

## Organize and undo

**Done** removes the inbox label. **Trash** moves mail to Gmail's trash. Press `z` or use **Undo** in the list header. Its tooltip names the action. Repeat to undo earlier actions, up to 20 within ten minutes. This history is not a way to recall delivered mail.

**Snooze** removes a conversation from the inbox and adds `Mailview/Snoozed`. Pick a preset, choose **Pick a date** or enter `3h`, `fri 2pm`, `nov 20` or `2027-12-01 14:00`. Mailview returns it when due. Choose **Remind me if no reply** while composing to bring it back with a notice if no one answers.

**Waiting** (`g w`) shows mail where you wrote last, even without a reminder. It starts after three days without an answer and looks back 21 days by default. Change the delay under **Settings → Mail → Waiting**.

**Mute** uses `Mailview/Muted` to keep later replies out of the inbox. **Block** moves the conversation and future mail from that sender to trash when Mailview syncs. It is a local rule, not a Gmail filter. Remove a block in Settings. **Unsubscribe** shows the site or the full email before you confirm. If that method fails, Mailview asks before trying another. You have five seconds to undo an email. A successful request marks the conversation Done. Undoing Done does not resubscribe you. If a page opens, finish there and mark Done yourself.

**Splits** are shortcuts to Gmail labels present in the selected inbox. The defaults are Receipts, Notifications, News, Marketing and Social. Under **Settings → Mail → Splits**, enter comma-separated label names. Clear the field to restore the defaults.

## Write and send

Choose the From address before sending. Replies and forwards use the receiving account and try to match the address that received the message, otherwise its default. The From name comes from Gmail's send-as settings, then `displayName`, then names found in mail headers. `displayName` accepts one string or an address-to-name map.

- To, Cc and Bcc suggest people from your mail, favoring people you write to. Open the recipient summary to change the addresses. Use **Cc Bcc** to show the copy fields.
- Open **Formatting** for bold, italic, underline, lists, quotes and clear formatting. Use `Cmd+K` to insert a link. Pasted Markdown can become headings, emphasis, strikeout, code, links, nested lists, tasks, quotes, rules and code blocks. Other text pastes as plain text.
- Attach files with the button or drag and drop. Pasting a picture attaches it. Allow up to 25 MB in total. Large messages use Gmail's upload endpoint.
- Harper checks American English spelling and grammar offline. Click a mark or press `Cmd+.`. Ignore applies to this draft. Add to dictionary persists. The system checker is off in the body while Harper is on. Underlines are not sent.
- Quick reply (`q`) uses the signature, quote and five-second undo window. Check the recipients and choose **Reply** or **Reply all**. **Open in composer** keeps your text. The clip opens the composer to attach files.
- Open **Send options** beside Send for **Send later** and **Remind me if no reply**. On a phone, use **More** for those options, **Insert link** and **Discard draft**.

### Drafts and signatures

Mailview saves a draft to Gmail about two seconds after editing and on Esc. If the last save fails, the composer stays open with **Retry**. If Gmail does not answer for 20 seconds, you can close without waiting; your text opens again if the save fails. After a send, Mailview deletes the draft only if nobody changed it since. A newer version stays in Drafts. If a draft was changed elsewhere while you had it open, your text is saved as a new draft and the other version stays. Discard deletes the draft; `z` brings it back. Open Drafts with `g d`, or use Edit and Delete draft inside the conversation.

If you change From to another account, the draft in the first account stays there and Mailview tells you. If the draft was sent or discarded on another device, Mailview asks before it makes a new message from your text.

Mailview keeps files on drafts made elsewhere. It separates a trailing quote from your text when possible and keeps it below your signature. Interleaved answers may stay in the editor. Pictures in quoted replies and forwards stay inline. Other inline pictures from an imported draft can appear as files.

Gmail's API supplies one signature per send-as address, not its separate reply setting. Mailview uses that signature when one is missing. To override it for replies and forwards, choose **Settings → Mail → Reply signature**, select the address, enter HTML and choose **Save signature**. Leave it empty to use Gmail's signature. The core caches send-as details for ten minutes.

### Offline changes and delivery

Archive, trash, star and label changes can wait locally for Gmail. **Offline. Changes wait.** means they have not all reached Google. The local cache is partial. Opening uncached mail or saving a Gmail draft may still need a connection.

1. **Send** saves the message to the desktop queue before showing **Undo**. Press `z` or choose Undo within five seconds. On a phone wait for Undo before locking the screen.
2. **Send later** holds mail on the computer, not in Gmail's scheduled folder. See [which computer sends](remote.md#send-later-on-a-linked-mac).
3. If offline, Mailview retries about once a minute. If Gmail asks it to slow down, it checks Sent and tries again after a minute. Other immediate-send errors wait for you in Send later. Scheduled sends retry other errors five minutes apart, up to six attempts. A held message stays there until you edit or cancel it.
4. If Gmail's answer is lost after the message left, Mailview never sends it again by itself. It looks in Sent several times over six hours and closes the entry when it finds the message. After 90 seconds without proof it says **Gmail did not confirm this mail. Check Sent before you send it again.** Sending again always asks first.
5. Two Macs that send the same draft in the same instant can still both send it. Gmail offers no lock for this.

Your last archive, star or label wins when Gmail is back, unless someone changed that label on another device after you did. Trash is stricter: if new mail arrived in the conversation, or someone moved it, Mailview leaves it where it is and tells you. An account that cannot sign in does not hold back the others.

Snoozes, reminders and scheduled sends need the computer awake and Mailview running. Missed items resume on startup. On macOS closing the window, Quit and Cmd+Q hide the app. Reopen from the dock or run `mailview`. Use **Stop Mailview completely** in the app menu to exit. With Launch at login enabled, the macOS login agent restarts a crashed process, not one stopped deliberately.

### Scheduled mail

Open **Send later** in the sidebar, press `g l` or search Commands for **Scheduled mail**. Select a message to see its sender, recipients, time, preview and any delivery error.

- **Edit** (`Enter`) takes it off the schedule. After editing, send now or choose a new time.
- **Change time** takes it off the schedule and opens the time picker.
- **Cancel send** (`#`) removes it from the queue. Undo won't schedule it again if the time has passed.

## Pictures, attachments and links

In Night, plain messages use light text on a dark background. Mail with its own colors or images can stay on white. Use `D` for the conversation or choose **Settings → Appearance → Mail in Night → Always light**.

Remote images can tell the sender you opened a message. They are hidden by default. Choose **Show once** or always allow a sender. Remove exceptions under **Settings → Reading → Allowed senders**. Inline `cid:` pictures come from the same message. PNG, JPEG, GIF, WebP and supported HEIC files show thumbnails as they scroll into view. Files over 10 MB stay buttons.

Click a picture or PDF to preview it. Option-click (Alt-click) saves instead. Use **Save all** for several attachments. The viewer offers dark pages, opening in the system viewer and saving. PDFs use bundled PDF.js.

Links open in your default browser, including modified and middle clicks. For an unfamiliar sender, Mailview shows the destination and warns if the displayed site differs. Choosing Open remembers that sender. Still check links: a From address is not proof of identity.

## Sorting

Choose **one** desktop to sort incoming mail. In **Settings → Sorting** turn on both **Sorting** and **Sort on this Mac** (`sort.enabled` and `sortHost`). Choose **Rules** and **Model** per account. Leave **Model** off to use only rules. For mail already in the inbox, choose **Sort inbox now**. Review the preview before choosing **Apply changes**.

Rules run first. The sorter skips starred mail, VIP senders, drafts, sent mail and conversations with user labels. It can add a `Mailview/` label and optionally archive. It cannot trash, delete, send, block or mark spam. **Needs you** stays in the inbox under `Mailview/Needs you`.

For optional model sorting, install and configure the selected pi or Claude CLI on the host. Set **Model ID** to `provider/model` for pi or a model name for Claude. The model can receive thread IDs, sender, subject, date, Gmail category, unread and unsubscribe flags, and whether you have written to the sender. It does not receive message bodies. A preview can still call the model.

Open **Sorter** with `Shift+S`, the list toolbar or Commands. It shares the side panel with the person panel and Agenda. On a phone open **Sorter** from the menu. A linked Mac or phone can request changes through the host.

- **Activity** shows recent runs, labels, rules and model confidence. Click a row to read the conversation. **Put back** restores one conversation and removes the label added by that run. **Undo run** restores a batch. Settings has **Undo last sort**. `z` also undoes a recent automatic sort when offered. To preview a new run here, choose **Sort inbox now**, then **Apply** to accept it.
- **Needs you** shows mail waiting in the inbox. Choose **Open as a list** to work through it.
- **Rules** shows the order. The first match wins. Keep rules come before archive rules. Use a rule's menu → **Remove** → **Remove rule** to stop using it without moving old mail.

Under **Tell the Sorter what to do**, try “Keep receipts from orders@example.org in the inbox.” Choose **Preview rule**. The model receives your instruction, account addresses, labels and a few matching sender addresses. Mailview checks the rule's fields, label and archive choice. Review the match count and up to ten examples. Choose **Add for new mail** or **Add and apply to inbox now**. Invalid replies change nothing.

To keep receipts for selected accounts, set `sort.keepReceiptsFor` to a list of addresses. It defaults to an empty list. An invalid list keeps receipts in all inboxes until you correct it. This is independent of attachment retention.

## Calendar

Enable Google Calendar API in the [sign-in project](../README.md#set-up-google-sign-in). In **Settings → Accounts** choose **Turn on** beside Calendar for each account missing `calendar.events`. Sign in again and allow calendar access. You can still use mail without it.

Choose **Agenda** in the sidebar or press `y` in mail. See **Today**, **3 days** or **7 days** beside your conversation. Open an event or create one without leaving mail.

Use `g y` for the full calendar. Filter by account. A desktop starts in week view, a phone in three days. Each remembers its view. Click an event to see details, join a Google Meet or answer Yes, Maybe or No.

- Start a new event with `Shift+C` in mail. Click an empty time for one hour or drag across the grid in 15-minute steps. On a phone press and hold before dragging. Set the account, time, guests, location and notes. Meet starts on by default. Check conflicts across accounts before sending invites.
- Organizers can edit or delete. Guests can edit if allowed, or decline instead of deleting. Changes to a repeating event affect one occurrence. HTML notes stay read-only. With guests, choose whether to notify them each time. There is no default.
- An invite in mail shows calendar status, your response and conflicts. Answering updates Google Calendar when possible. If the event isn't there or the account lacks calendar access, **Mailview can send an iCalendar response by email** to the organizer.

## Chats

Use `g c` for spaces, channels and direct messages across accounts. Filter by source, unread status or group. Opening a chat with read access enabled marks it read with the service. **Mark all read** acts on the filtered list. Stars, muted chats and groups are local to Mailview. Starred chats come first. Muted chats have their own filter.

Use **New chat** for one person or a group. Search by name or address. In a space or channel, choose **Reply in thread** on a message. Clear the thread selection to send a new message instead. The desktop caches the chat list with previews. Full conversation history is fetched on opening, not kept as a local archive.

### Google Chat

1. In the same Google Cloud project as the desktop client, enable **Google Chat API** and **People API**. The first part of the client ID identifies the project number.
2. Under **Google Chat API → Configuration**, enter an app name, avatar URL and description. Save even if you only plan to read.
3. In **Settings → Accounts**, choose **Turn on** beside Google Chat for each account. Review the permissions for spaces, memberships, messages, directory lookup and read state. Allow all requested Chat permissions for replies and new chats. If the account says **Read only**, use **Turn on** there to request the extra permissions.

Click an image for a larger view. The Chat API supplies thumbnails up to 10 MB and the large view up to 25 MB. Mailview does not cache these pictures on disk. Other linked files open in a browser through Drive or Chat.

### Slack

Connect once per workspace. The app acts as you, not as a bot.

1. At [Slack apps](https://api.slack.com/apps) choose **Create New App → From a manifest** and select the workspace.
2. Paste [the manifest](slack-manifest.yml). Review the user permissions and create the app.
3. Choose **Install App → Install to Workspace → Allow**. Your workspace may require admin approval.
4. Copy the **User OAuth Token**, not the client secret or a bot token. Paste it directly into **Settings → Slack** and choose **Connect**. Do not save it in a file, chat or issue. Mailview checks it with `auth.test` and stores it in the system keyring.

Slack files show names only. If Slack stops accepting the token, reinstall the app and connect with the new token. **Disconnect** removes the local token and cached list. To revoke access at Slack, also remove the app under Manage apps.

## Settings and notifications

Open **Settings** at the bottom of the sidebar or press `Cmd+,`.

- **Appearance**: Night (default), Light or System, a preset or custom background, and Comfortable or Compact density. **Account color** changes the first account marker and calendar color.
- **Reading**: hide or load remote images, manage allowed senders and switch spelling and grammar checks on or off.
- **Mail**: set the Waiting delay, splits, hidden accounts, blocked senders and reply signatures.
- **Notifications**: choose VIPs only (default), All new mail or Off. Add VIPs and set **Launch at login** here.
- **Accounts**: add or remove Google accounts and grant Calendar or Chat access.
- **Sorting**, **People notes** and **Slack**: set up rules, a notes folder and workspaces.
- **Devices** and **Agents**: manage [paired devices](remote.md) or copy the [MCP command](agents.md#connect-an-mcp-client).

The dock badge counts unread inbox conversations. Accounts hidden from All inboxes stay searchable and keep their own inbox. They don't count toward the badge. Their default notifications are limited to VIPs. Notifications may show the sender, subject and part of the message.

The bell or `w` sets a conversation's notifications. **Watch** includes non-VIPs. **Silence** suppresses even VIP alerts but leaves mail in the inbox. **Default** follows Settings. Block, mute and global Off take priority. Watch and Silence survive restarts and show a bell in the list.

## Advanced settings

Merge the keys you need into `~/.config/mailview/config.json`. Keep your `clientId` and existing settings. Restart after manual edits. This example shows a shorter reply signature, receipt handling and longer attachment retention for one account:

```json
{
  "displayName": { "robin@example.org": "Robin Vale" },
  "replySignatures": { "robin@example.org": "<div>Robin</div>" },
  "sort": { "keepReceiptsFor": ["robin@example.org"] },
  "attachmentCache": {
    "maxGB": 5,
    "keepDays": 30,
    "keepDaysByAccount": { "robin@example.org": 180 },
    "maxFileMB": 25
  }
}
```

`waitingDays` sets the no-reply threshold and `waitingMaxDays` the lookback. `backfillPages` controls older mail indexing (default 10 pages). `quotaPerMinute` sets the [Gmail budget](architecture.md#sync-and-quota) per account (default 2,000). `splits`, `vip`, `blocked` and `hideFromAll` take lists. `notify` accepts `vip`, `all` or `off`.

### Attachment cache

By default an unlinked desktop with `sortHost` unset or true prefetches inbox files. `attachmentCache.enabled` overrides this. Set it to false to stop prefetching. A positive `keepDaysByAccount` entry also includes recent mail outside the inbox for that address. The default map is empty.

Prefetch skips spam, trash, promotions, social mail, inline images under 200 KB and files over `maxFileMB`. It downloads up to three files at once, respects quota waits and stops after three counted failures. Files whose threads disappear are dropped. Outside the inbox, age is measured from the thread date, not the day it was archived. The default is 30 days. The size cap is 5 GiB (`maxGB` uses units of 1024³ bytes). Least recently used files go first. Eviction does not remove anything from Gmail.

## Where data lives

| Data | Location |
| --- | --- |
| Accounts and options on both systems | `~/.config/mailview/accounts.json` and `~/.config/mailview/config.json` |
| macOS app data | `~/Library/Application Support/com.dawsonschrader.mailview/` |
| Linux app data | `~/.local/share/com.dawsonschrader.mailview/` or `com.dawsonschrader.mailview/` under `XDG_DATA_HOME` |
| Secrets | macOS Keychain or Linux Secret Service, service `mailview`: `client-secret`, `refresh:<email>`, `slack:<team id>` and `remote-device` for a linked Mac |
| Prefetched files | `~/Library/Caches/Mailview/attachments/` (files `0600`, directories `0700`) |
| Saved mail files | `~/Downloads/Mailview/<account>/` by default for the attachment tool |
| Sort logs | `~/.local/state/mailview/sort/` |
| Linux login entry | `~/.config/autostart/mailview.desktop` or `autostart/mailview.desktop` under `XDG_CONFIG_HOME` |

In the app data folder, `cache.db` (mode `0600`) contains mail, search data, chat previews, snoozes, reminders, notification choices and queued work. `words.txt` holds dictionary additions, `devices.json` records pairings and `mcp.sock` is the local control socket. Display preferences, allowed senders and recent searches can persist in the web view or browser.

The `MAILVIEW_CLIENT_ID` environment variable overrides `clientId`. On macOS the app sees it only when you start its program from that shell: the installer and agent connections open the app with a clean environment. Both use the keyring secret above. If neither ID is set, Mailview can use an existing `gog` external desktop client. Its ID comes from `credentials-external.json` under `~/Library/Application Support/gogcli/` on macOS or `~/.config/gogcli/` on Linux, with the secret in the keyring under `gogcli` / `client/external/client-secret`.

The Gmail permission `gmail.modify` allows reading, sending, labeling, archiving and trashing messages, not permanently deleting ordinary messages. Discarding a draft is different: Gmail deletes it. Use the account removal control to clear that account's sign-in and cached mail on this computer. Resolve queued sends first. This does not delete the Gmail account or files you saved independently.

**Do not delete `cache.db` as routine troubleshooting.** It contains unsent messages and pending changes as well as cached mail. Protect the folder and backups with disk encryption. See [Security](../SECURITY.md).
