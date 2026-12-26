<script setup lang="ts">
/**
 * The OAuth consent screen (#413): an app (ChatGPT, Claude, Cursor…) sent the
 * user here to sign in to one connection. Signed out, the auth middleware
 * sends them through `/login?redirect=` and back.
 *
 * Shows who is asking **by host** — a client's name is whatever it says about
 * itself — and what the answer does, then posts the decision. Never skipped,
 * a repeat sign-in included: one click is cheap, and a session someone else
 * holds approving quietly is not.
 *
 * What the user may choose depends on what they may do on the connection:
 * take over one of their own live tokens (always — it is their credential),
 * approve new access with a scope (managers), or ask for access (anyone else).
 * Everything here is presentation: the decision route checks every rule
 * again.
 */

interface ConsentToken {
  id: string
  label: string
  expiresAt?: string
  sameClient: boolean
  otherClient: boolean
  pasted: boolean
}

interface ConsentConnection {
  id: string
  name: string
  kind: InstanceKind
  canManage: boolean
  tokens: ConsentToken[]
  pendingRequest: boolean
}

interface ConsentInfo {
  client: { name?: string, host: string, verified: boolean, redirectElsewhere: boolean, redirectHost: string }
  account: { email: string }
  resourceFixed: boolean
  connections: ConsentConnection[]
  unreachable: boolean
  cancelUrl: string
}

const route = useRoute()
const { logout } = useSession()

// Client-side only: it may fetch the app's metadata document, and the answer
// may be a redirect back to the app, which only the browser can follow.
const { data, error, status } = await useFetch<{ info?: ConsentInfo, redirect?: string }>('/api/oauth/authorize/info', {
  method: 'POST',
  body: { params: route.query },
  server: false,
  lazy: true,
})
handlesErrorItself(error)

const info = computed(() => data.value?.info)
const leaving = ref(false)

watch(data, answer => goTo(answer?.redirect), { immediate: true })

const appName = computed(() => info.value?.client.name || info.value?.client.host || 'the app')

const instanceId = ref('')
const connection = computed(() => info.value?.connections.find(c => c.id === instanceId.value))

/** `collect:<token id>`, `grant` or `request`. */
const choice = ref('')
const label = ref('')
const expiry = ref<ExpiryChoice>('never')
const scope = ref<TokenScope>(openScope())
const disclaimer = ref<string | null>(null)

watch(info, (value) => {
  if (!value) return
  label.value = value.client.name ?? ''
  if (!instanceId.value) instanceId.value = value.connections[0]?.id ?? ''
}, { immediate: true })

// The connection's tool catalogue: it seeds a read-only starting scope and
// names the opt-in actions. Fetched by hand when a connection is chosen —
// `$fetch`, not `useFetch`, so a change of connection can't race a stale key.
const catalogue = ref<{ tools: McpToolInfo[] }>()
async function loadCatalogue(id: string) {
  catalogue.value = undefined
  try {
    const answer = await $fetch<{ tools: McpToolInfo[] }>(`/api/instances/${id}/mcp-tools`)
    if (instanceId.value === id) catalogue.value = answer
  }
  catch (err) {
    toastApiError(err, 'Could not load this connection’s actions')
  }
}
const catalogueTools = computed(() => catalogue.value?.tools)

/** The natural answer for a connection: its existing sign-in from this app, else what the user may do. */
function defaultChoice(c: ConsentConnection): string {
  const same = c.tokens.find(t => t.sameClient)
  if (same) return `collect:${same.id}`
  // An approved request nobody has taken yet: this sign-in is how to take it.
  const waiting = c.tokens.find(t => !t.pasted && !t.otherClient)
  if (waiting) return `collect:${waiting.id}`
  if (c.canManage) return 'grant'
  return c.pendingRequest ? '' : 'request'
}

watch(connection, (c) => {
  if (!c) return
  choice.value = defaultChoice(c)
  scope.value = defaultScopeFor(c.kind)
  disclaimer.value = null
  loadCatalogue(c.id)
}, { immediate: true })

// A read-only start needs the catalogue's read tools; seed them when it lands.
watch(catalogueTools, (tools) => {
  const c = connection.value
  if (!c || !tools || !startsReadOnly(c.kind)) return
  if (scope.value.all_tools || scope.value.tool_names.length > 0) return
  scope.value = defaultScopeFor(c.kind, tools)
})

const collecting = computed(() => connection.value?.tokens.find(t => choice.value === `collect:${t.id}`))
const showsScope = computed(() => choice.value === 'grant' || choice.value === 'request')

const { busy, run } = useApiAction()
const requested = ref<{ notified: number, redirect: string }>()

async function decide(action: 'grant' | 'collect' | 'request') {
  const c = connection.value
  if (!c) return
  const submitted = scopeForSubmit(scope.value, catalogueTools.value)
  const answer = await run(
    () => $fetch<{ redirect: string, requested?: boolean, notified?: number }>('/api/oauth/authorize/decide', {
      method: 'POST',
      body: {
        params: route.query,
        action,
        instance: c.id,
        tokenId: collecting.value?.id,
        label: label.value,
        expiry: expiry.value,
        ...submitted,
        send_disclaimer: disclaimerToSubmit(submitted, c.kind, disclaimer.value, catalogueTools.value),
      },
    }),
    { failure: action === 'request' ? 'Could not send the request' : 'Could not connect the app', keepBusyOnSuccess: true },
  )
  if (!answer) return
  if (answer.requested) {
    requested.value = { notified: answer.notified ?? 0, redirect: answer.redirect }
    busy.value = false
    return
  }
  goTo(answer.redirect)
}

function approve() {
  if (choice.value === 'grant') return decide('grant')
  if (choice.value === 'request') return decide('request')
  if (collecting.value) return decide('collect')
}

/** Leave for the app. The URLs come from the server: the app's registered redirect, nothing else. */
function goTo(url: string | undefined) {
  if (!url) return
  leaving.value = true
  window.location.assign(url)
}

function cancel() {
  goTo(info.value?.cancelUrl)
}

async function switchAccount() {
  await logout()
  await navigateTo({ path: '/login', query: { redirect: route.fullPath } })
}

function tokenNote(t: ConsentToken): string {
  if (t.sameClient) return `${appName.value} is already connected this way. Approving signs it in again.`
  if (t.otherClient) return 'Another app is signed in this way; it will be signed out.'
  if (t.pasted) return 'Its token stops working: anything using it would have to sign in instead.'
  return 'Waiting for your AI to connect.'
}

/** The basics step's answers, as the review step lists them. */
const basics = computed(() => [
  { label: 'Name', value: label.value.trim() || '—' },
  { label: 'Expires', value: EXPIRY_WORDS[expiry.value] },
])

const approveLabel = computed(() => choice.value === 'request' ? 'Send request' : 'Allow access')
</script>

<template>
  <div class="mx-auto max-w-2xl py-10">
    <Skeleton v-if="status === 'pending' || status === 'idle' || leaving" class="h-64" />

    <Card v-else-if="error">
      <CardHeader>
        <CardTitle>This sign-in can’t continue</CardTitle>
        <CardDescription>{{ apiErrorMessage(error, 'The sign-in request could not be read.') }}</CardDescription>
      </CardHeader>
      <CardFooter>
        <Button as-child variant="outline" size="sm">
          <NuxtLink to="/instances">
            Go to Automata
          </NuxtLink>
        </Button>
      </CardFooter>
    </Card>

    <Card v-else-if="requested && info">
      <CardHeader>
        <CardTitle>Request sent</CardTitle>
        <CardDescription>
          {{ requested.notified
            ? 'Whoever manages this connection has been told.'
            : 'Whoever manages this connection will see it on the connection’s page.' }}
          Once it is approved, connect again from {{ appName }} to finish.
        </CardDescription>
      </CardHeader>
      <CardFooter>
        <Button size="sm" @click="goTo(requested.redirect)">
          Back to {{ appName }}
        </Button>
      </CardFooter>
    </Card>

    <Card v-else-if="info">
      <CardHeader>
        <CardTitle class="flex flex-wrap items-center gap-2">
          <span class="[overflow-wrap:anywhere]">{{ info.client.host }}</span>
          <Badge :variant="info.client.verified ? 'secondary' : 'destructive'">
            {{ info.client.verified ? 'Verified host' : 'Unverified' }}
          </Badge>
        </CardTitle>
        <CardDescription>
          <template v-if="info.client.name">
            “{{ info.client.name }}” wants
          </template>
          <template v-else>
            An app wants
          </template>
          to use Automata with your account.
        </CardDescription>
      </CardHeader>

      <CardContent class="space-y-5">
        <div class="rounded-md border border-amber-500/40 bg-amber-500/5 p-3 text-sm">
          <p class="font-medium">
            Approve only if you just pressed Connect in {{ appName }}.
          </p>
          <p v-if="!info.client.verified" class="mt-1 text-muted-foreground">
            This app registered itself, so its name is only what it says. Access goes to {{ info.client.redirectHost }}.
          </p>
          <p v-if="info.client.redirectElsewhere" class="mt-1 text-muted-foreground">
            It sends you back to {{ info.client.redirectHost }}, not {{ info.client.host }}.
          </p>
        </div>

        <p class="text-sm text-muted-foreground">
          Signed in as {{ info.account.email }} ·
          <button type="button" class="underline underline-offset-2" @click="switchAccount">
            Use another account
          </button>
        </p>

        <div v-if="info.unreachable" class="rounded-md border border-destructive/40 bg-destructive/5 p-3 text-sm">
          <p class="font-medium text-destructive">
            Your account can’t reach this connection.
          </p>
          <p class="mt-1 text-muted-foreground">
            Sign in with the account it belongs to, or ask an admin of its organization to assign it to you.
          </p>
        </div>

        <p v-else-if="!info.connections.length" class="text-sm text-muted-foreground">
          Your account has no connections yet. Create one in Automata, then connect again.
        </p>

        <template v-else>
          <div v-if="!info.resourceFixed" class="space-y-2">
            <Label for="consent-connection">Connection</Label>
            <Select v-model="instanceId">
              <SelectTrigger id="consent-connection">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem v-for="c in info.connections" :key="c.id" :value="c.id">
                  {{ c.name }}
                </SelectItem>
              </SelectContent>
            </Select>
          </div>
          <p v-else-if="connection" class="text-sm">
            Connection: <span class="font-medium">{{ connection.name }}</span>
          </p>

          <RadioGroup v-if="connection" v-model="choice" class="space-y-2">
            <label
              v-for="t in connection.tokens"
              :key="t.id"
              class="flex cursor-pointer items-start gap-3 rounded-md border p-3"
            >
              <RadioGroupItem :value="`collect:${t.id}`" class="mt-0.5" />
              <span class="space-y-0.5 text-sm">
                <span class="block font-medium">Use “{{ t.label }}”</span>
                <span class="block text-muted-foreground">{{ tokenNote(t) }}</span>
              </span>
            </label>
            <label v-if="connection.canManage" class="flex cursor-pointer items-start gap-3 rounded-md border p-3">
              <RadioGroupItem value="grant" class="mt-0.5" />
              <span class="space-y-0.5 text-sm">
                <span class="block font-medium">Allow new access</span>
                <span class="block text-muted-foreground">Choose what {{ appName }} may reach below.</span>
              </span>
            </label>
            <label v-else-if="!connection.pendingRequest" class="flex cursor-pointer items-start gap-3 rounded-md border p-3">
              <RadioGroupItem value="request" class="mt-0.5" />
              <span class="space-y-0.5 text-sm">
                <span class="block font-medium">Ask for access</span>
                <span class="block text-muted-foreground">Whoever manages this connection approves it and may change what it can reach.</span>
              </span>
            </label>
          </RadioGroup>

          <p v-if="connection?.pendingRequest && !connection.canManage" class="text-sm text-muted-foreground">
            You already asked for access to this connection. Once it is approved, connect again from {{ appName }}.
          </p>

          <!--
            New access or a request: the same stepped setup as the token
            dialogs, so a grant can't be scoped differently from a token. Its
            own Cancel and submit replace the card's buttons.
          -->
          <TokenSetupFlow
            v-if="connection && showsScope"
            v-model="scope"
            v-model:disclaimer="disclaimer"
            :instance-id="connection.id"
            :kind="connection.kind"
            :basics="basics"
            :basics-check="label.trim() ? true : 'Give this access a name.'"
            :submit-label="approveLabel"
            :busy-label="choice === 'request' ? 'Sending…' : 'Connecting…'"
            :busy="busy"
            @cancel="cancel"
            @submit="approve"
          >
            <template #basics>
              <div class="space-y-2">
                <Label for="consent-label">Name</Label>
                <Input id="consent-label" v-model="label" placeholder="ChatGPT" />
              </div>
              <div class="space-y-2">
                <Label for="consent-expiry">Expires</Label>
                <Select v-model="expiry">
                  <SelectTrigger id="consent-expiry">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem v-for="option in EXPIRY_CHOICES" :key="option" :value="option">
                      {{ EXPIRY_WORDS[option] }}
                    </SelectItem>
                  </SelectContent>
                </Select>
                <p class="text-xs text-muted-foreground">
                  Either way, the app is signed out after 30 days without use.
                </p>
              </div>
            </template>
          </TokenSetupFlow>
        </template>
      </CardContent>

      <CardFooter v-if="!showsScope" class="flex justify-end gap-2">
        <Button variant="outline" :disabled="busy" @click="cancel">
          Cancel
        </Button>
        <Button
          v-if="!info.unreachable && connection && choice"
          :disabled="busy"
          @click="approve"
        >
          {{ approveLabel }}
        </Button>
      </CardFooter>
    </Card>
  </div>
</template>
