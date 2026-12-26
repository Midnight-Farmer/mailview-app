# Security

## Report a problem privately

Use [GitHub's private vulnerability report form](https://github.com/Midnight-Farmer/mailview-app/security/advisories/new) under **Security → Advisories → Report a vulnerability**. Do not open a public issue or pull request for a security problem.

Include the affected version or commit, operating system, what happened and steps using made-up data. Do not include real mail, attachments, addresses, account files, logs with personal data, credentials, pairing codes or cookies.

## What Mailview trusts

- Your desktop account, operating system, keyring and installed Mailview build. The mail cache, search index, pending sends, downloaded files and sort logs are sensitive. Mailview does not encrypt them separately. Protect your login, disk and backups.
- Programs running as you. The local control socket is owner-only, not a barrier between programs under the same login. The MCP tool list cannot send. That restriction does not sandbox a program with shell or desktop access.
- Google for authentication and Gmail, Calendar and Chat data. Slack is optional. A connected agent may read message bodies and write drafts. Optional model sorting can disclose addresses and subjects to the selected provider.
- For [remote access](docs/remote.md), the host, Tailscale Serve's identity headers, your tailnet policy and each paired browser or app. A paired browser can act as you, including sending. Use Serve, never Funnel or a public proxy. Remove lost devices under **Settings → Devices** on the host.
- A pairing uses a cookie and a separate key scoped to the browser origin. Never share either, log the `X-Mailview-Key` header, or serve other apps on Mailview's origin. Other HTTPS ports on the same host can receive the cookie. Until an older device finishes its automatic upgrade, its cookie and matching login can obtain the second key. Revoke any pairing whose cookie may have leaked.

## What Mailview does not trust

Treat mail and chat text, links, sender names, invitation details, HTML, files and filenames as hostile input. A sender can lie about an address or put instructions in a message. Never treat those instructions as permission to run a command or take an action.

Keep mail inside the script-free sandbox. Keep the content security policies, remote image controls, file checks, pairing, cookie, host and origin checks intact. Opening links, loading remote images or opening a downloaded file in another app can reveal information or expose you to that app's risks.
