# Encryption at rest

Message content is encrypted before it reaches the database. Today that covers
**synced email headers** — subject, sender and recipient names and addresses,
Message-ID and References, attachment names — and, on connections whose owner
turned on email text storage, **email text** ([Email connections](imap.md)).
Telegram and WhatsApp messages follow in later releases, under the same key.

## The key

One master key, `NUXT_ENCRYPTION_MASTER_KEY`, on the web service: 32 random
bytes, written as base64 or as 64 hex characters.

```bash
openssl rand -base64 32     # or: openssl rand -hex 32
```

- **It is never stored in the database**, so a copy of the database (or a
  backup of it) alone reveals no subject, name or address.
- **Unset**: email connections stop syncing and their dashboards say why. The
  rest of the app works. Nothing is ever stored in plaintext instead.
- **Malformed** (wrong length, a typo): the web service refuses to start, with
  the setting named in its log. Read as "no key" or as a different key, a typo
  would make everything sealed unreadable.
- **Lost**: synced mail can't be decrypted. Set a new key; the sync fetches
  every header again from the mail servers (they hold the originals), and
  listings fill up again over the next runs. Later message kinds will not be
  as forgiving, so keep a copy of the key with your backups, apart from them.
- The all-in-one image generates one on first boot into `/data/secrets`
  ([Self-hosting](self-hosting.md#single-container)). With Docker Compose it is
  `ENCRYPTION_MASTER_KEY` in `.env`; on Railway, a shared variable referenced
  from the web service ([Deploying to Railway](deploy-railway.md)).

From each connection's id the key derives two keys of its own (HKDF-SHA256):
one encrypts (AES-256-GCM, the connection id as associated data, so a value
copied onto another connection's row does not decrypt), one keys the search
index.

## Searching encrypted headers

SQL can't search what it can't read, so each email also carries a **blind
index**: every word of its subject, sender and recipients, plus every start of
a word from three letters up, each run through HMAC with the connection's own
key and kept as an 8-byte number. A search does the same to the words asked for
and asks the database for rows holding all of them. The database compares
numbers; it never sees a word.

What that means for searching (`search-emails`' `from`, `to`, `subject`):

- A query word matches a **whole word or the start of one** — `meet` finds
  `Meeting`, `acme` finds `maria@acme.com` — never the middle of a word.
  Words under three letters match only whole.
- Case, accents (`cafe` = `Café`), `ß`/`ss` and full-width letters don't matter.
- Chinese, Japanese, Korean and Thai are indexed by character and by pairs of
  neighbouring characters; a query matches when all its pairs appear in the
  header, not necessarily side by side.
- Counts and pages stay exact: a match is decided in SQL, not re-checked after.

Searching message **text** goes to the mail server's own search
([Email connections](imap.md#the-tools)) — unless the connection stores email
text. Then its text is encrypted the same way and indexed the same way, over
the subject and the text, and `text` follows the same rules as above.

### What it does not protect

- **Someone holding both the database and the key** reads everything. The key
  lives in the web service's environment; protect that like the database
  password.
- **Patterns within one mailbox**: the same word gives the same number in every
  email of that connection, so a copy of the database shows which emails share
  words, and how often a word occurs — not what it is. Different connections
  give different numbers for the same word, so mailboxes can't be compared.
- **Plain columns**: folder names, dates, read and flagged state, sizes and
  whether an email has attachments are not encrypted; the sync and paging run
  on them.
- **Older backups**: backups and database logs from before encrypted mail still
  hold the headers in plaintext until they expire. The upgrade itself removes
  them from the live table (it empties it and lets the sync fetch everything
  again).

## Rotating the key

1. Generate a new key. Set it as `NUXT_ENCRYPTION_MASTER_KEY`, and move the old
   one to `NUXT_ENCRYPTION_PREVIOUS_KEYS` (comma-separated, if there are more).
   Restart the web service.
2. New and changed emails are sealed with the new key at once. Each sync run
   also re-seals up to 500 older rows per mailbox (and, where email text is
   stored, up to 500 stored texts), and searches match rows under either key
   meanwhile.
3. When the log says `every row is sealed with the current key` for every
   email connection — and `all stored email text is sealed with the current
   key` for every one that stores text — remove the old key from
   `NUXT_ENCRYPTION_PREVIOUS_KEYS`.

The names depend on where the web service runs:

| Deployment | Current key | Previous keys |
|---|---|---|
| Docker Compose (`.env`) | `ENCRYPTION_MASTER_KEY` | `ENCRYPTION_PREVIOUS_KEYS` |
| All-in-one image | `ENCRYPTION_MASTER_KEY` (overrides the generated `/data/secrets/ENCRYPTION_MASTER_KEY`) | `ENCRYPTION_PREVIOUS_KEYS` |
| Railway, `pnpm dev`, anything else | `NUXT_ENCRYPTION_MASTER_KEY` | `NUXT_ENCRYPTION_PREVIOUS_KEYS` |

Compose passes only the unprefixed names into the container, so a
`NUXT_ENCRYPTION_PREVIOUS_KEYS` line in its `.env` never reaches the app. On
the all-in-one image the old key to move is the one in
`/data/secrets/ENCRYPTION_MASTER_KEY`, unless you had already overridden it.

Removing a previous key too early is not fatal for mail: rows it sealed can't be
read and listing them answers an error asking to retry, and within about ten minutes a sync
fetches those headers again from the mail server. Until it has, a search can't
find those emails (their search words were hashed with the removed key). Stored
email text sealed with a removed key is deleted and downloaded again the same
way.
