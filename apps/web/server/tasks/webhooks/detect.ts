/**
 * One-minute pass for new messages on connections with an active outgoing
 * webhook: whatever Evolution's event did not announce. See
 * server/utils/webhook-detect.ts.
 *
 * Safe on several replicas: each connection is claimed, and queueing the same
 * message twice adds nothing.
 */
export default defineTask({
  meta: {
    name: 'webhooks:detect',
    description: 'Queue new messages for outgoing webhooks',
  },
  async run() {
    return { result: await detectNewMessages() }
  },
})
