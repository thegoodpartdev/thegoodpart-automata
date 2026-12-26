<script setup lang="ts">
import { useDocumentVisibility, useIntervalFn } from '@vueuse/core'
import { FolderIcon, MailIcon } from '@lucide/vue'
import { toast } from 'vue-sonner'

/**
 * The dashboard for a mailbox.
 *
 * Built like the database panel, not the messaging ones: there is no pairing
 * and no profile. What it has is the sync's state, the folders with how much of
 * each is synced, and the owner's controls — change the credentials, sync
 * now, store email text for search (#331, with its usage beneath), remove the
 * connection.
 *
 * The health shown is the sync's last outcome, not a login made for this page
 * (see `getImapHealth`), so polling it costs the mail server nothing.
 */
const props = withDefaults(defineProps<{
  id: string
  /** Decided by the server; gates presentation only — every hidden control is refused with a 403. */
  canManage?: boolean
}>(), { canManage: false })

interface StatusResponse {
  instance: PublicInstanceRow
  state: ConnectionState
  detail?: string
  error?: string
}

interface MailFolderRow {
  path: string
  name: string
  specialUse?: string
  synced: boolean
  notSyncedBecause?: 'no_uidvalidity'
  serverMessages?: number
  syncedMessages: number
  unread: number
  lastSyncedAt?: string
  history: { complete: boolean, stopped?: 'days' | 'count', oldestSyncedAt?: string }
}

interface MailboxResponse {
  sync?: {
    lastAttemptAt?: string
    lastSuccessAt?: string
    lastError?: string
    authFailed: boolean
    bodySearch?: { verdict: 'supported' | 'unsupported' | 'unknown', checkedAt: string }
  }
  folders: MailFolderRow[]
  limits: { days: number, max: number }
  bodies?: MailBodyUsage
}

/** imap-db.ts `MailBodyUsage`. */
interface MailBodyUsage {
  enabled: boolean
  emails: number
  stored: number
  noText: number
  dropped: number
  pending: number
  bytes: number
  orgBytes: number
  limitBytes?: number
  storedSince?: string
}

const id = computed(() => props.id)

const { data, refresh } = await useFetch<StatusResponse>(() => `/api/instances/${id.value}`)
const { data: mailbox, refresh: refreshMailbox } = await useFetch<MailboxResponse>(
  () => `/api/instances/${id.value}/imap`,
  { lazy: true },
)

const state = computed<ConnectionState>(() => data.value?.state ?? 'unknown')
const connected = computed(() => state.value === 'open')

const syncedFolders = computed(() => (mailbox.value?.folders ?? []).filter(f => f.synced))
const totalSynced = computed(() => syncedFolders.value.reduce((sum, f) => sum + f.syncedMessages, 0))
const backfilling = computed(() => syncedFolders.value.some(f => !f.history.complete && !f.history.stopped))
/** The sync found that this server's SEARCH never finds words in message text (#330). */
const bodySearchUnsupported = computed(() => mailbox.value?.sync?.bodySearch?.verdict === 'unsupported')
/** Email text storage (#331): on, `text` searches what is stored here and the server's search no longer matters. */
const bodies = computed(() => mailbox.value?.bodies)
const storingText = computed(() => bodies.value?.enabled ?? false)
/** How far storing has got, one line. */
const storedLine = computed(() => {
  const usage = bodies.value
  if (!usage) return ''
  const parts = [
    `${usage.stored.toLocaleString()} of ${usage.emails.toLocaleString()} emails stored`,
    usage.pending ? `${usage.pending.toLocaleString()} not stored yet` : '',
    usage.noText ? `${usage.noText.toLocaleString()} without text` : '',
    usage.dropped ? `${usage.dropped.toLocaleString()} dropped for room` : '',
  ]
  return `${parts.filter(Boolean).join(' · ')}.`
})
// Billing is an admin's page (UpgradeLink's rule); nothing to buy without one.
const { billing } = usePlan()
const { isAdmin } = useSession()

// A database read on our side only, so a steadier poll than Postgres' is fine;
// still paused behind a hidden tab.
const visibility = useDocumentVisibility()
useIntervalFn(() => {
  if (visibility.value === 'hidden') return
  refresh()
  refreshMailbox()
}, 15_000)

function folderProgress(folder: MailFolderRow): string {
  if (folder.notSyncedBecause === 'no_uidvalidity') return 'Not synced · the mail server gives this folder no stable message ids'
  if (!folder.synced) return 'Not synced'
  const synced = folder.syncedMessages.toLocaleString()
  if (folder.history.complete) return `${synced} synced`
  if (folder.history.stopped === 'days') return `${synced} synced · older than ${mailbox.value?.limits.days} days skipped`
  if (folder.history.stopped === 'count') return `${synced} synced · limit reached`
  const total = folder.serverMessages === undefined ? '' : ` of ~${folder.serverMessages.toLocaleString()}`
  return `${synced}${total} synced · syncing older mail`
}

function ago(iso: string | undefined): string {
  return iso ? timeAgo(iso) : 'never'
}

const { busy, run } = useApiAction()
const editing = ref(false)
const credentials = ref<ImapCredentials>(emptyImapCredentials())

async function saveCredentials() {
  const body = imapCredentialsBody(credentials.value)
  if (!body) return
  await run(
    async () => {
      await $fetch(`/api/instances/${id.value}/imap`, { method: 'PATCH', body })
      credentials.value = emptyImapCredentials()
      editing.value = false
      await refresh()
      await refreshMailbox()
    },
    {
      success: 'Credentials updated. Existing tokens keep working.',
      // The server's message says what the mail server refused.
      failure: 'Could not update the credentials',
    },
  )
}

async function setTextStorage(enabled: boolean) {
  await run(
    async () => {
      await $fetch(`/api/instances/${id.value}/imap/bodies`, { method: 'PATCH', body: { enabled } })
      await refreshMailbox()
    },
    {
      success: enabled
        ? 'Storing email text. The newest emails become searchable within minutes.'
        : 'Stopped storing email text. The stored text was deleted.',
      failure: enabled ? 'Could not start storing email text' : 'Could not stop storing email text',
    },
  )
}

async function syncNow() {
  const result = await run(
    () => $fetch<{ started: boolean }>(`/api/instances/${id.value}/imap/sync`, { method: 'POST' }),
    { failure: 'Could not start a sync' },
  )
  if (!result) return
  // Not started means another run holds the mailbox — already doing the work.
  toast.success(result.started ? 'Sync started.' : 'A sync is already running for this mailbox.')
  setTimeout(() => {
    refresh()
    refreshMailbox()
  }, 3000)
}
</script>

<template>
  <div class="space-y-8">
    <InstanceHeader
      :id="id"
      :label="data?.instance.label"
      :can-manage="canManage"
      :state="state"
      kind="imap"
      @renamed="refresh()"
    >
      <p class="truncate font-mono text-sm text-muted-foreground">
        {{ data?.instance.target || 'No credentials stored' }}
      </p>
    </InstanceHeader>

    <!-- ── sync ────────────────────────────────────────────────────────── -->
    <Card>
      <CardContent class="flex items-start gap-3 pt-6">
        <MailIcon class="mt-0.5 size-5 shrink-0 text-muted-foreground" />
        <div class="min-w-0 space-y-1">
          <template v-if="data?.error">
            <p class="text-sm font-medium">
              Sync failing
            </p>
            <p class="text-sm text-muted-foreground">
              {{ data.error }}
            </p>
          </template>
          <p v-else class="text-sm font-medium">
            {{ data?.detail || 'Waiting for the first sync' }}
          </p>
          <p class="text-sm text-muted-foreground tabular-nums">
            {{ totalSynced.toLocaleString() }} emails in {{ syncedFolders.length }} folders
            <!-- The healthy line above already says when; a failing one does not. -->
            <template v-if="data?.error">
              · last synced {{ ago(mailbox?.sync?.lastSuccessAt) }}
            </template>
            <template v-if="backfilling">
              · older mail still syncing
            </template>
          </p>
          <p class="text-xs text-muted-foreground">
            Headers sync every two minutes, going back up to {{ mailbox?.limits.days ?? 365 }} days.
            <template v-if="storingText">
              Email text is also stored here, encrypted, for search. Attachments stay on your mail
              server and are fetched only when your AI assistant asks for them.
            </template>
            <template v-else>
              Message bodies and attachments stay on your mail server and are fetched only when
              your AI assistant asks for them.
            </template>
          </p>
        </div>
      </CardContent>
    </Card>

    <NoticeCard v-if="bodySearchUnsupported && !storingText" title="This mail server can't search inside emails">
      <template #description>
        <div class="mt-1 space-y-2">
          <p class="text-sm text-muted-foreground">
            Your mail server's search ignores the text of messages, so your AI assistant can't find an
            email by what it says. It can still find emails by sender, recipient, subject and date, and
            read any of them in full.
          </p>
          <p class="text-sm text-muted-foreground">
            <span class="font-medium text-foreground">What to do:</span> when you ask for an email by
            its content, add who sent it, a word from its subject or roughly when it arrived. Your
            assistant narrows the list with those, then reads the candidates to find the one you mean.
          </p>
          <template v-if="canManage">
            <p class="text-sm text-muted-foreground">
              <span class="font-medium text-foreground">Or store your email text here,</span> encrypted,
              and your assistant can search inside your emails.
            </p>
            <!-- The same switch as under Manage, here where the problem is read. -->
            <MailTextStorageToggle
              v-if="bodies"
              :enabled="storingText"
              unsupported
              :limit-bytes="bodies.limitBytes"
              :org-bytes="bodies.orgBytes"
              :disabled="busy"
              @change="setTextStorage"
            />
          </template>
          <p v-else class="text-sm text-muted-foreground">
            A manager of this connection can turn on Store email text on server, so your assistant
            can search inside emails.
          </p>
          <p class="text-xs text-muted-foreground">
            Checked {{ ago(mailbox?.sync?.bodySearch?.checkedAt) }}{{ canManage ? '; Sync now checks again.' : '.' }}
          </p>
        </div>
      </template>
    </NoticeCard>

    <!-- ── folders ─────────────────────────────────────────────────────── -->
    <section class="space-y-3">
      <h2 class="font-heading text-lg font-semibold">
        Folders
      </h2>
      <p class="text-sm text-muted-foreground">
        A connector token can be limited to some of these when you create it.
        All Mail, Junk and Trash are not synced.
      </p>

      <div v-if="!mailbox" class="space-y-2">
        <Skeleton class="h-9 w-full" />
        <Skeleton class="h-9 w-full" />
      </div>

      <p v-else-if="!mailbox.folders.length" class="rounded-md border p-4 text-sm text-muted-foreground">
        No folders yet. They appear after the first sync, a minute or two after the
        mailbox is connected.
      </p>

      <div v-else class="rounded-md border">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Folder</TableHead>
              <TableHead class="text-right">
                Unread
              </TableHead>
              <TableHead>Synced</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            <TableRow v-for="folder in mailbox.folders" :key="folder.path" :class="!folder.synced && 'opacity-60'">
              <TableCell class="text-sm">
                <div class="flex items-center gap-2">
                  <FolderIcon class="size-3.5 shrink-0 text-muted-foreground" />
                  <span class="truncate">{{ folder.path }}</span>
                </div>
              </TableCell>
              <TableCell class="text-right text-sm tabular-nums text-muted-foreground">
                {{ folder.synced ? folder.unread.toLocaleString() : '—' }}
              </TableCell>
              <TableCell class="text-sm tabular-nums text-muted-foreground">
                {{ folderProgress(folder) }}
              </TableCell>
            </TableRow>
          </TableBody>
        </Table>
      </div>
    </section>

    <Separator />

    <!-- Always shown, so a token can be revoked while the mailbox is failing. -->
    <McpTokens
      :instance-id="id"
      kind="imap"
      :connection-label="data?.instance.label"
      :connected="connected"
      :can-manage="canManage"
    />

    <template v-if="canManage">
      <Separator />

      <!-- ── controls ──────────────────────────────────────────────────── -->
      <section class="space-y-4">
        <h2 class="font-heading text-lg font-semibold">
          Manage
        </h2>

        <div v-if="editing" class="max-w-xl space-y-2 rounded-md border p-4">
          <ImapCredentialsInput v-model="credentials" id-prefix="new-imap" />
          <p class="text-xs text-muted-foreground">
            Checked by logging in before it is saved. Every connector token keeps
            working. If this is a different mailbox, everything synced from the old
            one is deleted.
          </p>
          <div class="flex gap-2 pt-1">
            <Button :disabled="busy || !imapCredentialsBody(credentials)" @click="saveCredentials">
              {{ busy ? 'Checking…' : 'Save' }}
            </Button>
            <Button variant="ghost" :disabled="busy" @click="editing = false; credentials = emptyImapCredentials()">
              Cancel
            </Button>
          </div>
        </div>

        <div class="flex flex-wrap gap-3">
          <Button v-if="!editing" variant="outline" :disabled="busy" @click="editing = true">
            Change credentials
          </Button>
          <Button variant="outline" :disabled="busy" @click="syncNow">
            Sync now
          </Button>

          <MailTextStorageToggle
            v-if="bodies"
            :enabled="storingText"
            :unsupported="bodySearchUnsupported"
            :limit-bytes="bodies.limitBytes"
            :org-bytes="bodies.orgBytes"
            :disabled="busy"
            @change="setTextStorage"
          />

          <AssignConnectionDialog :id="id" kind="imap" />

          <DeleteConnectionDialog :id="id" :label="data?.instance.label" kind="imap" />
        </div>

        <!-- Storage this mailbox's email text uses (#331): only while it is on. -->
        <div v-if="storingText && bodies" class="max-w-md space-y-1.5">
          <p class="text-sm font-medium">
            Storage
          </p>
          <p class="text-sm text-muted-foreground tabular-nums">
            {{ storedLine }}
          </p>
          <template v-if="bodies.limitBytes">
            <StorageBar :used="bodies.orgBytes" :limit="bodies.limitBytes" />
            <p class="text-xs text-muted-foreground tabular-nums">
              {{ formatSize(bodies.orgBytes) }} of {{ formatSize(bodies.limitBytes) }} used by your organization.
              <template v-if="bodies.storedSince">
                Full: text of emails older than {{ new Date(bodies.storedSince).toLocaleDateString() }} isn't kept.
              </template>
              <NuxtLink v-if="billing && isAdmin" to="/billing" class="underline underline-offset-2">
                Get more storage
              </NuxtLink>
            </p>
          </template>
          <p v-else class="text-xs text-muted-foreground tabular-nums">
            {{ formatSize(bodies.bytes) }} stored for this mailbox.
          </p>
        </div>
      </section>
    </template>
  </div>
</template>
