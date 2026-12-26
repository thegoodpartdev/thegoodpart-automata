/**
 * Hourly: give up on events past their day of retries, and drop old rows of
 * the delivery log. Idempotent, so replicas are fine. See server/utils/webhooks.ts.
 */
export default defineTask({
  meta: {
    name: 'webhooks:prune',
    description: 'Expire undelivered webhook events and prune the delivery log',
  },
  async run() {
    return { result: await pruneWebhookDeliveries() }
  },
})
