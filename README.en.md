<div align="center">

<img src="https://raw.githubusercontent.com/Tobi1chi/DSH-OpenPA/main/brand/A-%E9%9D%9B%E8%93%9D%E5%BA%95%E5%A5%B6%E7%99%BD%E7%8C%AB.png" width="56" alt="DSH-OpenPA" />

# pa-mail

**Background mail client for PA: read-only IMAP archiving and confirmation-gated draft sending**

[简体中文](README.md) · **English**

[![Ecosystem](https://img.shields.io/badge/Ecosystem-DSH--OpenPA-4150D6?style=flat-square)](https://github.com/Tobi1chi/DSH-OpenPA)
![Node](https://img.shields.io/badge/Node-%3E%3D24.9-339933?style=flat-square)
![DSH](https://img.shields.io/badge/DSH-0.2.2--rc.5-5B6EE1?style=flat-square)
![Status](https://img.shields.io/badge/Status-Default_Assembly-4150D6?style=flat-square)
![License](https://img.shields.io/badge/License-MIT-blue?style=flat-square)

[Overview](https://github.com/Tobi1chi/DSH-OpenPA/blob/main/README.en.md) · [App Assembly](https://github.com/Tobi1chi/pa-app/blob/main/README.en.md) · [Module Docs](https://github.com/Tobi1chi/DSH-OpenPA/blob/main/docs/modules/pa-mail.md)

</div>

`pa-mail` is a headless background mail client for Personal Agents. Users continue using their regular mail apps while `pa-mail` fetches mail via read-only IMAP, archives messages in local SQLite, and sends drafts only after explicit confirmation.

## Workspace Layout

| Package | Path | Description |
| --- | --- | --- |
| `@pa-mail/core` | `packages/core` | Mail sync/archiving, draft & send state machine, DKIM/DMARC verification, event outbox |
| `@pa-mail/cli` | `packages/cli` | CLI entrypoint (`pa-mail`) |
| `@pa-mail/dsh` | `packages/dsh` | DSH `0.2.2-rc.5` Cordis plugin and tool integration |

## Installation & Configuration

Requires **Node.js 24.9** or newer. From the repository root:

```sh
npm install --ignore-scripts
npm exec -- pa-mail --help
```

In the commands below, `pa-mail` can be invoked as `npm exec -- pa-mail` or directly from `node_modules/.bin`.

```sh
pa-mail add gmail
pa-mail check gmail
pa-mail run
```

- `add` prompts for the email address, account ID, account ownership (`user` / `pa`), and authorization code:
  - **Gmail**: requires 2-Step Verification enabled and an App Password generated.
  - **QQ Mail / 163 Mail**: enable IMAP/SMTP in webmail settings and generate an authorization code; the CLI displays provider-specific instructions.
  - Authorization codes can be typed without terminal echo or piped via `--password-stdin`.
- **Custom accounts** can specify servers and transport security explicitly:

```sh
pa-mail add custom --id pa --owner pa --address pa@example.org \
  --imap-host imap.example.org --imap-port 993 --imap-security tls \
  --smtp-host smtp.example.org --smtp-port 465 --smtp-security tls
```

### Data Directory & Files

The default data directory resolves in order: `$PA_DATA_DIR/pa-mail` → `$DSH_HOME/pa-mail` → `~/.dsh/pa-mail`, or can be set explicitly via `--data-dir /path/to/pa-mail`. Directory permissions are `0700` and sensitive files are `0600`.

- `config.json` holds account settings and `secrets.json` holds authorization codes; the running service reloads changes automatically.
- Each account supports a proxy (shared by IMAP and SMTP), sent-folder syncing, backfill days, and polling interval.
- Drafts and Sent folders default to server `special-use` flags. If auto-detection fails, run `pa-mail folders <id>` and configure `folders.drafts` or `folders.sent`.
- Setting `folders.drafts` to `"local"` keeps new drafts local-only.
- Full configuration fields and core contracts are documented in [docs/contract.md](docs/contract.md) (Chinese).

## Usage

### CLI Commands

| Command | Purpose |
| --- | --- |
| `pa-mail run` | Run continuous mail sync (`Ctrl+C` to stop) |
| `pa-mail login <id>` | Update account authorization code |
| `pa-mail list`, `pa-mail status` | Inspect accounts and archive status |
| `pa-mail check [id]` | Verify IMAP, SMTP, IDLE, and folder mapping |
| `pa-mail folders <id>` | List mailbox folders |
| `pa-mail search 改约` | Search local archive |
| `pa-mail show mail:1`, `pa-mail show thread:1` | Read a single message or full thread, including attachments and owner verification results |
| `pa-mail draft` | Create or update a plain-text draft |
| `pa-mail drafts` | List draft states |
| `pa-mail send draft:1` | Review full draft text and confirm sending in terminal |
| `pa-mail remove <id>` | Remove config and secrets while keeping local archive |

> `list`, `status`, `check`, and `search` support `--json`.

### Drafts & Sending

To reply to an existing email, save a draft first and then confirm sending:

```sh
pa-mail draft --reply-to mail:1 --body "可以，周四三点见。"
pa-mail send draft:1
```

- For new mail, select the sender account with `--account`; `--to`, `--cc`, and `--bcc` are repeatable.
- Use `--body-stdin` to read body text from a file or pipe, and `--draft draft:1` to update an existing draft.
- `send` requires both stdin and stdout to be attached to a TTY, and requires typing `发送` to confirm.
- When delivery outcome is unknown, inspect the Sent folder first; if resending is confirmed necessary, pass `--resend-unknown` and complete an additional separate confirmation.
- Real-mailbox onboarding and item-by-item verification steps are in [docs/real-mailbox-checklist.md](docs/real-mailbox-checklist.md) (Chinese).

### Core Service (`@pa-mail/core`)

`createMailService` exports thread queries, on-demand attachment fetching, draft storage, confirmation-gated sending, and event publishing:

- Initial backfill ingests silently and records a UID baseline; new messages after the baseline are queued one by one into the event outbox. When a publisher is attached, pending events are delivered (retained up to 14 days).
- Owner instructions inside a `pa`-owned mailbox are attached to events only after passing trusted DMARC or local DKIM verification; events are still treated as external content.
- Programmatic send flow: `draft` saves the draft → `prepareSend` retrieves the server version for user confirmation → `send` receives `draftId`, `revision`, and `contentHash`.
- If SMTP stops responding after transmitting the body, the service checks the Sent folder; if the outcome remains unknown, the draft is kept and never auto-resent.

## DSH Integration

The plugin is provided via the `@pa-mail/dsh` workspace against DSH `0.2.2-rc.5`. Installing the local bundle requires `dsh` and `pnpm` on `PATH`:

```sh
npm install --ignore-scripts
export PA_MAIL_DIR="$HOME/.dsh/pa-mail"
dsh plugin --profile pa add ./packages/dsh
pa-mail --data-dir "$PA_MAIL_DIR" add gmail
pa-mail --data-dir "$PA_MAIL_DIR" check gmail
dsh --profile pa --dump-config
dsh --profile pa
```

- `PA_MAIL_DIR` sets the data directory; when omitted, the plugin and CLI resolve the same default path. The plugin can load before any account is added.
- The CLI and plugin can read the same archive concurrently; whichever process holds the lock performs mail sync.
- **Tool chain**: `mail_search` finds messages → `mail_read` reads mail or fetches attachments → `mail_draft` saves a draft → `mail_send` requests user approval to send.
  - Approval cards show sender account, To/Cc/Bcc, subject, body, and attachment names; bodies exceeding 8000 characters indicate where the full text resides.
  - Draft edits made after approval require re-confirmation; when delivery status is unknown, the user is asked first whether to accept duplicate-delivery risk.
- **Optional hot-pluggable services**:
  - With `paAgentmsg` present, the plugin flushes pending local outbox events.
  - With `paPolicy` present, external mail content passes inspection before entering the model; only text separately marked as verified owner-written counts as owner instruction.
- **Source lookup & gateway rules**:
  - `paMailSource.read({ id })` resolves `mail:<id>` and `thread:<id>` card references, returning subject, sender, and body (plus `webUrl` for Gmail messages with a Message-ID).
  - When a channel gateway is installed, `approval.rules.externalMail` controls whether standard `mail_send` prompts for approval; resending after an unknown outcome always confirms.

> **Security Boundary**: Any agent able to run shell commands as the same OS user can read `secrets.json`, and a program able to allocate a pty can simulate terminal input. Configure the DSH bash sandbox to deny access to the entire mail data directory, including paths specified via `PA_MAIL_DIR` or `--data-dir`.

## Known Limitations

- Fetching and sending are verified against mock servers; real Gmail/QQ/163 logins, in-app thread behavior, and server auto-save Sent policies still require live testing.
- On servers without `UIDPLUS`, `pa-mail` marks its confirmed draft for deletion, checks via `SEARCH DELETED`, and calls `EXPUNGE` only when that single message is marked; another client marking a message deleted between those two commands creates a brief race window.
- Body text is length-capped per part, HTML-to-text skips common hidden elements and inline hidden styles, and attachments are downloaded as files without parsing their contents.
- CLI and DSH tools only author plain text and do not support adding attachments or editing rich text; existing attachments and HTML in drafts created/edited in a mail app are preserved when sent as-is, and should be edited in that mail app.
- Mail events are emitted per message; batching/merging is handled by `pa-agentmsg`.
- If a message has been sent via CLI while the Sent folder verification is still pending, the CLI tells the user to wait while a running `pa-mail run` or DSH plugin finishes checking.

## Development & Verification

```sh
npm run typecheck
npm test
```

- Integration tests run against fake IMAP/SMTP servers on dynamic ports; DKIM tests use injected DNS records.
- DSH tests exercise the real `ToolsService` and tool pipeline with test stubs for approval, policy inspection, and event publishing.
- Acceptance tests live in `acceptance/` (`bash acceptance/run.sh`; see env vars at the top of [acceptance/dsh.test.mjs](acceptance/dsh.test.mjs) for live DSH runs). Test results, unverified items, and open decisions are recorded in [REPORT.md](REPORT.md).

## Documentation & License

- [Design Notes](docs/design.md) · [Implementation Contract](docs/contract.md) · [Real Mailbox Checklist](docs/real-mailbox-checklist.md) · [Test Report](REPORT.md) (Chinese)
- License: MIT ([LICENSE](LICENSE))
