# Security policy

## Reporting a vulnerability

Please report vulnerabilities privately through GitHub: **Security → Report a vulnerability** on this repository. Do not open a public issue.

Include the version or commit you tested, steps to reproduce and the impact. You will get an acknowledgement within a few days.

## Supported versions

Only the latest release on npm is supported. Fixes land on `main` and go out with the next release.

## Scope notes

- The session file (`session.db` in the profile directory, by default `~/.config/mcp-server-tg/<profile>/`) is full access to the Telegram account, without the login code or the two-step password. Treat it like a password.
- If the session file leaks, open Telegram → Settings → Devices and terminate the session whose device is "mcp-server-tg (macOS)" (or your OS). Then run `logout` and `login` again, as in the README's Setup section, to get a new one.
- With `send` in `TELEGRAM_ALLOW`, the agent writes under the user's own name to the chats in `TELEGRAM_SEND_CHATS`. Keep that list as short as the use needs, and prefer `draft`.
- Prompt injection is in scope when text inside a chat makes the server break one of its documented rules: reading a chat the configuration hides or a Telegram service chat, sending outside the send scope or past the limits, skipping the confirmation the mode requires, or putting unsanitized third-party text into tool output or errors.
- Prompt injection is out of scope when the model simply follows text in a chat it was allowed to read, using tools and chats it was allowed to use. Sanitizing and labelling reduce that risk, and the access rules bound it. They cannot remove it.
- The rules guard the MCP tools. An agent that can also run shell commands as the user can read the session file directly, so shell access on the same machine is outside what this server can protect.
- Telegram limiting or banning an account for automated behaviour is a property of Telegram, not a vulnerability of this server.
