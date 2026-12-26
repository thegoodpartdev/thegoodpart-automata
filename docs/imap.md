# Email (IMAP) connections

An IMAP connection gives Claude read access to one mailbox: it can list
folders, list and search emails, read an email's text, and fetch its
attachments. When a token is granted it, Claude can also save a plain-text
draft in the mailbox's Drafts folder for you to send yourself. It cannot send,
delete, move or mark mail.

## Setting one up

Pick **Email (IMAP)** when creating a connection and fill in the server, port,
security, username and password. The presets fill in the server for Gmail,
iCloud, Fastmail, Zoho and Yahoo. The credentials are checked by logging in
before anything is saved, so a wrong password fails the create rather than
leaving a connection that never syncs.

- **Use an app password.** Gmail (with 2-Step Verification on), iCloud, Fastmail,
  Yahoo and Zoho issue passwords meant for exactly this. You can revoke one
  without changing your main password.
- **Microsoft 365 and Outlook.com cannot be connected.** Microsoft no longer
  accepts passwords over IMAP and requires OAuth, which this connection does not
  support.
- **Choose TLS or STARTTLS whenever the server offers either.** **TLS**
  (usually port 993) or **STARTTLS** (usually 143). STARTTLS is enforced: a
  server that does not upgrade the connection is refused, rather than sent the
  password in clear. Certificates are verified against the host name.
- **None** connects unencrypted (usually port 143) and never attempts
  STARTTLS: the password and everything read cross the network in clear. Meant
  for a mail server on a network you trust, such as one beside a self-hosted
  install.

**Change credentials** on the connection's page replaces them, proved the same
way. Every connector token keeps working. If the new login is a *different*
mailbox, everything synced from the old one is deleted first.

## What is stored and what is not

The connection is a hybrid:

| | Where it comes from | Stored here? |
|---|---|---|
| Folders, date, read/flagged state, size | Synced every two minutes | Yes |
| Sender, recipients, subject, threading ids | Synced every two minutes | Yes, **encrypted** — about 1 KB per email in all |
| Attachment names, types and sizes | Synced, from the message structure | Yes, **encrypted** |
| Email body | Fetched from the mail server when `read-email` asks | **No** — unless you turn on [Store email text on server](#searching-inside-emails-storing-email-text), then its text, **encrypted** |
| Attachment content | Fetched from the mail server when `get-email-attachment` asks | **No** — not in the database, not on disk |
| Searching inside email text | Passed to the mail server's own search, or the stored text when storage is on | Only with Store email text on server |

Storage therefore stays small whatever your mail weighs, and the bodies and
files stay on your mail server unless you choose otherwise. Reading through this connection opens folders
read-only and fetches with `BODY.PEEK`, so **reading an email does not mark it
read** in your mail client.

The synced headers live in the app database (`app.mail_folders`,
`app.mail_messages`, `app.mail_sync_state`) and go when the connection is
deleted. Everything a sender wrote — subject, names and addresses, Message-ID
and References, attachment names — is **encrypted** with the deployment's
`NUXT_ENCRYPTION_MASTER_KEY`, and searched through a keyed index that holds no
words ([Encryption at rest](encryption.md)). **Without that key, email
connections don't sync**: the dashboard says so, and nothing is stored in
plaintext instead. Folder names, dates, flags and sizes stay readable. Like
every credential on a connection, the mailbox password is stored in clear in
the app database and its backups.

## What syncs

- **Every folder except All Mail, Junk and Trash.** Gmail's All Mail would hold
  every message a second time. Skipped folders still appear in
  `list-mail-folders` with `synced: false`, so their existence is not hidden.
  A folder that cannot hold mail (a parent such as `Archive` above
  `Archive/2024`) is listed the same way.
- **New mail** within two minutes, and changes to read and flagged state. On
  servers with CONDSTORE the server reports what changed; on others the newest
  500 emails per folder are re-checked each run.
- **Deleted mail** is removed at least every tenth minute.
- **Older mail is backfilled** newest first, 500 emails per folder per run, up to
  `NUXT_IMAP_BACKFILL_DAYS` (default 365) back and `NUXT_IMAP_BACKFILL_MAX`
  (default 50 000) emails per folder. A folder that stopped at a limit says so
  (`history.stopped`), and the tools tell Claude that reaching the end of a
  listing then means "oldest synced email", not "oldest email".
- **A folder the server renumbers** (its UIDVALIDITY changes, as when a folder is
  deleted and recreated) is synced again from scratch. An email id issued before
  that answers "list the folder again" rather than returning a different message.
- **A folder the server gives no UIDVALIDITY** (QQ Mail's "Other folders" parent
  does this) is listed as not synced, with that reason, and the rest of the
  mailbox syncs normally. Without it the server promises no stable message ids,
  so nothing read from the folder could be matched to the right email later. It
  is synced as soon as the server reports one.
- **One email in several folders** — Gmail labels work this way — is listed once,
  with every folder in `folders`.
- **An email whose headers cannot be stored** (malformed text the database
  refuses) is listed by date with no subject, sender or attachments instead of
  stalling the rest of the folder; its body is still readable.

The dashboard shows the sync's state: when it last succeeded, how far each folder
has got, and why it is failing if it is. **A refused password stops the sync**
until the credentials are changed or **Sync now** is pressed, since retrying a
refused login every two minutes is how providers lock accounts. Providers also
refuse a good password now and then, so a password that has logged in before is
retried a few times first — after 15 minutes, 1 hour, 6 hours and 24 hours —
and the dashboard says when the next try is; only after that does the sync stop.
A password that never logged in stops at the first refusal. A refusal the server
marks as temporary (`NO [UNAVAILABLE]` or `NO [INUSE]`, RFC 5530 — its login
backend is down, not the password wrong) is not counted as a refused password:
the sync keeps retrying every two minutes. Listings say when
the sync is behind, so Claude does not present a stale inbox as current.

The mail server's replies are size-capped (1 MiB per line, literals just above
the attachment cap, 150,000 messages per search answer) and connecting plus
logging in must finish within 60 seconds; a server that exceeds any of these fails that run rather than affecting
anyone else's.

The sync runs in the web process and is safe with several replicas: each mailbox
is claimed with a lease in the database, so only one replica syncs it at a time.
A process that stops mid-sync holds that lease for up to ten minutes, during
which **Sync now** reports that a sync is already running.

## The tools

| Tool | What it does |
|---|---|
| `get-mailbox-status` | Which mailbox, whether the sync works, when it last ran, which folders are still backfilling or stopped at a limit, whether the server can search message text |
| `list-mail-folders` | Folders in scope, INBOX first, with synced and unread counts |
| `list-emails` | One page of headers, newest first, from one folder or every synced folder in scope; filter by date, unread, flagged, attachments |
| `search-emails` | `from`, `to`, `subject` (synced headers) and `text` (the mail server's own search), combined with AND |
| `read-email` | Headers, the body as plain text (HTML converted), the attachment list; long bodies in pieces with `offset` |
| `get-email-attachment` | One attachment, whole: images as images, text files as text, anything else (PDFs included) as an embedded file |
| `create-email-draft` | **Write.** Saves an unsent plain-text draft in the Drafts folder; see [Drafts](#drafts) |

The first six only read. Pages use the same envelope as the WhatsApp and Telegram
readers: `hasMore`, `nextPage`, `totalMatching`, `covered` and a `note` when
something was left out.

**`from`, `to` and `subject` match by word.** Each word given must be a whole
word in that header or the start of one, three letters or more: `acme` finds
`maria@acme.com`, `mar` finds `Maria`, `meet` finds `Meeting`. The middle of a
word does not match (`cme`, `eting`), and words shorter than three letters match
only whole. Accents, case and full-width letters don't matter (`cafe` finds
`Café`). Chinese, Japanese, Korean and Thai match by character pairs anywhere in
the header. This is what searching encrypted headers allows; see
[Encryption at rest](encryption.md).

**Body search depends on your server.** Most IMAP servers match substrings;
Gmail matches whole words using its own search syntax. The search covers at most
20 folders within 25 seconds, and any folder it did not reach is named in
`bodySearch.skipped`.

**Some servers cannot search message text at all**, and say nothing about it:
Lark Suite accepts the search and answers with no matches for every word. So
the sync checks. Right after it syncs INBOX — on a new connection, within
a minute or so of connecting — it takes up to three recent INBOX emails with a plain-text part,
downloads that part read-only, picks one word from it (not one in the subject or
addresses), and asks the server to find that exact email by that word — `BODY`
first, then `TEXT`. A search for a made-up word must *not* find it, or the
server is ignoring the search. The result:

| `bodySearch` | Meaning | What `search-emails` does with `text` |
|---|---|---|
| `supported` | The server found the emails | Server search, as above (with `TEXT` where only that worked) |
| `unsupported` | It found none of them, or ignored the search | **Not applied.** The other criteria still run, and the answer says `bodySearch.supported: false` and that the emails match only those; with no other criterion nothing is listed and the note says nothing was searched |
| `unknown` | Not checked yet, or the check could not decide | Server search, as before |

Nothing from the checked emails is stored or logged — only the verdict. Gmail is
`supported` without checking. The check runs first as the **Test connection**
step right after a mailbox is added (in first-run setup and on **Add a
connection**): it reads the newest INBOX emails live, so it answers in seconds,
and when the server can't search inside emails it offers **Store email text on
server** (below) before you connect an AI; when it can, the step moves straight
on. The sync checks again every 30 days (a day after one that could not
decide), whenever **Sync now** is pressed, and after the credentials change to
another mailbox. `get-mailbox-status` reports the verdict, and the connection's
page warns when it is `unsupported`.

### Searching inside emails: storing email text

Where the server's own search is not good enough — it can't search at all
(`unsupported` above), it matches oddly, or you want every folder searched the
same way — a manager of the connection can turn on **Store email text on
server** under **Manage** on its page (or in the Test connection step when the
mailbox is added). The page's warning for an `unsupported` server carries the
same switch, so a manager can turn it on from the warning itself. While it is
on, the storage used shows under Manage, with a link to Billing on the hosted
service; the Billing page shows the organization's total against its plan's
limit. Then:

- **The sync stores each synced email's text, once, newest first** — up to
  1,000 emails per run, fetched in batches of 50 (a few IMAP commands per
  batch), so a mailbox of a few thousand emails is covered within minutes of
  its headers. The plain-text part is stored, or the
  HTML part converted to text; never HTML, never attachments. Downloads use
  `BODY.PEEK`, so nothing is marked read. An email filed in several folders is
  stored once, and a token scoped to any of those folders finds it. Copies
  count as one email only when Message-ID, arrival time and size all agree:
  the sender writes the Message-ID, so an email reusing another's can't borrow
  its text.
- **It is encrypted** with the same key as the headers, and searched through
  the same kind of keyed index, which holds no words
  ([Encryption at rest](encryption.md)).
- **`search-emails`' `text` searches the stored text, never the server**, by
  the same word rules as `from`, `to` and `subject` above, over the subject and
  the text. The answer says `bodySearch.matching: "stored"` and how many synced
  emails have their text stored (`storedEmails` of `syncedEmails`), since an
  email whose text isn't stored yet can't match.
- **Each email's stored text is capped**: 65,536 characters, and the first
  10,000 index entries (words and word beginnings). A longer email is
  searchable by its beginning. `read-email` is unchanged: it always fetches the
  whole body from the server.
- **It counts against the organization's storage** on the hosted service:
  100 MB on Free, 1 GB on Pro, shared by all its email connections (the
  encrypted text plus its index); Billing shows how much is used. When that is
  full, **the oldest emails' text is dropped first**, so
  new mail stays searchable; the page and `get-mailbox-status` say how far back
  the stored text reaches. Self-hosted deployments have no limit.
- **Turning it off deletes the stored text** of that connection at once. So do
  deleting the connection, changing its credentials to another mailbox (which
  also turns storage off), and a folder the server renumbered.

An email the server would not hand over is not retried; turning storage off
and on again retries everything.

**Bodies are fetched up to 2 MiB** from the server; a longer one is cut there
and `read-email` says so.

**Attachments are capped** at `NUXT_IMAP_ATTACHMENT_MAX_BYTES` (default 10 MiB).
A larger file is refused with its size before anything is downloaded, using the
size the server reports, and the cap is enforced again on the bytes. Only parts
the synced message lists as attachments can be fetched.

## Drafts

`create-email-draft` writes one message into the mailbox's Drafts folder,
flagged as a draft and as read, and does nothing else. **It does not send
mail and cannot**: the connection has no SMTP credentials. The draft waits in
your mail client until you send it, edit it or delete it.

- **Off by default for new tokens.** A new mail token starts with the six read
  tools ticked and `create-email-draft` not. Tokens created before this tool
  existed with **all** actions allowed get it, as "all" means; tokens with a
  chosen list of actions do not.
- **The folder is not Claude's choice.** It is the folder your server marks as
  Drafts, or failing that the one folder named "Drafts". A mailbox with neither,
  or with more than one, is refused rather than guessed at.
- **Folder scope applies.** A token limited to certain folders must include the
  Drafts folder; otherwise the call is refused naming it.
- **Plain text only, no attachments.** The sender is the login address, so a
  connection whose username is not an email address cannot save drafts.
- **Replies are threaded.** Given the `emailId` of the email being answered,
  the draft carries its `In-Reply-To` and `References` headers, the subject
  defaults to `Re: …` and the recipient to the original sender (to its
  recipients, when you sent the original). Reply-To is not synced, so it is not
  followed. The original text is not quoted unless Claude includes it.
- The draft appears in `list-emails` after the next sync; saving one starts a
  sync straight away.

## Scoping a token

An IMAP token is scoped by **folder**, on the same axis WhatsApp and Telegram
tokens use for chats. A token limited to `Clients` lists, searches and reads only
emails filed there: an email that is also in INBOX is reachable through its
`Clients` copy only, and asking for a folder outside scope is refused by name.

## Outbound host guard

The mail server is an address a user chose, so it goes through the same guard as
a database connection string (the "Outbound host guard" paragraph of [Database connections](postgres.md)):
private and loopback addresses are refused unless `NUXT_ALLOW_PRIVATE_TARGETS=true`,
this deployment's own backends are always refused, and the address approved is
the one dialled. A cached connection's host is re-checked every minute.

## Settings

| Variable | Default | |
|---|---|---|
| `NUXT_IMAP_BACKFILL_DAYS` | `365` | How far back the header sync reaches, per folder |
| `NUXT_IMAP_BACKFILL_MAX` | `50000` | Most emails synced per folder |
| `NUXT_IMAP_ATTACHMENT_MAX_BYTES` | `10485760` | Largest attachment `get-email-attachment` fetches |
| `NUXT_ENCRYPTION_MASTER_KEY` | — | **Required for email connections.** Encrypts synced headers; see [Encryption at rest](encryption.md) |

The first three are optional and set on the web service.
