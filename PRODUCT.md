# Mailview

Product facts that design and code must respect. How it looks is in [DESIGN.md](DESIGN.md).
Lines marked (assumed) come from the code and the brief, not from user research.

## Who it is for

- A person with several Gmail accounts who handles a lot of mail each day, mostly by keyboard, on a Mac.
- The same person on a phone, for a minute at a time: check, archive, snooze, a short reply.
- People who build from source and want mail that stays on their own computer. (assumed)

## The job

Get through the mail of every account in one place, quickly, and be sure that nothing is lost and nothing wrong is sent.

## What is different

- The whole mailbox view is local: a cache on this computer, so the list and an open mail do not wait for the network.
- No server and no telemetry. The phone talks to your own Mac over your own private network and stores no mail.
- Agents can read, sort and draft. They cannot send.

## Must stay true

- Nothing sends, deletes or invites without a person's click. Every archive, trash and send has an Undo.
- Mail content is hostile: it is shown in a sandboxed frame, scripts never run, remote images wait for permission.
- Every action works by keyboard, by mouse and by touch.
- Works with 1 account and with 6. Works with no network.

## Platform

Web interface in a Tauri window (macOS first, Linux too) and as an installed web page on iPhone and Android.

## Words

Conversation, message, inbox, account, Done (archive), Snooze, Send later, Waiting, Split, Sorter, People notes.
Plain, short sentences. Sentence case. Say what happened and what to do next.

## Accessibility

WCAG 2.2 AA: 4.5:1 text, visible focus, names on every control, 44 px touch targets, reduced motion respected.
