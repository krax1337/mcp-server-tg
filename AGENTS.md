# mcp-server-telegram

MCP server over stdio that gives an agent one personal Telegram account through mtcute. It is read-only by default, and every rule in the README's "Security model" is enforced in code: that safety is the product. Tools live in `src/tools/`, all access rules in `src/telegram/service.ts` and `src/safety/`, the only code that talks to Telegram in `src/telegram/mtcute-gateway.ts`. Commands are the tasks in `mise.toml`.

## Check a change

1. `mise run check` passes (typecheck, tests, build). Tests run offline against the fake Telegram in `test/`.
2. A change that touches a safety rule comes with a test that fails without it. Break the rule by hand once and watch the test fail.
3. A change to `src/telegram/mtcute-gateway.ts`, `client.ts` or `sqlite-storage.ts` cannot be proven offline. Say so in the hand-off: the owner checks it with `node dist/index.js status` against a real session. Never run `login` or start the server against real Telegram yourself.
4. A new way of reading gets a check in `checkReading` (`src/cli/status.ts`). Where a second request has to agree with a first one, compare the two: a count does not catch a wrong page.

## Invariants

- **Tools call `TelegramService` only, never the gateway.** The service resolves the chat through `AccessPolicy` and drops results from hidden chats. A tool that reaches the gateway skips all of it.
- **The gateway is the list of powers.** `TelegramGateway` has no delete, edit, forward, join, leave, block, contact or account method, so no tool can do those. A new gateway method is a new power: it needs a capability in `CAPABILITIES`, a policy check and an audit entry in the service, registration behind the capability in `src/tools/`, and tests.
- **Capabilities are checked twice.** A write tool is registered only when its capability is on, and the service method calls `require()` again.
- **Third-party text is `Untrusted`.** Every string another user controls enters as `Untrusted` in the gateway and leaves only sanitized, through `.text()` / `.line()`. `unsafeRaw()` is for matching, hashing and `safeFileName`. `toJSON()` throws on purpose: never work around it.
- **Error messages carry no third-party text.** They are built from constants, numbers and Telegram error codes cut down to their identifier alphabet, because the model reads them without the untrusted label. `translateError` sends free text from mtcute to stderr, never to the model.
- **Results are re-checked to belong to the requested chat.** Message ids of private chats are account-wide, so Telegram can return a message from another chat for the same id. Keep the `chatId` filters in the service and the gateway.
- **Media rules live in the service.** It refuses view-once media, enforces the download limit on the bytes that arrive, and accepts a picture only when `sniffImage` recognises its bytes. The gateway fetches what it is asked for, and the fake in `test/` serves anything, so a rule moved into the gateway is a rule no test proves.
- **Service chats stay blocked with no override.** `SERVICE_CHATS` in `src/safety/policy.ts` (login and verification codes) is refused before any lookup. No setting may open it.
- **Only existing conversations, unless configured.** Unknown chats are resolved only when `mayResolveUnknown` allows it. Phone numbers and invite links are never accepted as references. Drafts and read receipts need an existing conversation whatever the configuration says.
- **The deny list holds ids only.** A username belongs to whoever holds it today, so `TELEGRAM_EXCLUDE_CHATS` refuses usernames (`idsOnly`). Do not relax it.
- **Sends pass every check before the user is asked.** Policy, reply target, topic, duplicate guard and limit are checked in `prepareSend`, and the duplicate guard, the limit and the `attempt` audit line again in `commitSend`, before `sendText`. A prompt the user turns down counts against the limit (`declineSend`). A write whose `attempt` line cannot be written is not performed. The audit log never stores message text.
- **Nothing goes out with a link preview, and nothing invisible goes out.** `sendText` and `saveDraft` switch the preview off with no option to turn it on: for a preview Telegram fetches the URL, which would carry out whatever the model put into it. `cleanOutgoing` puts outgoing text through the same filter as incoming text and empties lines that only look empty, so the confirmation prompt shows all of it.
- **"Refused" means Telegram said no.** A timeout (mtcute reports it as error 400 `TIMEOUT`), a dropped connection, an internal error of Telegram and anything unexpected are `outcomeUnknown`: the duplicate guard keeps the send and the model is told to check the chat. In `sendText`, once the chat is found, only an `RpcError` counts as a refusal: mtcute goes on working after the request went through, and a failure there becomes `uncertain`. A new error kind needs its entry in `UNKNOWN_OUTCOME`.
- **Every gateway operation runs under a deadline.** `run` wraps it in `withDeadline`; mtcute retries Telegram's internal errors for ever otherwise. mtcute gives sends and transfers request options of their own, so `sendText`, `download` and `image` hand the abort signal over themselves. A transfer and the dialog scan call `alive()` as data arrives.
- **What the model hears about the configuration names no chat.** `configWarnings` gives `get_me` a count per chat list. The entries are printed by `status`, which the user runs.
- **stdio only.** No HTTP transport, no open port.
- **stdout is the MCP protocol in `serve` mode.** Logs go to stderr, including mtcute's (`StderrPlatform` in `client.ts`). One stray line on stdout breaks the session.
- **Credential files go through `src/safety/files.ts`.** It creates `0700` / `0600`, writes atomically, and refuses open modes, foreign owners and symlinks.
- **Login happens only in the user's terminal.** No tool may start a login or read a code. `login` refuses without a TTY.
- **No native build.** The session is stored with `node:sqlite`. mtcute depends on `better-sqlite3`, whose addon is never built. The server must keep working after `npm ci --ignore-scripts`.

## Conventions

- Dependency versions in `package.json` are exact, `package-lock.json` is committed, and installs use `npm ci --ignore-scripts`.
- GitHub Actions are pinned to a commit SHA with the tag in a comment.
- TypeScript ESM, 2-space indent, single quotes, semicolons, lines up to about 140 columns, relative imports with a `.js` suffix, `import * as z from 'zod/v4'`, no `any`.
- Static lookup tables are `Record<string, …>` read with `Object.hasOwn` when the key comes from the caller. `Set` and `Map` are for runtime state.
- A new environment variable goes into `KNOWN_VARIABLES` and `USAGE` in `src/config.ts` and into the README's configuration table. Every other `TELEGRAM_*` name stops the server. `FOREIGN_VARIABLES` holds the few names of other programs that pass, and nothing that could be a mistyped restriction belongs there. An invalid value stops the server instead of falling back.
- Test fixtures use made-up ids, names and credentials.
- The fake Telegram is careless on purpose and fails in the server's own words: Telegram's refusals are built with `translateError` from what Telegram would answer. A test asserts on text the server wrote, never on text the fake made up.
