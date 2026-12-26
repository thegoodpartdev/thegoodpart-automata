<script setup lang="ts">
import { Loader2Icon } from '@lucide/vue'

/**
 * Test connection, the step right after a mailbox is added — in setup
 * (welcome.vue) and on the new-connection page. Asks whether the mail server
 * searches inside emails (`POST /imap/test`). Searchable, or no way to tell
 * yet: `done` at once, on to connecting an AI. Not searchable: the warning,
 * and the choice to store email text on our server (#331) before moving on.
 *
 * Runs in the browser only, and reads the sync's verdict first: a reload of
 * this step, or a sync that got there first, logs in to nobody's mailbox again.
 */
const props = defineProps<{ id: string }>()
const emit = defineEmits<{ done: [], gone: [] }>()

interface BodiesUsage {
  enabled: boolean
  orgBytes: number
  limitBytes?: number
}

const phase = ref<'checking' | 'unsupported' | 'failed'>('checking')
const failure = ref('')
const bodies = ref<BodiesUsage>()

async function check(force = false) {
  phase.value = 'checking'
  try {
    if (!force) {
      const mailbox = await $fetch<{
        sync?: { bodySearch?: { verdict: 'supported' | 'unsupported' | 'unknown' } }
        bodies?: BodiesUsage
      }>(`/api/instances/${props.id}/imap`)
      bodies.value = mailbox.bodies
      const known = mailbox.sync?.bodySearch?.verdict
      if (mailbox.bodies?.enabled || known === 'supported') return emit('done')
      if (known === 'unsupported') {
        phase.value = 'unsupported'
        return
      }
    }
    const result = await $fetch<{ verdict: 'supported' | 'unsupported' | 'unknown', bodies: BodiesUsage }>(
      `/api/instances/${props.id}/imap/test`,
      { method: 'POST' },
    )
    bodies.value = result.bodies
    if (result.verdict === 'unsupported') phase.value = 'unsupported'
    else emit('done')
  }
  catch (error) {
    if (isNotFound(error)) return emit('gone')
    failure.value = apiErrorMessage(error, 'The mail server could not be tested.')
    phase.value = 'failed'
  }
}

onMounted(() => check())

const { busy, run } = useApiAction()

async function storeText() {
  const ok = await run(
    () => $fetch(`/api/instances/${props.id}/imap/bodies`, { method: 'PATCH', body: { enabled: true } }),
    {
      success: 'Storing email text. The newest emails become searchable within minutes.',
      failure: 'Could not start storing email text',
    },
  )
  if (ok) emit('done')
}
</script>

<template>
  <Card v-if="phase === 'checking'">
    <CardContent class="flex items-start gap-3 pt-6">
      <Loader2Icon class="mt-0.5 size-5 shrink-0 animate-spin text-muted-foreground" />
      <div class="space-y-1">
        <p class="text-sm font-medium">
          Testing your mail server
        </p>
        <p class="text-sm text-muted-foreground">
          Checking that your AI assistant can search inside your emails. This usually takes a few seconds.
        </p>
      </div>
    </CardContent>
  </Card>

  <div v-else-if="phase === 'unsupported'" class="space-y-4">
    <NoticeCard title="This mail server can't search inside emails">
      <template #description>
        <p class="mt-1 text-sm text-muted-foreground">
          Your AI assistant can find emails by sender, recipient, subject and date, and read any of
          them in full, but it can't find an email by what it says.
        </p>
      </template>
    </NoticeCard>

    <div class="space-y-3">
      <p class="text-sm font-medium">
        Make your emails searchable
      </p>
      <MailTextStorageInfo
        :lead="false"
        :limit-bytes="bodies?.limitBytes"
        :org-bytes="bodies?.orgBytes"
      />
    </div>

    <div class="flex flex-wrap items-center gap-3">
      <Button :disabled="busy" @click="storeText">
        {{ busy ? 'Turning on…' : 'Store email text on server' }}
      </Button>
      <Button variant="ghost" :disabled="busy" @click="emit('done')">
        Continue without it
      </Button>
    </div>
    <p class="text-xs text-muted-foreground">
      You can change this later under Manage on the mailbox's page.
    </p>
  </div>

  <div v-else class="space-y-4">
    <NoticeCard title="Could not test the mail server" tone="error">
      <template #description>
        <p class="mt-1 text-sm text-muted-foreground">
          {{ failure }} The mailbox is connected; this test only checks whether its search can look inside emails.
        </p>
      </template>
    </NoticeCard>
    <div class="flex flex-wrap items-center gap-3">
      <Button @click="check(true)">
        Try again
      </Button>
      <Button variant="ghost" @click="emit('done')">
        Continue
      </Button>
    </div>
  </div>
</template>
