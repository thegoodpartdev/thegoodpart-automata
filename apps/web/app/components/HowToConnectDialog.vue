<script setup lang="ts">
import { ArrowLeftIcon, ArrowRightIcon } from '@lucide/vue'
import { createReusableTemplate } from '@vueuse/core'
import { connectorServerName } from '#shared/connector-name'

/**
 * "Connect your AI" (sign-in on: the paste line, then the picker as "Or follow
 * the steps for your AI"; sign-in off: "Which AI do you use?" and the picker
 * alone), then that assistant's steps alone, with a way back
 * to the list. Opened right after a connection is created and from its row's
 * How to.
 *
 * No token wording outside the token steps: while OAuth is on, signing in is
 * the path and needs none. Token steps sit under "Not working? …" and get
 * their token from the Generate token button in each token field (TokenSnippet → `generate`); the
 * parent rotates and passes the plaintext back in as `token`.
 *
 * `inline` (first-run setup): the same content in a card on the page, open
 * while mounted, its footer the `footer` slot (the caller's way on; no Done
 * of its own) — shown only once an AI is picked, so setup cannot be finished from the picker.
 */
const props = defineProps<{
  open: boolean
  kind: InstanceKind
  /** The connection the token is bound to; part of the connector URL. */
  instanceId: string
  /** The AI connection's (token row's) name: the "is ready" title while sign-in is off. */
  label?: string
  /** The connection's own name: the titles, and the server's name in the user's AI (`connectorServerName`). */
  connectionLabel?: string
  scope?: TokenScope
  /** The connection's tool catalogue, so the permissions line accounts for opt-in actions. */
  tools?: readonly McpToolInfo[]
  /** The plaintext token while one is on screen (just created or generated); null otherwise. */
  token?: string | null
  /** Opened straight after creating it: the title says it is ready. */
  justCreated?: boolean
  /** Set when the connection is issued to someone else: who, to say they connect it themselves. */
  heldBy?: string
  /** Why this viewer may not generate a token; unset when they may. */
  generateBlock?: string
  generating?: boolean
  inline?: boolean
}>()

const emit = defineEmits<{ 'update:open': [boolean], 'generate': [] }>()

const agent = ref<ConnectAgent | null>(null)

/**
 * The one line any AI is given to connect itself: it fetches the setup page
 * (server/routes/agent-setup/prompt.md.get.ts) and adds this connection with
 * OAuth sign-in, or, as a chat app that cannot, relays where to click. Leads
 * the picker, which stays as the fallback. Offered only while sign-in is on
 * (the page answers 404 otherwise); no token goes in it.
 */
const oauth = useOAuthSignIn()
const { agentSetupUrl } = useConnectorUrl()
const setupPrompt = computed(() => {
  const name = connectorServerName({ label: props.connectionLabel, kind: props.kind, id: props.instanceId })
  return `Fetch and follow the instructions at ${agentSetupUrl(props.instanceId, props.kind, name)} to connect me to Automata.`
})

// Setup's funnel counts the answer (composables/analytics.ts); the
// dashboard's dialog is not setup, and is not counted.
watch(agent, (picked) => {
  if (picked && props.inline) track('onboarding_ai_picked', { connection_id: props.instanceId, kind: props.kind, agent: picked })
})

// Every open starts at the question: the dialog is about one connection, and
// the AI asked about last time may not be the one this person uses.
watch(() => props.open, (open) => {
  if (open) agent.value = null
}, { immediate: true })

/**
 * Titles name the connection, not the AI connection (token row) being set up:
 * that is what the AI will reach. Inline (setup) leaves it out, since the page
 * around it already says which connection it is.
 */
const title = computed(() => {
  const connection = props.inline ? undefined : props.connectionLabel?.trim()
  const to = connection ? ` to “${connection}”` : ''
  if (agent.value) return `Connect ${CONNECT_AGENT_LABELS[agent.value]}${to}`
  // With sign-in on, the screen leads with the paste line and the question is
  // the fallback, so the title says what the screen is for.
  if (oauth.value) return `Connect your AI${to}`
  if (props.justCreated && !props.inline) return `${props.label ? `“${props.label}” is ready.` : 'Ready.'} Which AI do you use?`
  return 'Which AI do you use?'
})
const description = computed(() => agent.value
  ? `Do this once. Your AI then reaches this ${describeKind(props.kind)}, with the permissions you chose.`
  : oauth.value
    ? 'Paste this into your AI and it does the rest. You approve access in your browser.'
    : 'Pick yours to see how to connect it. The steps differ for each.')

/** Everything under the header, written once for the dialog and the inline card. */
const [DefineBody, ReuseBody] = createReusableTemplate()
</script>

<template>
  <DefineBody>
      <p v-if="heldBy" class="rounded-md border bg-muted/40 p-3 text-sm">
        This is for {{ heldBy }}. They follow these steps themselves, signed in
        to their own account.
      </p>

      <template v-if="!agent">
        <div v-if="oauth" class="space-y-2">
          <CopyableSnippet :value="setupPrompt" wrap aria-label="Copy setup prompt" />
          <p v-if="scope" class="text-xs text-muted-foreground">
            Access: {{ describeScope(scope, kind, tools) }}
          </p>
        </div>
        <p v-if="oauth" class="text-sm text-muted-foreground">
          Or follow the steps for your AI:
        </p>
        <div v-for="group in CONNECT_AGENT_GROUPS" :key="group.title" class="space-y-2">
          <h3 class="text-xs font-medium tracking-wide text-muted-foreground uppercase">
            {{ group.title }}
          </h3>
          <div class="flex flex-wrap gap-2">
            <button
              v-for="key in group.agents"
              :key="key"
              type="button"
              class="inline-flex items-center gap-2 rounded-full border bg-background px-3 py-1.5 text-sm transition-colors hover:border-primary hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
              @click="agent = key"
            >
              <span class="inline-flex gap-1" aria-hidden="true">
                <span v-for="(icon, i) in CONNECT_AGENT_ICONS[key]" :key="i" class="inline-flex [&_svg]:size-4" v-html="icon" />
              </span>
              {{ CONNECT_AGENT_LABELS[key] }}
            </button>
          </div>
        </div>
        <button
          type="button"
          class="inline-flex items-center gap-1 self-start text-sm text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
          @click="agent = 'other'"
        >
          Using something else? See the general steps
          <ArrowRightIcon class="size-4" aria-hidden="true" />
        </button>
        <p v-if="scope && !oauth" class="text-sm">
          <span class="text-muted-foreground">Permissions:</span> {{ describeScope(scope, kind, tools) }}
        </p>
      </template>

      <template v-else>
        <!-- Styled like the page's "All connections" back link: the link
             button variant is the brand lime, unreadable on the dialog. -->
        <button
          type="button"
          class="inline-flex items-center gap-1 self-start text-sm text-muted-foreground hover:text-foreground"
          @click="agent = null"
        >
          <ArrowLeftIcon class="size-4" />
          Back
        </button>
        <ConnectInstructions
          :kind="kind"
          :instance-id="instanceId"
          :connection-label="connectionLabel"
          :agent="agent"
          :token="token"
          :generate-block="generateBlock"
          :generating="generating"
          @generate="emit('generate')"
        />
      </template>

  </DefineBody>

  <Card v-if="inline">
    <CardHeader>
      <CardTitle>{{ title }}</CardTitle>
      <CardDescription>{{ description }}</CardDescription>
    </CardHeader>
    <CardContent class="flex flex-col gap-4">
      <ReuseBody />
      <div v-if="agent" class="flex flex-wrap justify-end gap-3">
        <slot name="footer" />
      </div>
    </CardContent>
  </Card>

  <Dialog v-else :open="open" @update:open="value => emit('update:open', value)">
    <DialogContent class="max-h-[85vh] overflow-x-hidden overflow-y-auto sm:max-w-2xl">
      <DialogHeader>
        <DialogTitle>{{ title }}</DialogTitle>
        <DialogDescription>{{ description }}</DialogDescription>
      </DialogHeader>

      <ReuseBody />

      <DialogFooter>
        <Button @click="emit('update:open', false)">
          Done
        </Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
</template>
