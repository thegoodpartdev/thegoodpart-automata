import { z } from 'zod'
import type { MailBodyUsage } from '~~/server/utils/imap-db'

/**
 * Header criteria are SQL over synced rows — over their blind index, since the
 * headers are sealed (imap-db.ts): whole words and word starts, never any
 * substring, and the description says so. `text` depends on the connection:
 *
 * - **Email text storage on** (#331, the owner's choice): `text` is SQL too,
 *   over the stored text's blind index, by the same word rules. The mail
 *   server is never asked, whatever it can do. How many emails have their text
 *   stored is in `bodySearch`, since text not stored yet cannot match.
 * - **Off**: it goes to the mail server's own SEARCH, folder by folder, and
 *   its UIDs are joined back onto the synced rows. Whatever that search could
 *   not cover is named in `bodySearch`, because "no match" from a search that
 *   did not run reads as "no such email".
 *
 * On a server the sync found cannot search text (`unsupported`, #330), `text`
 * is not sent at all — it would answer nothing, confidently. The other
 * criteria still run, and the answer says loudly that `text` was not applied;
 * with no other criterion, nothing is listed and the note says nothing was
 * searched. Never a page of zero matches that reads as "no such email".
 */
export default defineKindTool({
  name: 'search-emails',
  kind: 'imap',
  category: 'search',
  summary: 'Finds emails by sender, recipient, subject, date or text.',
  // Only `text` can reach the mail server (SEARCH BODY); headers are a local
  // read, and so is `text` where email text is stored — which this predicate,
  // reading arguments alone, cannot tell.
  expensive: args => typeof args.text === 'string' && args.text.length > 0,
  title: 'Search emails',
  description:
    'Find emails by `from` (words of a sender\'s name or address), `to` (words of a To or Cc '
    + 'recipient), `subject` (words in the subject) and `text` (words in the body), '
    + 'combined with AND, optionally inside one `folder` and a `since`/`until` range. At least one '
    + 'of from, to, subject or text is required. Answers one page, newest first, in the same '
    + 'shape as list-emails: page with `nextPage` while `hasMore` is true. `from`, `to` and '
    + '`subject` match synced headers by word: each word you give must be a whole word there or the '
    + 'start of one (3+ letters: "acme" finds "acme.com", "mar" finds "Maria"), never the middle of '
    + 'a word ("cme" finds nothing) — search for words as written, not fragments. How `text` '
    + 'matches is reported in `bodySearch.matching`. "stored": this connection stores email text '
    + 'for search, and `text` matches it and the subject by the same word rules as the header '
    + 'filters; only emails whose text is stored can match (`bodySearch.storedEmails` of '
    + '`syncedEmails`). "server" or "gmail": `text` is passed to the mail server\'s own search, whose '
    + 'matching varies by provider (Gmail matches whole words, most servers substrings) and which '
    + 'only covers the folders listed in `bodySearch.searched`. Either way, finding nothing is not '
    + 'proof an email does not exist. Some mail servers cannot search inside messages at all: there '
    + '`bodySearch.supported` is false and `text` is NOT applied — the emails returned match only '
    + 'the other criteria, so read them to check their text.',
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  inputSchema: {
    from: z.string().min(1).max(320).optional().describe('Words of a sender\'s name or address, e.g. "acme.com" or "Maria"; each a whole word or the start of one'),
    to: z.string().min(1).max(320).optional().describe('Words of a To or Cc recipient\'s name or address; each a whole word or the start of one'),
    subject: z.string().min(1).max(500).optional().describe('Words in the subject; each a whole word or the start of one'),
    text: z.string().min(2).max(500).optional().describe('Words in the email body; see `bodySearch.matching` in the answer for how they matched'),
    folder: z.string().min(1).max(1000).optional().describe('Folder path from list-mail-folders. Omit to search every synced folder.'),
    since: z.string().optional().describe('Only emails received at or after this date'),
    until: z.string().optional().describe('Only emails received at or before this date. Pass back `window.until` when paging.'),
    unread: z.boolean().optional().describe('true for unread emails only'),
    hasAttachments: z.boolean().optional().describe('true for emails with attachments only'),
    limit: z.number().int().min(1).max(100).default(25).describe('How many emails to return in this page'),
    page: z.number().int().min(1).default(1).describe('1-based page, newest first'),
  },
  handler: async ({ from, to, subject, text, folder, since, until, unread, hasAttachments, limit, page }) => {
    if (!from && !to && !subject && !text) {
      throw createError({
        statusCode: 400,
        message: 'Pass at least one of `from`, `to`, `subject` or `text`. To browse without criteria, use list-emails.',
      })
    }
    const { instance, scope } = useMcpAuth()
    const [{ folders, allowed }, sync] = await Promise.all([
      foldersToRead(instance, scope, folder),
      mailSyncState(instance),
    ])

    const range = {
      since: parseDateBound(since, 'since')?.toISOString(),
      until: parseDateBound(until, 'until')?.toISOString() ?? (since ? new Date().toISOString() : undefined),
    }

    const wanted = text?.trim()
    // The owner stores email text: `text` is searched here, never on the server.
    const stored = Boolean(wanted) && (sync?.storeBodies ?? false)
    const probe = sync?.bodySearch
    const cannotSearchText = Boolean(wanted) && !stored && probe?.verdict === 'unsupported'
    const body = wanted && !stored && !cannotSearchText
      ? await searchMessageBodies(
          instance,
          folders.map(f => ({ path: f.path, uidvalidity: f.uidvalidity })),
          wanted,
          probe?.verdict === 'supported' && probe.form === 'text' ? 'text' : 'body',
        )
      : undefined

    // `text` was the only criterion and cannot run: listing every email in
    // the range instead would read as a list of matches.
    const nothingToRun = cannotSearchText && !from && !to && !subject
    const [coverage, { rows, hasMore, total }] = await Promise.all([
      stored ? mailBodyUsage(instance, { allowed, folder, enabled: true }) : undefined,
      nothingToRun
        ? { rows: [], hasMore: false, total: undefined }
        : listMailPage(instance, {
            folder,
            allowed,
            limit,
            page,
            since: range.since ? new Date(range.since) : undefined,
            until: range.until ? new Date(range.until) : undefined,
            unread,
            hasAttachments,
            from,
            to,
            subject,
            ...(body && { uids: body.matches }),
            ...(stored && { bodyText: wanted }),
          }),
    ])

    const covered = coveredMailSpan(rows)
    const notes = [
      cannotSearchText
        ? nothingToRun
          ? 'This mail server cannot search inside messages, so `text` could not be applied and nothing was '
            + 'searched: this is not a list of matches, and finding none says nothing about whether such an '
            + 'email exists. Narrow it down with list-emails (folder, since/until) or with from, to or subject, '
            + 'then read the candidates with read-email.'
          : 'This mail server cannot search inside messages, so `text` was NOT applied: these emails match the '
            + 'other criteria only, not the text. Read them with read-email to check which contain it.'
        : undefined,
      coverage ? storedTextNote(coverage) : undefined,
      hasMore ? incompleteMailNote('search-emails', page, Boolean(range.since)) : undefined,
      body?.skipped.length
        ? `The body search did not cover ${body.skipped.length} folder(s) (${body.skipped.join(', ')}): too many `
          + 'folders or matches, out of time, or the server failed. Narrow it with `folder` to search those.'
        : undefined,
      !hasMore && !nothingToRun ? unsyncedHistoryNote(folders) : undefined,
      staleSyncNote(sync),
    ].filter((note): note is string => Boolean(note))

    return {
      ...(folder && { folder }),
      page,
      limit,
      count: rows.length,
      hasMore,
      ...(total !== undefined && { totalMatching: total, totalPages: Math.max(1, Math.ceil(total / limit)) }),
      ...(hasMore && { nextPage: page + 1 }),
      ...((range.since || range.until) && { window: range }),
      ...(covered && { covered }),
      ...(cannotSearchText && { bodySearch: { supported: false, applied: false } }),
      ...(coverage && {
        bodySearch: {
          matching: 'stored',
          storedEmails: coverage.stored,
          syncedEmails: coverage.emails,
          ...(coverage.storedSince && { storedSince: coverage.storedSince }),
        },
      }),
      ...(body && {
        bodySearch: {
          matching: body.gmail ? 'gmail' : 'server',
          searched: body.searched,
          ...(body.skipped.length > 0 && { skipped: body.skipped }),
        },
      }),
      ...(sync?.lastSuccessAt && { syncedAt: sync.lastSuccessAt }),
      ...(notes.length > 0 && { note: notes.join(' ') }),
      emails: rows.map(presentEmail),
    }
  },
})

/**
 * What a search over stored text could not see: emails whose text is still
 * being stored, was dropped for the storage limit, or has none. Nothing when
 * every email in reach has its text stored.
 */
function storedTextNote(coverage: MailBodyUsage): string | undefined {
  if (coverage.stored >= coverage.emails) return undefined
  const parts = [
    coverage.pending ? `${coverage.pending} still being stored` : undefined,
    coverage.dropped
      ? `${coverage.dropped} older ones dropped to stay under the storage limit`
        + (coverage.storedSince ? ` (stored text reaches back to ${coverage.storedSince})` : '')
      : undefined,
    coverage.noText ? `${coverage.noText} with no text to store` : undefined,
  ].filter(Boolean)
  return `\`text\` searched the stored text of ${coverage.stored} of ${coverage.emails} synced email(s)`
    + `${parts.length ? ` — ${parts.join(', ')}` : ''}: those can't match, so finding nothing is not proof an email `
    + 'does not exist. Narrow it down with from, to, subject or dates and read the candidates.'
}
