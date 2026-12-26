# Webhooks

A webhook posts each new message a connection receives to a URL you choose, as
JSON. Use it to start an n8n, Zapier or Make workflow, or to feed your own
server, without polling.

WhatsApp connections only for now. On the hosted service webhooks are part of
Pro; self-hosted, there is no limit beyond 20 per connection.

## Setting one up

Open the connection and choose **Webhooks → Add webhook**. An organization
admin can do this, or the member who created the connection.

- **URL.** Must be `https://`. Self-hosted with `ALLOW_PRIVATE_TARGETS=true`,
  plain `http://` and private addresses work too.
- **Event Type.** New messages. Edits and deletions are coming soon.
- **Chats.** All of them, or only the ones you pick.
- **Header.** An optional name and value sent with every request, so your URL can
  refuse everyone else.

Under **Advanced Options**:

- **Text messages only.** Leaves out photos, voice notes, files and polls.
- **Send IDs only.** Leaves out message text, contact and chat names, and file names. Your AI or
  server then reads the message by its chat and ID.
- **Include File Download URL.** Adds a download link to photos, voice notes and
  files. See [Downloading files](#downloading-files).

After saving, a **signing secret** is shown once. **Send test** in the row's menu
posts a sample with the type `webhook.test`.

### n8n

1. Add a **Webhook** node, method `POST`.
2. Under **Authentication** pick **Header Auth** and create a credential with a
   name such as `X-Api-Key` and a long random value.
3. Copy the node's **Production URL** into Automata, with the same header name
   and value.
4. Activate the workflow. n8n answers 404 on the production URL until you do.
5. Choose **Send test** in Automata.

Set the node to respond **Immediately**. Automata waits 10 seconds for an answer,
and a slow workflow that answers at the end is taken for a failure and sent again.

## What is sent

```json
{
  "id": "evt_4f1c…",
  "type": "message.received",
  "connection": { "id": "0b9d…", "type": "whatsapp", "name": "Sales phone" },
  "chat": { "id": "120363…@g.us", "name": "Orders", "type": "group" },
  "message": {
    "id": "3EB0…",
    "timestamp": "2026-12-28T09:30:00.000Z",
    "sender": { "id": "7997…", "name": "Maria" },
    "text": "Here is the invoice",
    "attachments": [
      { "type": "document", "name": "invoice.pdf", "mimeType": "application/pdf", "size": 84211 }
    ]
  }
}
```

A field with nothing to say is left out, except `attachments`, which is then an
empty list. New fields may be added, so ignore ones you do not know.

| Field | Always there | What it is |
| --- | --- | --- |
| `id` | yes | The event. A message sent to your URL twice has the same one |
| `type` | yes | `message.received`, or `webhook.test` for **Send test** |
| `delayed` | | `true` when the message reached Automata more than five minutes after it was sent, for example after the phone was offline |
| `connection.id` | yes | The connection the message came from. Match on this, since the name can change |
| `connection.type` | yes | `whatsapp` for now |
| `connection.name` | | The name you gave the connection in Automata |
| `chat.id` | yes | The chat's `jid`, as Automata's WhatsApp tools call it |
| `chat.name` | | The contact's or group's name * |
| `chat.type` | yes | `direct`, `group` or `channel` |
| `message.id` | yes | The message's ID. Unique within its chat, so compare it together with `chat.id` |
| `message.timestamp` | | When it was sent, in UTC |
| `message.sender.id` | | Who wrote it, in a group: the same value is the same person, even without a name. In a direct chat, `chat.id` says who it is |
| `message.sender.name` | | The sender's name * |
| `message.text` | | The text, or a file's caption * |
| `message.unreadable` | | Why there is no text and no attachment: `unsupported` for content webhooks do not carry, such as polls, locations and view-once photos, or `encrypted-content` |
| `message.attachments[].type` | yes | `image`, `video`, `video-note`, `audio`, `voice`, `document` or `sticker` |
| `message.attachments[].name` | | The file's name * |
| `message.attachments[].mimeType` | | As the sender's phone reported it |
| `message.attachments[].size` | | In bytes, as the sender's phone reported it |
| `message.attachments[].durationSeconds` | | Length of a video or audio file, as the sender's phone reported it |
| `message.attachments[].width` | | In pixels, as the sender's phone reported it. Comes together with `height` |
| `message.attachments[].height` | | In pixels |
| `message.attachments[].url` | | Where to download the file, with **Include File Download URL** on. Left out when the file is known to be too large to download |
| `message.attachments[].urlExpiresAt` | | When that link stops working, in UTC |

\* Left out with **Send IDs only**.

- Attachments describe the file. The file itself is never in the payload.
- A `chat.id` ending in `@lid` is WhatsApp's private alias for a person, and
  `message.sender.id` can be one too. Their digits are not a phone number.

Not sent: messages from the account itself, edits, reactions, deletions and
status updates.

A photo or video sent in HD reaches WhatsApp as two messages, a standard copy and
an HD one. Only the standard copy is sent to your URL, and `size`, `width` and
`height` describe that copy. Photos sent together as an album are one delivery
each.

## Downloading files

Turn on **Include File Download URL** and choose how long links work: 1 hour
unless you change it, up to 24. Each attachment then has a `url`. A plain `GET`
on it answers with the file.

- **With a header set on the webhook, the download must send the same header.**
  Without one, anyone who has the link can download that file until it expires.
  In n8n, use an **HTTP Request** node with the same Header Auth credential as
  the Webhook node, and set **Response Format** to **File**.
- **Download soon.** Automata keeps no copy and fetches the file from WhatsApp
  each time. Old files expire there.
- **Links end early** when you turn the option off, delete the webhook or take
  the chat off its list, or when your plan stops covering webhooks. Changing the
  header changes what a download must send.
- Files over 25 MB (`MEDIA_MAX_BYTES` when self-hosted) and view-once photos
  cannot be downloaded.

| Answer | What it means |
| --- | --- |
| 401 | The header is missing or wrong |
| 404 | The link is not valid any more, or the message is gone |
| 410 | The link has expired |
| 413 | The file is too large |
| 422 | WhatsApp no longer has the file |
| 429 | Too many downloads at once. Try again after `Retry-After` seconds |
| 503 | WhatsApp could not be reached. Try again |

Downloads on one connection run one at a time, so several at once take longer.

## What to expect

- **Usually within a second or two.** If WhatsApp's event is lost, within about a
  minute.
- **Now and then a message is sent twice**, with the same `id` (also in the
  `webhook-id` header). Ignore an `id` you have already handled.
- **Order is not guaranteed.** Sort by `message.timestamp` if it matters.
- **Only new messages.** A webhook starts from the moment it is added. It also
  starts over from now when you turn it back on, add chats to it, or upgrade
  after your plan stopped covering it. Messages from in between are not sent.
- **Edits and deletions are not sent yet.** A message deleted before it was sent
  to your URL is skipped. Otherwise your URL gets a message once, normally as
  it was first written. If someone sends "10 units" and changes it to "100", your
  workflow still has 10, so confirm before acting on something that matters. A
  message edited while it is still waiting to be sent may arrive with the new
  text, and nothing marks it as edited.
- **A message that reaches Automata more than three days after it was sent is not
  sent on.**
- **A message is given up after about a day of waiting to be sent**, whether your
  URL or Automata was down.

## When your URL fails

Any 2xx answer counts as delivered. Anything else, redirects included, is tried
again after 1, 5 and 15 minutes, then 1, 3, 6 and 12 hours. `Retry-After` is
respected up to an hour.

| Answer | What happens |
| --- | --- |
| 410 | The webhook is turned off: your server asked it to stop |
| 413 | This message is given up; others go on |
| Nothing works for 22 hours | The webhook is turned off |

When a webhook is turned off, everyone who manages the connection gets an email.
The same happens when the person who set it up can no longer manage the
connection. Fix the cause, then choose **Turn on**.

**Recent deliveries** in the row's menu lists the last 50 with the answer your
URL gave. The log is kept for a week and holds no message text.

## Catching up after an outage

**If Automata was down**, there is normally nothing to do. It looks for what it
missed and sends it, with `delayed: true` on messages more than five minutes old.
The limits under [What to expect](#what-to-expect) apply.

**If your URL was down for less than about 22 hours**, there is nothing to do
either. The first delivery that works also releases the messages still waiting.

**If the webhook was turned off**, messages from the gap are not sent. Your AI can
fetch them instead:

1. Fix the cause and choose **Turn on**, so new messages arrive again.
2. In **Recent deliveries**, find when messages stopped being delivered. The log
   goes back a week.
3. Ask an AI connected to this WhatsApp connection to read the missed messages.
   It needs access to the same chats as the webhook. For example:

   > Read all messages received in my Orders chat from December 28, 9:00 to
   > December 29, 14:00 UTC. Read every page, and list each message's ID, time,
   > sender and text.

4. Skip what you already have by comparing `chat.id` and `message.id` together.
   The event `id` exists only on webhook deliveries.

## Checking the signature

Requests are signed as described by
[Standard Webhooks](https://www.standardwebhooks.com/), which has libraries for
most languages. Checking a secret header is enough for most setups.

- `webhook-id`: the event's `id`
- `webhook-timestamp`: seconds since 1970, of this attempt
- `webhook-signature`: `v1,` and the base64 HMAC-SHA256 of
  `{webhook-id}.{webhook-timestamp}.{raw body}`. The key is the signing secret
  without `whsec_`, base64-decoded.

**New signing secret** in the row's menu replaces it at once.

## Self-hosting

- Messages are found in Evolution's database, so
  `NUXT_EVOLUTION_DATABASE_URL` must be set, as for reading messages.
- `NUXT_WEBHOOK_URL` lets Evolution announce new messages. Without it they are
  found once a minute.
- On an Evolution database with many messages, check that
  `message_instance_ts_idx` exists; see [whatsapp.md](whatsapp.md). The search
  for new messages uses it every minute.
- Download links need `NUXT_PUBLIC_APP_URL`. Set `NUXT_MEDIA_URL_SECRET` too, or
  links stop working when the server restarts. Behind a proxy that only forwards
  some paths, forward `/mcp-media/`.
- The signing secret and the header value are stored in clear, like the other
  connection credentials.
