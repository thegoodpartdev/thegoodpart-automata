<script setup lang="ts">
import { PlusIcon } from '@lucide/vue'
import { createReusableTemplate } from '@vueuse/core'
import { toast } from 'vue-sonner'

const props = withDefaults(defineProps<{
  instanceId: string
  kind: InstanceKind
  /** The connection's own name: names the server in the user's AI ("Connect an AI" steps). */
  connectionLabel?: string
  connected?: boolean
  /**
   * Whether this viewer manages the connection — an admin, or the member who
   * created it.
   *
   * A manager mints tokens, edits their scope, and sees every token on the
   * connection with who holds it. A member sees only their own and may revoke or
   * rotate them — destroying or replacing your own credential must never need
   * someone else's approval, and widening one must always be theirs.
   *
   * Presentation only: the server refuses each of these independently.
   */
  canManage?: boolean
  /**
   * First-run setup (pages/welcome.vue): the create flow alone, inline and open
   * from the start, with no token list, heading or dialog around it. Its Cancel
   * reads "Skip for now" and emits `skip`. Once created, "Which AI do you use?"
   * takes its place, inline too, its footer the `done` slot.
   */
  setup?: boolean
}>(), { canManage: false, setup: false })

/**
 * `created`: a connection for an AI was created (the "Which AI do you use?"
 * dialog is open now). `skip`: setup's "Skip for now". First-run setup
 * (pages/welcome.vue) follows both.
 */
const emit = defineEmits<{ created: [], skip: [] }>()

/** The create flow, written once: a dialog on the dashboard, inline in setup. */
const [DefineCreateFlow, ReuseCreateFlow] = createReusableTemplate()

const { user, isAdmin } = useSession()

/** Whether a new token starts with the read tools only (`startsReadOnly` in useTokenScope.ts). */
const readOnlyStart = computed(() => startsReadOnly(props.kind))

/**
 * A new token's starting scope depends on the kind.
 *
 * A WhatsApp or Telegram token starts open, as it always has. A Postgres or
 * mailbox token starts read-only — every read tool, no write tool (`run-statement`,
 * `create-email-draft`) — because the two mistakes do not
 * cost the same: a token that turns out to need writes is one edit away, and one
 * that turns out not to have needed them may already have made some.
 *
 * The read tools come from the server, since only it knows which exist.
 */
// Read on every load: it seeds a read-only token's default scope, and it names
// the opt-in actions the token list's scope summaries must account for ("All
// actions" leaves them out). An in-memory read on the server, no backend call.
const { data: toolCatalogue } = await useToolCatalogue(props.instanceId)
const catalogueTools = computed(() => toolCatalogue.value?.tools)

function initialScope(): TokenScope {
  return defaultScopeFor(props.kind, toolCatalogue.value?.tools)
}

/**
 * Seed the default selection when the catalogue lands.
 *
 * Without this, opening the dialog before the fetch settles produced
 * `{ all_tools: false, tool_names: [] }` — which `scopeSchema` refuses with
 * "Select at least one action", so Create failed with a validation error the
 * user did nothing to cause.
 */
watch(toolCatalogue, (catalogue) => {
  if (!createOpen.value || !readOnlyStart.value || !catalogue) return
  if (newScope.value.all_tools || newScope.value.tool_names.length > 0) return
  newScope.value = initialScope()
})

interface TokenRow {
  id: string
  label: string
  created?: string
  last_used_at?: string
  expires_at?: string
  revoked: boolean
  expired: boolean
  /** The email is present only for a manager; another member's own list carries none. */
  assignedTo: { id: string, email?: string }
  scope: TokenScope
  send_disclaimer?: string
  /** Absent when the server could not read them; empty when none were seen. */
  clients?: TokenClient[]
  /** Set when a member asked for this token rather than a manager minting it. */
  request?: { requestedAt?: string, status: 'pending' | 'approved' | 'declined', requestedExpiry?: ExpiryChoice }
  /** False until the holder of an approved request has taken its secret. */
  secretIssued: boolean
  /**
   * Set when an app signed in for this token (OAuth): it has no secret anyone
   * was shown, so there is none to get, replace or paste into a connector.
   */
  oauthClient?: { name?: string, host: string, verified: boolean }
}

const EXPIRY_AFTER_APPROVAL_WORDS: Record<ExpiryChoice, string> = {
  '30d': '30 days after approval',
  '90d': '90 days after approval',
  '1y': '1 year after approval',
  'never': 'Never',
}

const isPending = (token: TokenRow) => token.request?.status === 'pending' && !token.revoked
/**
 * No AI has connected with it yet: no secret was ever generated and no app
 * signed in. What "Connect an AI" makes while OAuth is on, and an
 * approved request. Signing in collects it; Generate token gives it a secret.
 */
const notConnected = (token: TokenRow) => !token.secretIssued && !isPending(token) && !token.revoked && !token.expired

/** "Claude (claude.ai)", or the host alone when the app gave no name. */
function signedInFrom(client: NonNullable<TokenRow['oauthClient']>): string {
  return client.name && client.name !== client.host ? `${client.name} (${client.host})` : client.host
}

const { data, refresh, status } = await useFetch<{ tokens: TokenRow[] }>(
  () => `/api/instances/${props.instanceId}/tokens`,
)

const createOpen = ref(false)
const newLabel = ref('')
const newExpiry = ref<ExpiryChoice>('90d')
const newScope = ref<TokenScope>(openScope())
/** On for every new token (see openCreate); the owner may turn it off. */
const newDisclaimer = ref<string | null>(DEFAULT_SEND_DISCLAIMER)
/** The plaintext in the token popup (RevealTokenDialog); null when it is closed. */
const revealed = ref<string | null>(null)
/** Which token is mid-revoke, so only that row's button is disabled. */
const revoking = ref<string | null>(null)

const editing = ref<TokenRow | null>(null)
const editLabel = ref('')
const editScope = ref<TokenScope>(openScope())
const editDisclaimer = ref<string | null>(null)
/** Set when the edit dialog is approving a request rather than editing a token. */
const approving = ref(false)
const approveExpiry = ref<ExpiryChoice>('90d')

const { busy: creating, run: runCreate } = useApiAction()
const { busy: saving, run: runSave } = useApiAction()
const { run: runRevoke } = useApiAction()
const { busy: generating, run: runGenerate } = useApiAction()

/**
 * Who a manager may issue a token to.
 *
 * Fetched only for a manager, and only for the create dialog. The server refuses
 * a token for someone who cannot reach the connection — it would be born dead —
 * so the picker offers exactly the people who can.
 */
const { data: assignable, refresh: refreshAssignable } = await useFetch<{
  members: { userId: string, email: string, role: OrgRole, assigned: boolean, implicit: boolean }[]
}>(() => `/api/instances/${props.instanceId}/assignments`, { immediate: false })

const newAssignee = ref<string>('')

const assigneeOptions = computed(() =>
  (assignable.value?.members ?? []).filter(m => m.implicit || m.assigned),
)

/** The basics as the review step lists them. */
const createBasics = computed(() => [
  { label: 'Name', value: newLabel.value.trim() || '—' },
  ...(assigneeOptions.value.length > 1
    ? [{ label: 'Issued to', value: assigneeOptions.value.find(m => m.userId === newAssignee.value)?.email ?? '—' }]
    : []),
  { label: 'Expires', value: EXPIRY_WORDS[newExpiry.value] },
])
const editBasics = computed(() => [
  { label: 'Name', value: editLabel.value.trim() || '—' },
  ...(approving.value ? [{ label: 'Expires', value: EXPIRY_AFTER_APPROVAL_WORDS[approveExpiry.value] }] : []),
])

/** The connection whose "Which AI do you use?" dialog is open. */
const howTo = ref<TokenRow | null>(null)
/** Its plaintext, while one is known: from creating it or Generate token. Gone when the dialog closes. */
const howToToken = ref<string | null>(null)
/** Opened by creating it, rather than from its row. */
const howToJustCreated = ref(false)
/** Asking before Generate token replaces a token generated earlier. */
const confirmReplace = ref(false)
const clientsOf = ref<TokenRow | null>(null)
/** Whose tool-call history is open. See ToolCallsDialog. */
const callsOf = ref<TokenRow | null>(null)

/** The line under a token's name: its clients by name, newest session first. */
function clientSummary(token: TokenRow) {
  const distinct = distinctClients(token.clients ?? [])
  const shown = distinct.slice(0, 2).map(clientLabel).join(' · ')
  return distinct.length > 2 ? `${shown} +${distinct.length - 2} more` : shown
}

function openHowTo(token: TokenRow, plaintext: string | null = null, justCreated = false) {
  howTo.value = token
  howToToken.value = plaintext
  howToJustCreated.value = justCreated
}

function closeHowTo() {
  howTo.value = null
  howToToken.value = null
}

/**
 * Whether this viewer may generate a token for the open connection, and if
 * not, why — shown where the button would be.
 *
 * Only its holder: the first secret anyone sees for a connection issued to a
 * colleague is theirs to take, and an app that signed in has no secret to
 * replace (rotate refuses it).
 */
const generateBlock = computed<string | undefined>(() => {
  const token = howTo.value
  if (!token) return undefined
  if (token.oauthClient) {
    return `This AI signed in from ${signedInFrom(token.oauthClient)}, so it has no token. `
      + (props.canManage
        ? 'To use a token instead, connect an AI again.'
        : 'To use a token instead, ask to connect an AI again.')
  }
  if (token.expired) return 'This has expired. Connect the AI again instead.'
  if (token.assignedTo.id !== user.value?.id) {
    return `Only ${token.assignedTo.email || 'the person it is for'} can generate a token for this AI.`
  }
  return undefined
})

/** Generate token: asks first when it would replace one generated earlier. */
function requestGenerate() {
  if (howTo.value?.secretIssued) confirmReplace.value = true
  else generate()
}

/**
 * Issue a secret for the open connection (rotate), keeping its permissions.
 *
 * The plaintext is in the response and nowhere else, so it goes straight to
 * the popup and into the steps behind it rather than through a refetch.
 */
async function generate() {
  confirmReplace.value = false
  const token = howTo.value
  if (!token) return
  const result = await runGenerate(
    () => $fetch<{ token: string }>(`/api/tokens/${token.id}/rotate`, { method: 'POST' }),
    { failure: 'Could not generate a token' },
  )
  if (!result) return
  howToToken.value = result.token
  // Setup shows the steps inline, token included: no popup on top of them.
  if (!props.setup) revealed.value = result.token
  howTo.value = { ...token, secretIssued: true }
  await refresh()
}

/**
 * Reset the form every time the dialog opens. Without this, a scope abandoned on
 * a previous open is what the next token is minted with.
 */
function openCreate() {
  // Setup skips the basics step, so it starts from these. The name can be
  // changed later under Edit permissions; the expiry only by a new token.
  newLabel.value = props.setup ? 'First Token' : ''
  newExpiry.value = props.setup ? 'never' : '90d'
  newScope.value = initialScope()
  // On by default for every new token (owner can turn it off): people receiving
  // an agent's messages should be able to tell. Existing tokens keep theirs.
  newDisclaimer.value = DEFAULT_SEND_DISCLAIMER
  newAssignee.value = user.value?.id ?? ''
  createOpen.value = true
  if (props.canManage) refreshAssignable()
}

function startEdit(token: TokenRow, approve = false) {
  approving.value = approve
  approveExpiry.value = token.request?.requestedExpiry ?? '90d'
  editing.value = token
  editLabel.value = token.label
  // Copied, not referenced — cancelling must not leave the table showing edits
  // that were never saved. Deep, and without naming the array fields: a fifth
  // scope axis would otherwise be shared by reference and silently editable.
  editScope.value = structuredClone(token.scope)
  editDisclaimer.value = token.send_disclaimer ?? null
}

async function saveEdit() {
  const token = editing.value
  if (!token) return

  const approve = approving.value
  await runSave(
    async () => {
      const edited = scopeForSubmit(editScope.value, catalogueTools.value)
      const scope = { ...edited, label: editLabel.value, send_disclaimer: disclaimerToSubmit(edited, props.kind, editDisclaimer.value, catalogueTools.value) }
      if (approve) {
        await $fetch(`/api/tokens/${token.id}/approve`, { method: 'POST', body: { ...scope, expiry: approveExpiry.value } })
        track('token_approved', { connection_id: props.instanceId, kind: props.kind, token_id: token.id, expiry: approveExpiry.value })
      }
      else {
        await $fetch(`/api/tokens/${token.id}`, { method: 'PATCH', body: scope })
      }
      editing.value = null
      await refresh()
    },
    {
      success: approve
        ? 'Request approved. They can now connect their AI from this page.'
        : 'Permissions updated. The AI already connected keeps working.',
      // The server rejects an empty allowlist or name by name — "Select at
      // least one action", "Give the token a name" — which is the whole point
      // of showing its message here.
      failure: approve ? 'Could not approve the request' : 'Could not update the permissions',
    },
  )
}

/**
 * Ask a manager for a token. Nothing is revealed: a request authenticates
 * nothing until approved, and the secret is collected afterwards ("Get token").
 */
async function request() {
  const scope = scopeForSubmit(newScope.value, catalogueTools.value)
  const result = await runCreate(
    () => $fetch<{ notified: number }>(`/api/instances/${props.instanceId}/token-requests`, {
      method: 'POST',
      body: {
        label: newLabel.value,
        expiry: newExpiry.value,
        ...scope,
        send_disclaimer: disclaimerToSubmit(scope, props.kind, newDisclaimer.value, catalogueTools.value),
      },
    }),
    { failure: 'Could not send the request' },
  )
  if (!result) return
  track('token_requested', { connection_id: props.instanceId, kind: props.kind, expiry: newExpiry.value })
  toast.success(result.notified
    ? 'Request sent. Once it is approved, connect your AI from this page.'
    : 'Request saved. Whoever manages this connection will see it here; once it is approved, connect your AI from this page.')
  createOpen.value = false
  await refresh()
}

async function create() {
  const scope = scopeForSubmit(newScope.value, catalogueTools.value)

  const result = await runCreate(
    () => $fetch<{ token: string | null, record: TokenRow }>(`/api/instances/${props.instanceId}/tokens`, {
      method: 'POST',
      body: {
        label: newLabel.value,
        expiry: newExpiry.value,
        assignedTo: newAssignee.value || undefined,
        ...scope,
        send_disclaimer: disclaimerToSubmit(scope, props.kind, newDisclaimer.value, catalogueTools.value),
      },
    }),
    { failure: 'Could not connect the AI' },
  )
  if (!result) return
  track('token_created', {
    connection_id: props.instanceId,
    kind: props.kind,
    expiry: newExpiry.value,
    all_tools: scope.all_tools,
    // Ordinary actions only: under "All actions" tool_names holds just opt-in tools.
    tool_count: scope.all_tools ? 0 : scope.tool_names.length,
    all_chats: scope.all_chats,
    all_tables: scope.all_tables,
    for_other_member: Boolean(newAssignee.value) && newAssignee.value !== user.value?.id,
  })

  // Next: which AI do you use? While OAuth is on there is no plaintext — the
  // AI signs in, or a token is generated from the steps. Otherwise the
  // plaintext exists only in this response, so the popup and the steps get
  // the value in hand rather than a refetch.
  // The create answer names the holder by id only; the picker knows the address.
  const holder = result.record.assignedTo
  openHowTo({
    ...result.record,
    assignedTo: { ...holder, email: holder.email ?? assigneeOptions.value.find(m => m.userId === holder.id)?.email },
  }, result.token, true)
  // Setup shows the steps inline, token included: no popup on top of them.
  if (!props.setup) revealed.value = result.token
  createOpen.value = false
  newLabel.value = ''
  newScope.value = openScope()
  emit('created')
  await refresh()
}

async function revoke(id: string) {
  revoking.value = id
  await runRevoke(
    async () => {
      await $fetch(`/api/tokens/${id}`, { method: 'DELETE' })
      track('token_revoked', { connection_id: props.instanceId, kind: props.kind, token_id: id })
      await refresh()
    },
    {
      success: 'Disconnected',
      // A generic: this answers 404 for a token that is already gone, and
      // "Not found" is not a useful thing to show someone.
      failure: 'Could not disconnect it',
      preferServerMessage: false,
    },
  )
  revoking.value = null
}

function statusOf(token: TokenRow) {
  if (token.request?.status === 'declined') return { label: 'Declined', variant: 'outline' as const }
  if (isPending(token)) return { label: 'Awaiting approval', variant: 'secondary' as const }
  if (token.revoked) return { label: 'Disconnected', variant: 'outline' as const }
  if (notConnected(token)) return { label: 'Not connected yet', variant: 'secondary' as const }
  if (token.expired) return { label: 'Expired', variant: 'outline' as const }
  return { label: 'Active', variant: 'default' as const }
}

// Setup shows the create flow from the start. Last, so everything openCreate
// reaches (refreshAssignable among it) is declared.
if (props.setup) openCreate()
</script>

<template>
  <section class="space-y-4">
    <!-- Setup has no list yet, and its own heading (pages/welcome.vue). -->
    <template v-if="!setup">
    <div class="flex items-end justify-between gap-4">
      <div>
        <h2 class="font-heading text-lg font-semibold">
          Connect your AI
        </h2>
        <p class="text-sm text-muted-foreground">
          Link Claude, ChatGPT or another AI assistant. Each one reaches only this
          {{ describeKind(kind) }}, and only what you allow.
        </p>
        <p v-if="connected === false" class="mt-1 text-sm text-muted-foreground">
          <template v-if="kind === 'postgres'">
            This database is not reachable, so connected AIs cannot read or write
            anything until it is. You can still disconnect them.
          </template>
          <template v-else-if="kind === 'whatsapp'">
            This account is not connected, so connected AIs cannot send or read
            anything until you pair it again. You can still disconnect them.
          </template>
          <template v-else-if="kind === 'telegram'">
            This account is not connected, so connected AIs cannot send or read
            anything until it is linked again. You can still disconnect them.
          </template>
          <template v-else-if="kind === 'imap'">
            This mailbox is not syncing, so connected AIs see only what was synced
            before and cannot open emails or attachments until it works again.
            You can still disconnect them.
          </template>
        </p>
      </div>

      <!-- Creating is manager-only: what a connection's AI may reach is the
           manager's decision, and any other member who could create one could
           grant themselves any scope the connection has. -->
      <Button v-if="canManage" size="sm" @click="openCreate()">
        <PlusIcon class="size-4" />
        Connect an AI
      </Button>
      <!-- Anyone else asks: the request is reviewed, and its scope may be
           changed, by whoever manages the connection. -->
      <Button v-else size="sm" variant="outline" @click="openCreate()">
        <PlusIcon class="size-4" />
        Ask to connect an AI
      </Button>
    </div>

    <Card>
      <CardContent class="p-0">
        <div v-if="status === 'pending'" class="space-y-2 p-6">
          <Skeleton class="h-5 w-full" />
          <Skeleton class="h-5 w-2/3" />
        </div>

        <p v-else-if="!data?.tokens?.length" class="p-6 text-sm text-muted-foreground">
          <template v-if="canManage">
            No AI connected yet.
          </template>
          <template v-else>
            No AI connected yet. Ask to connect one, and whoever manages this
            {{ describeKind(kind) }} can approve it.
          </template>
        </p>

        <Table v-else>
          <TableHeader>
            <TableRow>
              <TableHead>Name</TableHead>
              <TableHead>Created</TableHead>
              <!-- The last tool call. A client's last session is in the
                   clients dialog; they differ, and both are labelled. -->
              <TableHead>Last used</TableHead>
              <TableHead>Expires</TableHead>
              <TableHead>Permissions</TableHead>
              <TableHead>Status</TableHead>
              <TableHead class="w-0" />
            </TableRow>
          </TableHeader>
          <TableBody>
            <TableRow v-for="token in data.tokens" :key="token.id">
              <TableCell class="font-medium">
                {{ token.label }}
                <!-- Whose it is, for a manager looking at everyone's tokens
                     on this connection. Under the name rather than in its own
                     column: a seventh column pushes the row actions off the
                     edge at ordinary widths. -->
                <div v-if="canManage" class="text-xs font-normal text-muted-foreground">
                  {{ token.assignedTo.id === user?.id ? 'You' : (token.assignedTo.email || 'Unknown holder') }}
                </div>
                <!-- Which MCP clients it was used from, as they named
                     themselves. A hint, not identity — the dialog says so.
                     Capped and wrapping, so a long client name cannot widen
                     the column and push the row actions off the edge. -->
                <button
                  v-if="token.clients?.length"
                  type="button"
                  class="mt-0.5 block max-w-40 text-left text-xs font-normal whitespace-normal text-muted-foreground [overflow-wrap:anywhere] underline-offset-2 hover:underline"
                  @click="clientsOf = token"
                >
                  {{ clientSummary(token) }}
                </button>
                <Badge v-if="token.clients?.some(c => c.newClient)" variant="secondary" class="mt-1">
                  New client
                </Badge>
                <!-- An app that signed in (OAuth) rather than a pasted token.
                     The host is who asked; an unregistered app only named
                     itself, which the title says. -->
                <span
                  v-if="token.oauthClient"
                  class="mt-0.5 block max-w-40 text-xs font-normal whitespace-normal text-muted-foreground [overflow-wrap:anywhere]"
                  :title="token.oauthClient.verified ? undefined : 'Unverified: this app named itself when it registered'"
                >
                  Signed in from {{ signedInFrom(token.oauthClient) }}{{ token.oauthClient.verified ? '' : ' (unverified)' }}
                </span>
              </TableCell>
              <TableCell class="text-muted-foreground">
                {{ formatDate(token.created) }}
              </TableCell>
              <TableCell class="text-muted-foreground">
                <!-- Opens the token's recorded tool calls — admins only, the
                     server refuses everyone else. On the date rather than a row
                     button: the actions column is already as wide as an
                     ordinary screen allows. -->
                <button
                  v-if="token.last_used_at && isAdmin"
                  type="button"
                  class="underline-offset-2 hover:underline"
                  title="Show recorded tool calls"
                  @click="callsOf = token"
                >
                  {{ formatDate(token.last_used_at) }}
                </button>
                <template v-else-if="token.last_used_at">
                  {{ formatDate(token.last_used_at) }}
                </template>
                <template v-else>
                  Never
                </template>
              </TableCell>
              <TableCell class="text-muted-foreground">
                <!-- A request's clock starts at approval. -->
                <template v-if="isPending(token) || token.request?.status === 'declined'">
                  —
                </template>
                <template v-else>
                  {{ token.expires_at ? formatDate(token.expires_at) : 'Never' }}
                </template>
              </TableCell>
              <!-- Wraps: "All tables · all actions except opt-in ones" on one
                   line pushes the row actions off an ordinary laptop width. -->
              <TableCell class="max-w-48 whitespace-normal">
                <span class="text-sm text-muted-foreground">{{ describeScope(token.scope, kind, catalogueTools) }}</span>
              </TableCell>
              <TableCell>
                <Badge :variant="statusOf(token).variant">
                  {{ statusOf(token).label }}
                </Badge>
              </TableCell>
              <TableCell class="whitespace-nowrap">
                <div class="flex items-center justify-end">
                <!-- A request: the manager approves (choosing the scope) or
                     declines; the requester may withdraw it. -->
                <template v-if="isPending(token)">
                  <Button
                    v-if="canManage"
                    size="sm"
                    @click="startEdit(token, true)"
                  >
                    Approve
                  </Button>
                  <AlertDialog>
                    <AlertDialogTrigger as-child>
                      <Button variant="ghost" size="sm" :disabled="revoking === token.id">
                        {{ canManage ? 'Decline' : 'Withdraw' }}
                      </Button>
                    </AlertDialogTrigger>
                    <AlertDialogContent>
                      <AlertDialogHeader>
                        <AlertDialogTitle>{{ canManage ? 'Decline' : 'Withdraw' }} “{{ token.label }}”?</AlertDialogTitle>
                        <AlertDialogDescription>
                          {{ canManage
                            ? 'Nothing is connected. They can send a new request.'
                            : 'The request is cancelled. You can send a new one.' }}
                        </AlertDialogDescription>
                      </AlertDialogHeader>
                      <AlertDialogFooter>
                        <AlertDialogCancel>Cancel</AlertDialogCancel>
                        <AlertDialogAction @click="revoke(token.id)">
                          {{ canManage ? 'Decline' : 'Withdraw' }}
                        </AlertDialogAction>
                      </AlertDialogFooter>
                    </AlertDialogContent>
                  </AlertDialog>
                </template>
                <template v-else-if="!token.revoked">
                  <!-- No New secret or Get token here: a token is generated
                       from How to's "Not working?" steps, the only place one
                       is needed now that AIs can sign in. -->
                  <Button
                    v-if="!token.expired"
                    variant="ghost"
                    size="sm"
                    @click="openHowTo(token)"
                  >
                    How to
                  </Button>
                  <!-- Permissions are manager-only. A holder may revoke, or
                       generate a token, never widen what it reaches. -->
                  <Button
                    v-if="canManage"
                    variant="ghost"
                    size="sm"
                    @click="startEdit(token)"
                  >
                    Edit permissions
                  </Button>
                  <AlertDialog>
                    <AlertDialogTrigger as-child>
                      <Button variant="ghost" size="sm" :disabled="revoking === token.id">
                        Disconnect
                      </Button>
                    </AlertDialogTrigger>
                    <AlertDialogContent>
                      <AlertDialogHeader>
                        <AlertDialogTitle>Disconnect “{{ token.label }}”?</AlertDialogTitle>
                        <AlertDialogDescription>
                          It loses access right away. To use it again, you would
                          connect it again from the start.
                        </AlertDialogDescription>
                      </AlertDialogHeader>
                      <AlertDialogFooter>
                        <AlertDialogCancel>Cancel</AlertDialogCancel>
                        <AlertDialogAction @click="revoke(token.id)">
                          Disconnect
                        </AlertDialogAction>
                      </AlertDialogFooter>
                    </AlertDialogContent>
                  </AlertDialog>
                </template>
                </div>
              </TableCell>
            </TableRow>
          </TableBody>
        </Table>
      </CardContent>
    </Card>
    </template>

    <DefineCreateFlow>
        <TokenSetupFlow
          v-model="newScope"
          v-model:disclaimer="newDisclaimer"
          :instance-id="instanceId"
          :kind="kind"
          :basics="setup ? [] : createBasics"
          :basics-check="newLabel.trim() ? true : 'Add a name.'"
          :skip-basics="setup"
          :submit-label="canManage ? 'Continue' : 'Send request'"
          :busy-label="canManage ? 'Saving…' : 'Sending…'"
          :busy="creating"
          :cancel-label="setup ? 'Skip for now' : 'Cancel'"
          @cancel="setup ? emit('skip') : (createOpen = false)"
          @submit="canManage ? create() : request()"
        >
          <template #basics>
            <div class="space-y-2">
              <Label for="token-label">Name</Label>
              <Input id="token-label" v-model="newLabel" placeholder="Support inbox assistant" />
              <p class="text-xs text-muted-foreground">
                Shown in your list of connected AIs. Name it after who uses it or
                what it's for.
              </p>
            </div>

            <!--
              Only people who already reach this connection are offered: the
              server refuses a token for anyone else, because it would authenticate
              as nobody and answer 401 on every call while still rendering as
              "Active". Assigning the connection is a separate, deliberate act —
              see AssignConnectionDialog.
            -->
            <div v-if="assigneeOptions.length > 1" class="space-y-2">
              <Label for="token-assignee">Issue to</Label>
              <Select v-model="newAssignee">
                <SelectTrigger id="token-assignee">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem
                    v-for="member in assigneeOptions"
                    :key="member.userId"
                    :value="member.userId"
                  >
                    {{ member.email }}{{ member.userId === user?.id ? ' (you)' : '' }}
                  </SelectItem>
                </SelectContent>
              </Select>
              <p class="text-xs text-muted-foreground">
                They connect their own AI with it and can disconnect it, but not
                change what it may do.
              </p>
            </div>

            <div class="space-y-2">
              <Label for="token-expiry">Expires</Label>
              <Select v-model="newExpiry">
                <SelectTrigger id="token-expiry">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem v-for="choice in EXPIRY_CHOICES" :key="choice" :value="choice">
                    {{ EXPIRY_WORDS[choice] }}
                  </SelectItem>
                </SelectContent>
              </Select>
            </div>
          </template>
        </TokenSetupFlow>
    </DefineCreateFlow>

    <!-- Setup: inline, as tall as the dialog so the table and chat lists scroll
         inside it rather than stretching the page. Gone once created. -->
    <Card v-if="setup && createOpen" class="flex h-[min(80vh,42rem)] flex-col overflow-hidden">
      <CardContent class="flex min-h-0 flex-1 flex-col">
        <ReuseCreateFlow />
      </CardContent>
    </Card>

    <Dialog v-else-if="!setup" v-model:open="createOpen">
      <DialogContent class="flex h-[min(90vh,46rem)] flex-col overflow-hidden sm:max-w-2xl">
        <DialogHeader class="shrink-0">
          <DialogTitle>{{ canManage ? 'Connect an AI' : 'Ask to connect an AI' }}</DialogTitle>
          <DialogDescription v-if="canManage">
            A few questions about what your AI may do. Then pick your AI assistant
            to see how to connect it.
          </DialogDescription>
          <DialogDescription v-else>
            Whoever manages this {{ describeKind(kind) }} reviews the request and may
            change what it can do. Once approved, connect your AI from this page.
          </DialogDescription>
        </DialogHeader>

        <ReuseCreateFlow />
      </DialogContent>
    </Dialog>

    <Dialog :open="Boolean(editing)" @update:open="value => { if (!value) editing = null }">
      <DialogContent class="flex h-[min(90vh,46rem)] flex-col overflow-hidden sm:max-w-2xl">
        <DialogHeader class="shrink-0">
          <DialogTitle>{{ approving ? 'Approve' : 'Edit permissions for' }} “{{ editing?.label }}”</DialogTitle>
          <DialogDescription v-if="approving">
            Requested by {{ editing?.assignedTo.email || 'a member' }}. These are the
            permissions they asked for — change anything before approving. They
            connect their AI from this page afterwards.
          </DialogDescription>
          <DialogDescription v-else>
            Changes apply from the AI's next request. The AI already connected keeps
            working; nothing needs setting up again.
          </DialogDescription>
        </DialogHeader>

        <TokenSetupFlow
          v-if="editing"
          :key="editing.id"
          v-model="editScope"
          v-model:disclaimer="editDisclaimer"
          :instance-id="instanceId"
          :kind="kind"
          start-at="review"
          :basics="editBasics"
          :basics-check="editLabel.trim() ? true : 'Add a name.'"
          :submit-label="approving ? 'Approve' : 'Save'"
          busy-label="Saving…"
          :busy="saving"
          @cancel="editing = null"
          @submit="saveEdit"
        >
          <template #basics>
            <div class="space-y-2">
              <Label for="edit-token-label">Name</Label>
              <Input id="edit-token-label" v-model="editLabel" />
            </div>

            <div v-if="approving" class="space-y-2">
              <Label for="approve-token-expiry">Expires</Label>
              <Select v-model="approveExpiry">
                <SelectTrigger id="approve-token-expiry">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem v-for="choice in EXPIRY_CHOICES" :key="choice" :value="choice">
                    {{ EXPIRY_AFTER_APPROVAL_WORDS[choice] }}
                  </SelectItem>
                </SelectContent>
              </Select>
            </div>
          </template>
        </TokenSetupFlow>
      </DialogContent>
    </Dialog>

    <!-- Setup: inline in place of the create flow, and never closed — the
         page moves on from its footer instead. -->
    <HowToConnectDialog
      v-if="!setup || howTo"
      :inline="setup"
      :open="Boolean(howTo)"
      :kind="kind"
      :instance-id="instanceId"
      :connection-label="connectionLabel"
      :label="howTo?.label"
      :scope="howTo?.scope"
      :tools="catalogueTools"
      :token="howToToken"
      :just-created="howToJustCreated"
      :held-by="howTo && howTo.assignedTo.id !== user?.id ? (howTo.assignedTo.email || 'a colleague') : undefined"
      :generate-block="generateBlock"
      :generating="generating"
      @update:open="value => { if (!value) closeHowTo() }"
      @generate="requestGenerate"
    >
      <template v-if="setup" #footer>
        <slot name="done" />
      </template>
    </HowToConnectDialog>

    <AlertDialog v-model:open="confirmReplace">
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Replace the token for “{{ howTo?.label }}”?</AlertDialogTitle>
          <AlertDialogDescription>
            A token was generated for this AI before. A new one replaces it:
            anything still using the old one stops working immediately. What the
            AI may do does not change.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction @click="generate">
            Generate new token
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>

    <ToolCallsDialog
      :open="Boolean(callsOf)"
      :token-id="callsOf?.id"
      :label="callsOf?.label"
      @update:open="value => { if (!value) callsOf = null }"
    />

    <TokenClientsDialog
      :open="Boolean(clientsOf)"
      :label="clientsOf?.label"
      :clients="clientsOf?.clients ?? []"
      @update:open="value => { if (!value) clientsOf = null }"
    />

    <RevealTokenDialog :token="revealed" :kind="kind" @close="revealed = null" />
  </section>
</template>
