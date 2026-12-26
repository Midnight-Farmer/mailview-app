# Mailview demo

Use Node.js 22 and pnpm 10. From the repository root:

```sh
pnpm -C web install && pnpm -C web build
node web/demo/serve.mjs
```

Open `http://127.0.0.1:8790/`. No account, delivery or real device pairing. Use made-up data only. Reload to reset. Ctrl+C stops the server.

Use `--port 8800` to change ports. The server and screenshot tour accept `--ui dir` for another UI tree, including its built React bundle.

## Try a screen

Try `?theme=light&density=compact&accounts=1`. Defaults: `night`, `comfortable`, three accounts.

- `?fresh=setup` opens Google client setup. `?fresh=1` opens the account welcome screen. Never enter real credentials.
- `?remote=1` simulates a paired browser. Narrow the window to phone width. Tap the title to change inboxes. Swipe right for Done or left for Snooze.
- Try `?empty=1`, `?slow=1` (600 ms), `?offline=1`, `?fail=list` (or another command), `?chats=empty` or `?chats=off`.
- Search for `from:tavi in:inbox`. In the Sorter, try “archive mail from tavi@example.org” and choose **Preview rule**.
- Press `g l` for scheduled mail or `y` for Agenda. Press `?` to search [shortcuts](../../docs/guide.md#keyboard-shortcuts).

## Screenshot tour

Run `node web/proof/tour.mjs --out /tmp/mailview-tour` for all scenes. Set `MAILVIEW_CHROME` to a Chrome for Testing executable if needed.
Try `--only inbox,reply,thread-photos --themes night,light --sizes desktop,phone --port 8791`. Other sizes: `wide`, `small`, `phone-small` and `zoom` (selected scenes only).
Each scene produces a PNG. See `report.json` for page errors, overflow, clipped text, small targets, missing names and contrast. Unreachable scenes and audit failures exit 1.

## Demo commands

- Account and settings: `google_client_status set_google_client get_accounts add_account remove_account get_settings set_settings splits pending_ops sync_now remote_status remote_pair remote_unpair mcp_command`
- Mail: `list search_local thread prefetch_threads modify snooze unsnooze mute list_labels create_label block unblock unsubscribe thread_notify_list set_thread_notify person toggle_vip open_link attachment_data save_attachment open_attachment`
- Writing: `suggest send_as save_draft open_draft delete_draft delete_drafts restore_drafts send schedule_send list_scheduled cancel_scheduled send_status check_text grammar_ignore_word`
- Sorter: `sorter_state sorter_propose sorter_add_rule sorter_remove_rule sorter_put_back sort_note_archive sort_add_rule sort_preview sort_apply sort_undo`
- Calendar: `calendar_status list_events create_event update_event delete_event invite_context rsvp_state rsvp rsvp_event`
- Chats: `chat_status chat_list chat_messages chat_media chat_people chat_send chat_read chat_mark chat_group chat_refresh chat_start slack_connect slack_disconnect`
