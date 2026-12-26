# Automata MCP documentation

Product documentation lives at <https://www.getautomata.app/docs>. The pages
here are about running and developing this repository.

**Running it**

- [Self-hosting](self-hosting.md) — the whole app from published images, as one container or with Docker Compose; who can sign up, email verification, password reset, OAuth sign-in for AI apps; backups, the app database
- [Deploying to Railway](deploy-railway.md) — services, ports and every variable, for the one-click template or by hand
- [Releases](releases.md) — image tags and how a release is cut
- [Encryption at rest](encryption.md) — the master key, rotating it, what the encrypted search index protects and what it doesn't
- [Plans and billing](billing.md) — the hosted offering only: the cloud service, Stripe, limits, the Brevo CRM sync; nothing a self-hosted deployment sets

**Using it**

- [Using Automata](using-automata.md) — connecting an AI (Claude, ChatGPT, Cursor and others) by sign-in or token, organizations and roles, the MCP tools, scoping a token, telemetry
- [WhatsApp connections](whatsapp.md) — reading and searching, history import, bringing your own Evolution server
- [Telegram connections](telegram.md) — setting up the bridge, what syncs, bringing your own bridge
- [Database connections](postgres.md) — what the table allowlist does and does not close, least-privilege roles
- [Email (IMAP) connections](imap.md) — what syncs and what stays on the mail server, app passwords, attachments, searching message text
- [Webhooks](webhooks.md) — new WhatsApp messages posted to your own URL: n8n setup, what is sent, retries, signatures
- [Connection alerts](alerts.md) — disconnect emails and the five-minute sweep, reconnect-loop reports to the operator, account emails (verification, invitations, password reset, app sign-ins)
- [Two-factor authentication](two-factor.md) — authenticator apps and passkeys, the `NUXT_PUBLIC_APP_URL` dependency, resetting a lost factor

**Working on it**

- [Development](development.md) — layout, local setup, networking and the Linux firewall rule, auth, adding tools
- [Internals](internals/) — code-level rules for contributors (and Claude Code), moved out of the root `CLAUDE.md`
