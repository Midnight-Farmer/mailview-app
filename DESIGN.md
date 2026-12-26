---
name: Mailview
description: A calm desk for a lot of mail
colors:
  night-paper: "#1E1D1B"
  night-raised: "#262420"
  night-hover: "#2A2824"
  night-line: "#3A3835"
  night-ink: "#EDE9E0"
  night-soft-ink: "#A5A096"
  day-paper: "#F6F4EE"
  day-raised: "#FBFAF6"
  day-hover: "#EFEADF"
  day-line: "#DAD5CA"
  day-ink: "#232220"
  day-soft-ink: "#5E5B55"
  red-night: "#D0473B"
  red-day: "#A3241C"
typography:
  title:
    fontFamily: "EB Garamond, Georgia, serif"
    fontSize: "26px"
    fontWeight: 500
    lineHeight: 1.15
    letterSpacing: "-0.01em"
  body:
    fontFamily: "Source Sans 3, Helvetica Neue, Arial, sans-serif"
    fontSize: "14px"
    fontWeight: 400
    lineHeight: 1.5
  sheet:
    fontFamily: "Source Sans 3, Helvetica Neue, Arial, sans-serif"
    fontSize: "16px"
    fontWeight: 600
    lineHeight: 1.3
  small:
    fontFamily: "Source Sans 3, Helvetica Neue, Arial, sans-serif"
    fontSize: "13px"
    fontWeight: 400
    lineHeight: 1.4
  label:
    fontFamily: "Source Sans 3, Helvetica Neue, Arial, sans-serif"
    fontSize: "12px"
    fontWeight: 600
    lineHeight: 1.4
  data:
    fontFamily: "JetBrains Mono, SF Mono, Menlo, monospace"
    fontSize: "11px"
    fontWeight: 400
rounded:
  none: "0"
spacing:
  xs: "4px"
  sm: "8px"
  md: "12px"
  lg: "20px"
  xl: "32px"
---

# Design system: Mailview

## Overview

**North star: a calm desk.** Good paper, clear type, one thing in front of you. The mail is the
loudest thing on the screen. Controls wait at the edge, have names, and are always in the same place.

Mailview is a tool people keep open all day. It must be fast to scan, obvious on the first day, and
quick by keyboard on the hundredth. A new person must find Done, Snooze, Reply and Compose without
reading a manual.

- Warm paper and ink, in Night and Light. One red, for the one main action.
- Serif for the subject of the open conversation and the app name. Nothing else.
- Space and type make groups. A line separates; a box only holds something you can edit or pick up.
- Square corners. That is the signature: paper, not plastic.

## Colors

Tokens live in `ui/app.css`. Use tokens, never a raw color in a screen file.

| Token | Use |
|---|---|
| `--bg` | Reader and list |
| `--side` | Sidebar: one step away from `--bg` |
| `--raised` | Menus, sheets, dialogs, the composer |
| `--hover` | Pointer over a row or a quiet button |
| `--selected` | The open row, the current view |
| `--fg`, `--muted-fg` | Text, secondary text. Both pass 4.5:1 on every surface above |
| `--border`, `--input` | Hairline between panes and rows; edge of a field |
| `--red`, `--on-red` | The main action. One per screen: Compose, or Send when a composer is open |
| `--danger`, `--warn`, `--ok` | State, always with a word or an icon |

Account colors mark accounts only. They never carry meaning alone: the account name is in the
title or beside the mark.

## Typography

- Source Sans 3 for everything in the interface and for plain mail.
- EB Garamond for the app name (18 px) and the conversation subject (26 px; 22 px on a phone).
- JetBrains Mono for data that lines up: times, counts, keys, codes. Not for labels or headings.
- Labels and section heads: 12 px, weight 600, `--muted-fg`, sentence case, no letter spacing.
- Sizes: 11 (data), 12 (labels, hints), 13 (secondary), 14 (body), 16 (sheet titles, phone body), 26 (subject).
- Weight carries unread. Read mail is 400; unread sender and subject are 600.
- A line of mail text is at most 72 characters: the reading column stops at 760 px, centered in wide windows.

## Layout

**Desktop, 1100 px and up:** sidebar 224 px, list 340–420 px, reader. No second icon strip and no status bar.

**800–1099 px:** the sidebar is a 56 px rail of the same items, icons with tips. A button opens it in full over the list.

**Phone, under 761 px:** one pane at a time. Title bar at the top, tab bar at the bottom (Mail, Calendar, Chats).
In Mail, Compose has a red 56 px slot at the right end of the tab bar so no message is covered.
An open conversation has its actions at the bottom.

Spacing steps: 4, 8, 12, 20, 32. Row height on desktop: 64 px comfortable, 48 px compact. Icon buttons are 32 px on
desktop and 44 px on touch screens. Text buttons are 32 px high, 44 px on touch.

Panels on the right (person, agenda, Sorter) share one width (340 px), one head (title left, close right) and one place.
Only one is open at a time.

## Elevation & Depth

Flat. The sidebar, the list and the reader differ by tone and one hairline.
Only things that float have a shadow: menus, dialogs, sheets, the toast. One shadow token, `--shadow`, soft and offset.
The scrim is `--scrim`. No blur, no glow.

## Shapes

Radius 0 everywhere, avatars too. Round is reserved for the unread dot, the calendar's now-marker and spinners.
Icons are Lucide paths, 1.75 stroke, 16 px (18 px in the sidebar, 22 px in the phone bars). No emoji and no typed glyphs
(`↻`, `×`, `★`, `•••`, `!`, `✓`) as icons: use a drawn symbol from the sprite in `index.html`.

## Components

- **Buttons.** `.btn.primary` red, one per screen. `.btn` hairline edge, for a second choice. `.btn.quiet` no edge, hover fill:
  the default for toolbars. `.icon-btn` square, always with `aria-label` and a tip. Hover, focus, active, disabled and busy
  states exist for each. Verbs name the result: "Send", "Archive 3", not "OK".
- **Tips.** `data-tip="Snooze" data-key="h"` on any control gives one shared tooltip with the shortcut, after 400 ms, and on
  keyboard focus. Not on touch.
- **Fields.** `--input` edge, `--bg` fill, focus is a 2 px ink ring. The label is above or left, never only a placeholder.
- **Rows.** Sender, time; subject; snippet. One hairline between rows. Unread: weight and a round dot. Selected: `--selected`.
  Row actions appear at the right on hover and on keyboard focus, in place of the time.
- **Menus and popovers.** `.menu`: raised, shadow, 32 px items (44 on touch), icon, name, key at the right. Arrow keys, type-ahead
  for long lists, Esc closes and returns focus.
- **Sheets.** On a phone every menu, picker and panel is a bottom sheet: grab bar, title, Close, drag down to dismiss.
- **Dialogs.** Only for a task that must finish or be left: settings, new event, a warning before a risky link.
- **Toast.** One place: bottom center, above the phone bar. Says what happened and offers Undo. Errors stay until closed and say what to do.
  `#announcements` reads it once to a screen reader. For news without a toast call `announce()`; do not add a second live region.
- **Focus.** A control that removes itself calls `returnFocus()`. The focus never falls to the page.
- **Loading.** Nothing for 150 ms, then skeleton lines in the real layout. Never a spinner in the middle of content.
- **Empty.** One line that says why it is empty, one that says what to do. Inbox zero is a reward, not an error.

## Motion

120 ms for hover and press, 180 ms for menus and toasts, 240 ms for sheets, panels and the phone's page change,
`cubic-bezier(.2,.8,.2,1)`. Movement shows where something came from or went: a done row slides away, the rows below close up.
No effect on load. Nothing blocks input. With reduced motion, everything is instant.

## Do's and Don'ts

- Do keep a control in the same place in every state, so the hand learns it.
- Do show the shortcut where the mouse goes. That is how people learn the keyboard.
- Do test with 1 account and with 6, with no mail, with a 9-message thread, and with a subject of 200 characters.
- Don't put a box around a box. Don't use a colored bar on one side of a card.
- Don't use wide-tracked capitals, monospace labels or gray text on a tinted surface.
- Don't add a second way to do the same thing on the same screen.
- Don't move the list or the reader when data arrives.
