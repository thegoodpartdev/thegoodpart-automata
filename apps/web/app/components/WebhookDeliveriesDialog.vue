<script setup lang="ts">
/** The newest deliveries of one webhook. Mounted when opened, so it always asks again. */
const props = defineProps<{ instanceId: string, webhook: WebhookRow }>()
const emit = defineEmits<{ close: [] }>()

const { data, status, error, refresh } = useFetch<{ deliveries: WebhookDeliveryRow[] }>(
  () => `/api/instances/${props.instanceId}/webhooks/${props.webhook.id}/deliveries`,
  { lazy: true, server: false },
)
handlesErrorItself(error)

const LABELS = {
  pending: { label: 'Waiting', variant: 'secondary' },
  delivered: { label: 'Delivered', variant: 'default' },
  failed: { label: 'Failed', variant: 'destructive' },
  skipped: { label: 'Not sent', variant: 'outline' },
} as const

function detail(row: WebhookDeliveryRow): string {
  if (row.status === 'delivered') return row.attempts > 1 ? `After ${row.attempts} attempts` : ''
  const parts = [webhookOutcome(row.lastStatus, row.lastError)]
  if (row.nextAttemptAt && row.attempts) parts.push(`next try ${formatDateTime(row.nextAttemptAt)}`)
  return parts.filter(Boolean).join(', ')
}
</script>

<template>
  <Dialog :open="true" @update:open="value => { if (!value) emit('close') }">
    <DialogContent class="flex max-h-[85vh] flex-col sm:max-w-2xl">
      <DialogHeader>
        <DialogTitle>Recent deliveries</DialogTitle>
        <DialogDescription>
          The last 50 messages for {{ webhookUrlHost(webhook.url) }}, kept for a week. Message text is not stored here.
        </DialogDescription>
      </DialogHeader>

      <div class="min-h-0 flex-1 overflow-y-auto">
        <div v-if="error" class="space-y-3 py-4 text-sm">
          <p>Could not load the deliveries.</p>
          <Button variant="outline" size="sm" @click="refresh()">
            Try again
          </Button>
        </div>
        <div v-else-if="status !== 'success'" class="space-y-2">
          <Skeleton v-for="n in 4" :key="n" class="h-8 w-full" />
        </div>
        <p v-else-if="!data?.deliveries.length" class="py-4 text-sm text-muted-foreground">
          Nothing yet. New messages show up here as they are sent.
        </p>
        <Table v-else>
          <TableHeader>
            <TableRow>
              <TableHead>Message sent</TableHead>
              <TableHead>Status</TableHead>
              <TableHead>Status description</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            <TableRow v-for="row in data.deliveries" :key="row.id">
              <TableCell class="text-muted-foreground">
                {{ formatDateTime(row.occurredAt) }}
              </TableCell>
              <TableCell>
                <Badge :variant="LABELS[row.status].variant">
                  {{ LABELS[row.status].label }}
                </Badge>
              </TableCell>
              <TableCell class="whitespace-normal text-muted-foreground">
                {{ detail(row) }}
              </TableCell>
            </TableRow>
          </TableBody>
        </Table>
      </div>

      <DialogFooter>
        <Button variant="outline" @click="refresh()">
          Refresh
        </Button>
        <Button @click="emit('close')">
          Done
        </Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
</template>
