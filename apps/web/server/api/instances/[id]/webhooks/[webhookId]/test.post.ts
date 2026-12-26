/** Post a sample event to an outgoing webhook and answer what came back. */
export default defineEventHandler(async (event) => {
  const { instance } = await requireWebhookInstance(event)
  return await testWebhook(instance, getRouterParam(event, 'webhookId'))
})
