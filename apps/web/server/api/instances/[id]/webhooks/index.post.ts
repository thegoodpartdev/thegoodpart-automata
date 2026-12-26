/** Create an outgoing webhook. The only answer, with `secret.post.ts`, that carries a signing secret. */
export default defineEventHandler(async (event) => {
  const { instance, actor } = await requireWebhookInstance(event)
  return await createWebhook(instance, actor, await parseBody(event, webhookCreateSchema))
})
