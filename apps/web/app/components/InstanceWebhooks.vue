<script setup lang="ts">
import { EllipsisIcon, PlusIcon } from '@lucide/vue'
import { toast } from 'vue-sonner'

/**
 * A connection's outgoing webhooks: new messages posted to the manager's own
 * URL. Rendered for managers only; the server refuses everyone else.
 */
const props = defineProps<{ instanceId: string, kind: InstanceKind }>()

const base = `/api/instances/${props.instanceId}/webhooks`
const { data, error, refresh } = useFetch<{ webhooks: WebhookRow[], included: boolean, fileLinks: boolean }>(base, { lazy: true })
handlesErrorItself(error)
const { busy, run } = useApiAction()

const included = computed(() => data.value?.included !== false)

/** The open create/edit dialog; `{}` creates. */
const editing = ref<{ webhook?: WebhookRow }>()
const deliveriesOf = ref<WebhookRow>()
const secret = ref('')
/** Kept while the dialog closes: it closes itself before the action's click arrives. */
const confirming = ref<{ action: 'delete' | 'rotate', webhook: WebhookRow }>()
const confirmOpen = ref(false)

function ask(action: 'delete' | 'rotate', webhook: WebhookRow) {
  confirming.value = { action, webhook }
  confirmOpen.value = true
}

function sends(hook: WebhookRow): string {
  return [
    hook.sources ? 'Selected chats' : 'All chats',
    hook.textOnly && 'text only',
    !hook.includeText && 'IDs only',
  ].filter(Boolean).join(', ')
}

function onCreated(value: string) {
  editing.value = undefined
  secret.value = value
  refresh()
}

async function setStatus(hook: WebhookRow, next: 'active' | 'paused') {
  await run(() => $fetch(`${base}/${hook.id}`, { method: 'PATCH', body: { status: next } }), {
    success: next === 'active' ? 'Webhook on. New messages are sent from now.' : 'Webhook paused',
    failure: next === 'active' ? 'Could not turn the webhook on' : 'Could not pause the webhook',
  })
  await refresh()
}

async function sendTest(hook: WebhookRow) {
  const result = await run(
    () => $fetch<{ ok: boolean, status?: number, error?: string }>(`${base}/${hook.id}/test`, { method: 'POST' }),
    { failure: 'Could not send a test' },
  )
  if (!result) return
  if (result.ok) toast.success(`Test delivered. ${webhookOutcome(result.status)}.`)
  else toast.error('Test not delivered', { description: `${webhookOutcome(result.status, result.error)}.` })
}

async function confirm() {
  const target = confirming.value
  if (!target) return
  if (target.action === 'rotate') {
    const result = await run(() => $fetch<{ secret: string }>(`${base}/${target.webhook.id}/secret`, { method: 'POST' }), {
      failure: 'Could not replace the signing secret',
    })
    if (result) secret.value = result.secret
    return
  }
  await run(() => $fetch(`${base}/${target.webhook.id}`, { method: 'DELETE' }), {
    success: 'Webhook deleted',
    failure: 'Could not delete the webhook',
  })
  await refresh()
}
</script>

<template>
  <section class="space-y-4">
    <div class="flex items-end justify-between gap-4">
      <div>
        <h2 class="font-heading text-lg font-semibold">
          Webhooks
        </h2>
        <p class="text-sm text-muted-foreground">
          Send new messages to n8n, Zapier or your own server as they arrive.
          <template v-if="!included">
            Not in your plan.
            <UpgradeLink> to use webhooks.</UpgradeLink>
          </template>
        </p>
      </div>
      <Button v-if="included" size="sm" @click="editing = {}">
        <PlusIcon class="size-4" />
        Add webhook
      </Button>
    </div>

    <Card v-if="included || data?.webhooks.length">
      <CardContent class="p-0">
        <div v-if="error" class="flex items-center justify-between gap-4 p-6 text-sm">
          <p>Could not load webhooks.</p>
          <Button variant="outline" size="sm" @click="refresh()">
            Try again
          </Button>
        </div>
        <div v-else-if="!data" class="space-y-2 p-6">
          <Skeleton class="h-5 w-full" />
        </div>
        <p v-else-if="!data.webhooks.length" class="p-6 text-sm text-muted-foreground">
          No webhooks yet.
        </p>

        <Table v-else>
          <TableHeader>
            <TableRow>
              <TableHead>URL</TableHead>
              <TableHead>Sends</TableHead>
              <TableHead>Last delivered</TableHead>
              <TableHead>Status</TableHead>
              <TableHead class="w-0" />
            </TableRow>
          </TableHeader>
          <TableBody>
            <TableRow v-for="hook in data.webhooks" :key="hook.id">
              <TableCell class="max-w-56 truncate font-medium">
                {{ webhookUrlHost(hook.url) }}
              </TableCell>
              <TableCell class="whitespace-normal text-muted-foreground">
                {{ sends(hook) }}
              </TableCell>
              <TableCell class="text-muted-foreground">
                {{ hook.lastDeliveredAt ? formatDateTime(hook.lastDeliveredAt) : 'Never' }}
              </TableCell>
              <TableCell class="max-w-72 whitespace-normal">
                <Badge :variant="webhookState(hook).variant">
                  {{ webhookState(hook).label }}
                </Badge>
                <p v-if="webhookState(hook).hint" class="mt-1 text-xs text-muted-foreground">
                  {{ webhookState(hook).hint }}
                </p>
              </TableCell>
              <TableCell>
                <div class="flex items-center justify-end gap-1">
                  <Button
                    v-if="hook.status !== 'active' && hook.withinPlan"
                    size="sm"
                    variant="outline"
                    :disabled="busy"
                    @click="setStatus(hook, 'active')"
                  >
                    Turn on
                  </Button>
                  <DropdownMenu>
                    <DropdownMenuTrigger as-child>
                      <Button variant="ghost" size="icon" :disabled="busy" :aria-label="`Actions for ${webhookUrlHost(hook.url)}`">
                        <EllipsisIcon class="size-4" />
                      </Button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end">
                      <DropdownMenuItem v-if="hook.withinPlan" @select="sendTest(hook)">
                        Send test
                      </DropdownMenuItem>
                      <DropdownMenuItem @select="deliveriesOf = hook">
                        Recent deliveries
                      </DropdownMenuItem>
                      <DropdownMenuItem @select="editing = { webhook: hook }">
                        Edit
                      </DropdownMenuItem>
                      <DropdownMenuItem v-if="hook.status === 'active'" @select="setStatus(hook, 'paused')">
                        Pause
                      </DropdownMenuItem>
                      <DropdownMenuItem @select="ask('rotate', hook)">
                        New signing secret
                      </DropdownMenuItem>
                      <DropdownMenuSeparator />
                      <DropdownMenuItem variant="destructive" @select="ask('delete', hook)">
                        Delete
                      </DropdownMenuItem>
                    </DropdownMenuContent>
                  </DropdownMenu>
                </div>
              </TableCell>
            </TableRow>
          </TableBody>
        </Table>
      </CardContent>
    </Card>

    <WebhookDialog
      v-if="editing"
      :instance-id="instanceId"
      :kind="kind"
      :webhook="editing.webhook"
      :file-links="data?.fileLinks ?? false"
      @close="editing = undefined"
      @created="onCreated"
      @saved="editing = undefined; refresh()"
    />
    <WebhookDeliveriesDialog
      v-if="deliveriesOf"
      :instance-id="instanceId"
      :webhook="deliveriesOf"
      @close="deliveriesOf = undefined; refresh()"
    />

    <Dialog :open="Boolean(secret)" @update:open="value => { if (!value) secret = '' }">
      <DialogContent class="overflow-x-hidden sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Signing secret</DialogTitle>
          <DialogDescription class="font-semibold text-destructive">
            Copy it now. This will not be shown again.
          </DialogDescription>
        </DialogHeader>
        <CopyableSnippet :value="secret" aria-label="Copy signing secret" />
        <p class="text-sm text-muted-foreground">
          Your server can use it to check that a request came from Automata
          (Standard Webhooks signatures). You can skip it if your URL checks a
          header instead.
        </p>
        <DialogFooter class="sm:items-center">
          <a
            href="https://www.getautomata.app/docs/webhooks#verify-the-signing-secret"
            target="_blank"
            rel="noopener noreferrer"
            class="text-center text-sm text-muted-foreground underline underline-offset-4 hover:text-foreground sm:mr-auto"
          >Not sure how to use this?</a>
          <Button @click="secret = ''">
            Done
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>

    <AlertDialog v-model:open="confirmOpen">
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>
            {{ confirming?.action === 'rotate' ? 'Replace the signing secret?' : 'Delete this webhook?' }}
          </AlertDialogTitle>
          <AlertDialogDescription>
            {{ confirming?.action === 'rotate'
              ? 'The old secret stops working now. A server that checks signatures refuses messages until it has the new one.'
              : 'Nothing more is sent to this URL, including messages still waiting to be sent.' }}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction @click="confirm">
            {{ confirming?.action === 'rotate' ? 'Replace' : 'Delete' }}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  </section>
</template>
