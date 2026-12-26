# Development

Run commands from the checkout root unless noted. For UI work, start with the demo. The native app uses the logged-in user's actual settings, keyring and cache. A pull request does not need a mail account.

## Build and run the demo

Use Node.js 22 and pnpm 10. The lockfile is in `web/`.

```sh
pnpm -C web install --frozen-lockfile
pnpm -C web build
node web/demo/serve.mjs
```

Open the printed URL, normally `http://127.0.0.1:8790/`. The server binds to loopback and substitutes the demo mail bridge for `ui/remote.js`. Use `--port 8791` to choose another port. Stop it with Ctrl+C. Use made-up data only.

Try `?fresh=setup` for Google client setup and `?fresh=1` for first sign-in. Never enter real credentials. The [demo guide](../web/demo/README.md) lists more cases, including empty inboxes, offline mode and failures.

Edit files under `ui/` and reload. After changes in `web/src/`, rebuild with `pnpm -C web build` and reload. Vite writes `ui/react/`. Do not edit or commit generated files. Without this bundle the composer cannot open.

## Build the desktop app

Install the [native prerequisites](../README.md#install-from-source), including stable Rust, the platform web view and a keyring. Tauri runs the web install and build before development and release builds.

```sh
npx --yes @tauri-apps/cli@2 dev
```

For a release build, use the command for your platform:

```sh
# macOS: build the app without installing
npx --yes @tauri-apps/cli@2 build --bundles app

# Linux: build a Debian package
npx --yes @tauri-apps/cli@2 build --bundles deb
```

Outputs go under `src-tauri/target/release/bundle/`. On Linux, `rpm` and `appimage` are other Tauri bundle targets. Install the packaging tools for your distribution first. To build just the executable, use `npx --yes @tauri-apps/cli@2 build --no-bundle`.

On macOS `zsh scripts/install.sh` builds, backs up the old app and starts the replacement. `NO_BUILD=1 zsh scripts/install.sh` uses the last bundle. Stop active work first. The installer stops the running process because ordinary Quit only hides it. Replacing the app does not transfer sign-ins or mail. The [command wrapper](agents.md#use-the-terminal) runs the same installer with `mailview build`. It pauses [standby](remote.md#keep-phone-mail-on-after-logout) and restarts it with the new binary if supported.

## Local checks

Build the web bundle first. These checks do not require Google, Slack or a running Mailview instance:

```sh
pnpm -C web typecheck
pnpm -C web test
node --test tests/*.test.mjs
(cd src-tauri && cargo test)
(cd src-tauri && cargo clippy)
```

To check syntax for a plain ES module, use `node --input-type=module --check < ui/app.js`. For a classic script use `node --check ui/remote.js`. See the [CI workflow](../.github/workflows/ci.yml) for the Ubuntu packages and exact steps. Clippy is report-only there.

## Screen checks and screenshots

Use Chrome for Testing or Chromium. `npx playwright install chromium` installs a browser the proof scripts can find. Alternatively set `MAILVIEW_CHROME` to the executable of a test browser. Do not use your personal browser or profile.

```sh
node web/proof/tour.mjs --out dir
node web/proof/desktop.mjs
node web/proof/phone.mjs
node web/proof/phone-client.mjs
node web/proof/calendar-input.mjs
node web/proof/a11y.mjs
node web/proof/buttons.mjs
```

Replace `dir` with a screenshot output directory. The tour uses made-up mail and writes PNGs and `report.json`. It covers Night and Light, three desktop sizes, two phone sizes and selected scenes at zoom. To check just the inbox at two sizes, run `node web/proof/tour.mjs --out dir --only inbox --themes night --sizes desktop,phone`.

The desktop check covers the inbox, reader, search and other common actions, including blocking a newsletter image. The phone checks cover touch input and the browser bridge, including dropped answers and reconnects. The calendar check exercises pointer, touch and keyboard behavior with made-up events. Keep these fixtures independent of real accounts.

The accessibility check visits every scene on desktop and phone in both themes. It checks names, contrast, target sizes, headings and focus rings, then does a mail day by keyboard and by accessibility tree. It also checks reflow at 200% and 400% zoom, more contrast and forced colors. To check one scene, run `node web/proof/a11y.mjs --only labels --sizes phone --themes light`. On a slow machine set `MAILVIEW_PROOF_WAIT_MS`, the time to wait for one step (3500 ms by default).

The button walk reads every control from the code (`web/proof/controls.mjs`), presses each one on desktop and phone (and the sidebar at 900 px, where it is a drawer), and fails when a control did not run its own code or show its own effect. It also fails on a handler that it cannot follow. A control that the walk cannot press needs a reason in `web/proof/buttons-allow.mjs`. Add `--full` for the write checks (two fast presses, failed and lost answers, Undo) and the random walks, `--random --seed 7` to repeat one walk, or `--only composer,calendar --size phone` for some scenes.

For focused captures, `node web/proof/shots.mjs` serves fake mail on port 8750. Try `http://127.0.0.1:8750/?open=reply&theme=light`. Other choices include `open=composer`, `open=palette` and `theme=night`. Stop the standalone server before running captures on the same port.

```sh
node web/proof/shots.mjs --capture dir
node web/proof/shots.mjs --capture dir --cal
node web/proof/shots.mjs --img-capture dir --img-themes night,light
```

`--capture` checks that the composer, reply and palette load at 1280 × 800 and 390 × 844 in Night, Light and Night with Clay. Use `--prefix` to distinguish runs or `--ui` to select another built UI directory. Picture scenes include a `cid:` image, mail files, the viewer and chat pictures. Filter with `--img-scenes`, or use `--chat-names` for names only. Other focused sets use `--sorter-capture`, `--notify-capture` and `--undo-capture` with an output directory.

## Add a screen

1. Read the [product notes](../PRODUCT.md), [design rules](../DESIGN.md) and [module map](architecture.md#screen-structure). Add markup in `ui/index.html` and behavior to the module that owns it. For a separate screen, follow `ui/calendar.js` or `ui/chats.js` and initialize it from `ui/app.js`.
2. Put screen rules in `ui/css/`. Link a new stylesheet from `ui/index.html`. Leave tokens, base elements, shared buttons and fields in `ui/app.css`. Check both themes, narrow desktop and touch layouts.
3. Reuse the shell for navigation and Back, and `ui/widgets.js` for menus, tips and sheets. Add shortcuts to the shared table in `ui/commands.js`, wire the keys and update the [guide](guide.md#keyboard-shortcuts). Check both Commands and shortcut help. Respect focused text fields and dialogs. Label controls and restore focus when closing a panel.
4. For a React piece, use Mailview's components in `web/src/`, mount through `web/src/main.tsx` and keep styles and portals inside the shadow root. Leave the editable mail body in its slot. Call existing actions through the bridge rather than building another state store.
5. Use existing commands and events. If a new core command is necessary, review its permissions separately for desktop, remote and MCP. Do not expose host paths or secrets, weaken the mail frame or add a send tool. Keep remote writes safe if an answer is lost.
6. Add a made-up scene to the demo and cover observable behavior with a focused check. Inspect the tour output and include relevant screenshots with the pull request.

## Live self-tests

**Never required for a pull request. Never run these in CI or as part of normal tests.** `mailview selftest '<json>'` talks to a running desktop app over its local socket. It is not an MCP tool. These checks can use real accounts and leave real changes. Do not publish their output.

For a manually authorized integration check on dedicated accounts, `mailview selftest '{"test":"calendar"}'` reads calendar access and event counts for the next seven days. `chat` checks access and conversation counts without returning message text. `signatures` checks send-as and reply signature information. `notify` posts a desktop notification.

| Check | Additional fields | Effect |
| --- | --- | --- |
| `queue` | `account`, `thread_id` | Stars and unstars a real thread through the offline queue |
| `drafts` | `account`, `thread_id` | Creates, deletes, restores and deletes a reply draft |
| `draftedit` | `account` | Saves, changes, reopens and deletes a draft |
| `draftfiles` | `account` | Exercises imported files. The optional `send` flag delivers real mail to that account. Leave it off |
| `inlineimages`, `messageid` | `account` | Use and delete real drafts to check inline pictures or the retry header |
| `send` | `from`, `to`, optional `files` | Delivers real mail between configured accounts |
| `event` | `from`, `to` | Creates a real invitation with Meet, answers Maybe and deletes the event |

The last two checks are live delivery operations, not simulations. Do not use them for contribution testing. See [contribution rules](../CONTRIBUTING.md).
