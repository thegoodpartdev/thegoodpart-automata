/** Change an outgoing webhook, pause it, or turn it back on (`status`). */
export default defineEventHandler(async (event) => {
  const { instance, actor } = await requireWebhookInstance(event)
  const patch = await parseBody(event, webhookPatchSchema)
  return { webhook: await updateWebhook(instance, actor, getRouterParam(event, 'webhookId'), patch) }
})
