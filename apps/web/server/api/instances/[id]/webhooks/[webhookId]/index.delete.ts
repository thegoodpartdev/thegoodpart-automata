/** Delete an outgoing webhook with its delivery log. What was waiting is not sent. */
export default defineEventHandler(async (event) => {
  const { instance } = await requireWebhookInstance(event)
  await deleteWebhook(instance, getRouterParam(event, 'webhookId'))
  return { ok: true }
})
