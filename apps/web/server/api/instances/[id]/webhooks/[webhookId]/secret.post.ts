/** Replace an outgoing webhook's signing secret and answer the new one, once. */
export default defineEventHandler(async (event) => {
  const { instance } = await requireWebhookInstance(event)
  return { secret: await rotateWebhookSecret(instance, getRouterParam(event, 'webhookId')) }
})
