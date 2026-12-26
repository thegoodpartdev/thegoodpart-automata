/**
 * One-minute pass over webhooks with something due: first attempts nothing
 * kicked, and retries. See server/utils/webhooks.ts.
 *
 * Safe on several replicas: each webhook is leased before anything is sent.
 */
export default defineTask({
  meta: {
    name: 'webhooks:deliver',
    description: 'Send queued webhook events and retries',
  },
  async run() {
    return { result: await deliverDueWebhooks() }
  },
})
