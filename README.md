# Mailview

Mailview is a local Gmail app that puts several accounts in one inbox so you can read, search and reply without switching tabs.

![Mailview](docs/screenshots/hero.png)

- See all your inboxes together or switch to one. Search the local cache as you type. Press Enter to search Gmail too.
- Work from the keyboard. Mark mail done, snooze it or preview what the Sorter would archive.
- Read cached mail offline. Changes wait for Gmail. Sends go through a queue with five seconds to undo.
- See your agenda beside mail, answer invitations and use Google Chat or Slack.
- Open the [phone web app](docs/remote.md#install-on-phone) over your own Tailscale network.
- Let an agent find mail and prepare drafts through [MCP](docs/agents.md). The tools cannot send.
- No Mailview cloud account, hosted backend or telemetry.

![Three phone screens showing Mailview on a small display](docs/screenshots/phone.png)

## Try it in a minute

Use Node.js 22 and pnpm 10. From the repository root:

```sh
pnpm -C web install && pnpm -C web build
node web/demo/serve.mjs
```

Open the printed URL. The [demo](web/demo/README.md) uses made-up mail. No account, Google setup or Rust needed. Try `j` to move, `e` to archive and `z` to undo. Reload to reset. Ctrl+C stops the server.

## Install from source

Install Git, [stable Rust with Cargo](https://rustup.rs/), Node.js 22 (including npm and npx) and pnpm 10. Tauri installs and builds the web UI first.

```sh
git clone https://github.com/Midnight-Farmer/mailview-app.git
cd mailview-app
```

**macOS:** Install the Xcode Command Line Tools with `xcode-select --install` if needed. Run `zsh scripts/install.sh`. It builds the app, backs up an existing copy in `~/.mailview-backup/`, installs to `~/Applications/Mailview.app` and starts it. Run it again to update.

**Linux:** Use a desktop session with an unlocked Secret Service keyring. On Ubuntu 24.04:

```sh
sudo apt update
sudo apt install build-essential pkg-config libwebkit2gtk-4.1-dev libgtk-3-dev \
  libsoup-3.0-dev libayatana-appindicator3-dev librsvg2-dev libssl-dev \
  libdbus-1-dev gnome-keyring libsecret-tools
npx --yes @tauri-apps/cli@2 build --bundles deb
sudo apt install ./src-tauri/target/release/bundle/deb/*.deb
```

For other distributions see [Tauri prerequisites](https://v2.tauri.app/start/prerequisites/) and [development](docs/development.md).

## Set up Google sign-in

Open Mailview on your computer. **Connect Mailview to Google** walks you through creating your own Google OAuth client. If Mailview already found a client, skip to step 6.

1. Follow the link to [Google Cloud Console](https://console.cloud.google.com/). Create or select a project.
2. In **APIs & Services → Library**, enable **Gmail API**. For events enable **Google Calendar API**. For [Google Chat](docs/guide.md#google-chat) enable **Google Chat API** and **People API**.
3. In **Google Auth Platform → Get started**, enter Mailview and your email. Choose **External**. Under **Audience → Test users**, add each address you plan to use.
4. Under **Clients → Create client**, choose **Desktop app**, name it and create it.
5. Paste the **Client ID** and **Client secret** into Mailview. Choose **Continue**. Mailview saves the ID in its settings and the secret in your system keyring.
6. Choose **Add your Gmail account**. In the browser, allow Gmail access. Calendar access is optional. Return to Mailview and choose **Open inbox**. Use **Add account** for more inboxes.

Google may warn that it hasn't verified your personal app. Only continue through **Advanced** if you recognize your project and the permissions. Projects in testing can require [sign-in again after seven days](https://developers.google.com/identity/protocols/oauth2#expiration).

<details>
<summary>Set up the client from the terminal instead</summary>

After step 4, run `mkdir -p ~/.config/mailview`. Add `clientId` to `~/.config/mailview/config.json`, keeping existing settings. For a new file use `{ "clientId": "your desktop client ID" }` with your ID. Never put the secret there.

On macOS, use **Keychain Access** to add a password item in your login keychain. Name it `mailview`, use `client-secret` as the account and the secret as the password. On Linux, run this command and enter the secret at the prompt:

```sh
secret-tool store --label="Mailview client secret" service mailview username client-secret
```

Restart Mailview (on Mac use **Stop Mailview completely**), then follow step 6. See [client lookup order](docs/guide.md#where-data-lives).

</details>

## Ten shortcuts to know

| Key | Action | Key | Action |
| --- | --- | --- | --- |
| `j` / `k` | Next / previous conversation | `e` | Done (archive) |
| `Enter` | Open, then reply all | `h` | Snooze |
| `Esc` | Go back | `z` | Undo |
| `/` | Search mail | `c` | Compose |
| `r` | Reply | `?` | Search [shortcuts](docs/guide.md#keyboard-shortcuts) |

![Writing a message in the Mailview composer](docs/screenshots/compose.png)

![Google Calendar events in Mailview](docs/screenshots/calendar.png)

## Privacy and security

- The desktop keeps a local cache. Protect your disk and backups.
- Google still handles your mail. Slack, model sorting and connected agents are optional.
- Mail HTML runs in a sandbox. Remote pictures are hidden by default.
- A paired phone can read and send as you. It keeps no offline mailbox.
- No telemetry. [Report security problems privately](SECURITY.md).

## Status and limits

Mailview is young, built by one person and macOS first. Linux builds and tests run in CI, not in daily use. On iPhone, use the web app with the host awake. There is no signed installer yet.

[User guide](docs/guide.md) · [Architecture](docs/architecture.md) · [Roadmap](docs/roadmap.md) · [Changes](CHANGELOG.md)

[Contributions](CONTRIBUTING.md) are welcome. Start with the demo. No live mailbox is needed.

[MIT license](LICENSE) · [Third-party notices](THIRD_PARTY.md)
