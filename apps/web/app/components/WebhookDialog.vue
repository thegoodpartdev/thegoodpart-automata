<script setup lang="ts">
/**
 * Create or edit one outgoing webhook. Mounted when opened, so it always starts
 * from the row it was given.
 */
const props = defineProps<{
  instanceId: string
  kind: InstanceKind
  /** Absent when creating. */
  webhook?: WebhookRow
  /** Whether this server can make download links. */
  fileLinks: boolean
}>()
const emit = defineEmits<{ close: [], created: [secret: string], saved: [] }>()

const { busy, run } = useApiAction()

const url = ref(props.webhook?.url ?? '')
/** The only event there is, so it is not part of what is saved. */
const newMessages = ref(true)
const comingSoon = [
  { id: 'webhook-event-edit', label: 'Message Edit' },
  { id: 'webhook-event-delete', label: 'Message Delete' },
]
const allChats = ref(!props.webhook?.sources)
const sources = ref<string[]>(props.webhook?.sources ?? [])
const textOnly = ref(props.webhook?.textOnly ?? false)
const idsOnly = ref(props.webhook ? !props.webhook.includeText : false)
const fileUrls = ref(Boolean(props.webhook?.fileUrlHours))
/** A string, as the select wants it. */
const fileUrlHours = ref(String(props.webhook?.fileUrlHours ?? 1))
const expiryChoices = [...new Set([1, 3, 6, 12, 24, Number(fileUrlHours.value)])].sort((a, b) => a - b)
const headerName = ref(props.webhook?.headerName ?? '')
const headerValue = ref('')

const picker = useChatPicker({ instanceId: props.instanceId, kind: props.kind, jids: sources })

const storedHeader = computed(() => Boolean(props.webhook?.headerName))

/** What is missing, said beside the button. The server checks the rest. */
const missing = computed(() => {
  if (!url.value.trim()) return 'Enter a URL.'
  if (!newMessages.value) return 'Choose at least one event type.'
  if (!allChats.value && !sources.value.length) return 'Choose at least one chat.'
  if (headerName.value.trim() && !headerValue.value.trim() && !storedHeader.value) return 'Enter the header\'s value.'
  if (!headerName.value.trim() && headerValue.value.trim()) return 'Enter the header\'s name.'
  return ''
})

/** `undefined` leaves a stored header alone; `null` removes it. */
function headerBody() {
  const name = headerName.value.trim()
  const value = headerValue.value.trim() || undefined
  if (!name) return props.webhook && !storedHeader.value ? undefined : null
  if (name === props.webhook?.headerName && !value) return undefined
  return { name, value }
}

async function save() {
  const body = {
    url: url.value.trim(),
    sources: allChats.value ? null : sources.value,
    textOnly: textOnly.value,
    includeText: !idsOnly.value,
    fileUrlHours: fileUrls.value ? Number(fileUrlHours.value) : null,
    header: headerBody(),
  }
  const base = `/api/instances/${props.instanceId}/webhooks`
  if (props.webhook) {
    const id = props.webhook.id
    const done = await run(() => $fetch(`${base}/${id}`, { method: 'PATCH', body }), {
      success: 'Webhook saved',
      failure: 'Could not save the webhook',
    })
    if (done) emit('saved')
    return
  }
  const created = await run(() => $fetch<{ secret: string }>(base, { method: 'POST', body }), {
    failure: 'Could not create the webhook',
  })
  if (created) emit('created', created.secret)
}
</script>

<template>
  <Dialog :open="true" @update:open="value => { if (!value) emit('close') }">
    <DialogContent class="flex max-h-[90vh] flex-col overflow-hidden sm:max-w-xl">
      <DialogHeader>
        <DialogTitle>{{ webhook ? 'Edit webhook' : 'Add webhook' }}</DialogTitle>
        <DialogDescription>
          Each new message this account receives is posted to your URL as JSON.
        </DialogDescription>
      </DialogHeader>

      <form id="webhook-form" class="min-h-0 min-w-0 flex-1 space-y-6 overflow-y-auto px-1" @submit.prevent="save">
        <div class="space-y-2">
          <Label for="webhook-url">URL</Label>
          <Input id="webhook-url" v-model="url" type="url" placeholder="https://" autocomplete="off" />
        </div>

        <div class="space-y-3" role="group" aria-labelledby="webhook-events">
          <p id="webhook-events" class="text-sm font-medium">
            Event Type
          </p>
          <div class="flex items-center gap-3">
            <Checkbox id="webhook-event-new" v-model="newMessages" />
            <Label for="webhook-event-new" class="font-normal">New Message</Label>
          </div>
          <div v-for="event in comingSoon" :key="event.id" class="flex items-center gap-3 opacity-50">
            <Checkbox :id="event.id" :model-value="false" disabled class="disabled:opacity-100" />
            <Label :for="event.id" class="cursor-not-allowed font-normal">{{ event.label }} (coming soon)</Label>
          </div>
        </div>

        <div class="space-y-3">
          <p class="text-sm font-medium">
            Chats
          </p>
          <ScopeModeRadio
            v-model="allChats"
            name="webhook-chats"
            all-label="All chats"
            some-label="Only selected chats"
            :bulk="picker.bulk.value"
            @bulk="picker.applyBulk($event)"
          />
          <div v-if="!allChats" class="flex h-96 min-w-0 flex-col">
            <ChatPicker :picker="picker" search-label="Search conversations" addable />
          </div>
        </div>

        <div class="space-y-2">
          <p class="text-sm font-medium">
            Header <span class="font-normal text-muted-foreground">(optional)</span>
          </p>
          <div class="grid gap-2 sm:grid-cols-2">
            <Input v-model="headerName" aria-label="Header name" placeholder="X-Api-Key" autocomplete="off" />
            <Input
              v-model="headerValue"
              type="password"
              aria-label="Header value"
              :placeholder="storedHeader ? 'Leave empty to keep the value' : 'Value'"
              autocomplete="new-password"
            />
          </div>
          <p class="text-xs text-muted-foreground">
            Sent with every request, so your URL can refuse everyone else.
          </p>
        </div>

        <div class="space-y-3">
          <p class="text-sm font-medium">
            Advanced Options
          </p>
          <div class="flex items-start gap-3">
            <Checkbox id="webhook-text-only" v-model="textOnly" class="mt-0.5" />
            <div>
              <Label for="webhook-text-only" class="font-normal">Text messages only</Label>
              <p class="mt-0.5 text-xs text-muted-foreground">
                Leaves out photos, voice notes, files, polls and everything else.
              </p>
            </div>
          </div>
          <div class="flex items-start gap-3">
            <Checkbox id="webhook-ids-only" v-model="idsOnly" class="mt-0.5" />
            <div>
              <Label for="webhook-ids-only" class="font-normal">Send IDs only</Label>
              <p class="mt-0.5 text-xs text-muted-foreground">
                Leaves out message text, contact and chat names, and file names. Your AI can read
                the message by its chat and ID.
              </p>
            </div>
          </div>
          <div class="flex items-start gap-3">
            <Checkbox id="webhook-file-links" v-model="fileUrls" class="mt-0.5" :disabled="!fileLinks" />
            <div class="min-w-0 flex-1">
              <Label for="webhook-file-links" class="font-normal">Include File Download URL</Label>
              <p class="mt-0.5 text-xs text-muted-foreground">
                <template v-if="!fileLinks">
                  Not available: this server has no address set for download links.
                </template>
                <template v-else-if="headerName.trim()">
                  Downloads must send the header above.
                </template>
                <template v-else>
                  Set a header above to additionally secure the download link.
                </template>
              </p>
              <div v-if="fileUrls" class="mt-2 flex items-center gap-2">
                <Label for="webhook-file-expiry" class="text-xs font-normal">Link expires after</Label>
                <Select v-model="fileUrlHours">
                  <SelectTrigger id="webhook-file-expiry" size="sm" class="w-32">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem v-for="hours in expiryChoices" :key="hours" :value="String(hours)">
                      {{ hours === 1 ? '1 hour' : `${hours} hours` }}
                    </SelectItem>
                  </SelectContent>
                </Select>
              </div>
            </div>
          </div>
        </div>
      </form>

      <DialogFooter class="items-center">
        <p v-if="missing" class="mr-auto text-xs text-muted-foreground">
          {{ missing }}
        </p>
        <Button type="button" variant="outline" @click="emit('close')">
          Cancel
        </Button>
        <Button type="submit" form="webhook-form" :disabled="busy || Boolean(missing)">
          {{ webhook ? 'Save' : 'Add webhook' }}
        </Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
</template>
