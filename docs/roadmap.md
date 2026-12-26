# Roadmap

These are open questions and planned work, not release dates.

## Next

- Keep the phone host available after a full restart, before anyone signs in. [Standby](remote.md#keep-phone-mail-on-after-logout) covers logout.
- Make it clearer when replies use the new-message signature. Gmail's API doesn't expose the separate reply default.

## In progress

- Check attachment saves and cache retention across the sync host and a paired Mac. Saves must stay on the requesting computer.
- Measure memory use and scrolling in a large mailbox alongside startup time and list updates.

## Later

- Preserve pictures inline when editing drafts created elsewhere, instead of keeping them as files.
- After a long time offline, reconcile the entire inbox in small batches without holding up other accounts.
- Make every control reachable by keyboard and usable with VoiceOver.
- Check whether measuring mail frames from zero avoids blank space after a resize.
- Add signed builds and an update feed for the Tauri updater.
- Clean up Clippy warnings and make them fail CI.
- Explore an opt-in, scheduled check of live integrations on dedicated accounts, with failure notices. Keep it separate from pull requests and never send automatically.
- Add a local error log and a way to report a problem without including mail text.
