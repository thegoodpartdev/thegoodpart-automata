import type { WebhookAnswer } from './webhook-rules'

/**
 * One webhook attempt on the wire.
 *
 * The URL was typed by a user and is dialled again and again, so it is guarded
 * and pinned on **every** attempt, not only when saved: a name that pointed
 * somewhere public that day may not now. Private addresses and plain http
 * follow `NUXT_ALLOW_PRIVATE_TARGETS` (a self-hosted n8n usually sits on the
 * same network); this deployment's own backends are refused either way.
 *
 * Never throws for anything the endpoint or the address did, and never puts the
 * URL, the body or a header in a message: the path can be a secret.
 */

/** Everything: DNS, connecting, sending, and the endpoint's answer. */
const REQUEST_DEADLINE_MS = 10_000

/** An answer's body is read only so the endpoint sees a clean end, and only this much. */
const MAX_ANSWER_BYTES = 64 * 1024

/** Whether plain http is acceptable here; see `webhookUrlProblem`. */
export function webhookHttpAllowed(): boolean {
  return useRuntimeConfig().allowPrivateTargets === true
}

/** The part of a webhook's URL that may be shown in a log or a mail. */
export function webhookHost(url: string): string {
  try {
    return new URL(url).host
  }
  catch {
    return 'invalid URL'
  }
}

export async function postWebhook(
  target: { url: string, signing_secret: string, header_name?: string, header_value?: string },
  id: string,
  body: string,
): Promise<WebhookAnswer> {
  if (webhookUrlProblem(target.url, webhookHttpAllowed())) return { error: 'refused_address' }

  const signal = AbortSignal.timeout(REQUEST_DEADLINE_MS)
  try {
    // `withDeadline` as well as the signal: the guard's DNS lookup takes none.
    // Should the lookup end after the deadline, the spent signal stops the dial.
    const response = await withDeadline(postPinned(new URL(target.url), Buffer.from(body), {
      label: 'Webhook URL',
      signal,
      headers: {
        ...(target.header_name && target.header_value && { [target.header_name]: target.header_value }),
        'content-type': 'application/json',
        'user-agent': 'Automata-Webhooks/1.0',
        ...signatureHeaders(target.signing_secret, id, body, new Date()),
      },
    }), REQUEST_DEADLINE_MS, 'webhook request')

    // The status is the answer; what the body does after it changes nothing.
    await readCapped(response, MAX_ANSWER_BYTES, signal).catch(() => response.destroy())
    return {
      status: response.statusCode,
      retryAfterMs: parseRetryAfter(response.headers['retry-after'], Date.now()),
    }
  }
  catch (error) {
    if (error instanceof DeadlineExceededError) return { error: 'timeout' }
    if (error instanceof PinnedFetchError) return { error: error.reason === 'timeout' ? 'timeout' : 'unreachable' }
    // The guard's own refusal: a private address, one of our backends, or a name that does not resolve.
    if ((error as { statusCode?: number })?.statusCode === 422) return { error: 'refused_address' }
    throw error
  }
}
