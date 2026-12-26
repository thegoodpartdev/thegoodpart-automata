<script setup lang="ts">
import { CheckIcon, InfoIcon, MinusIcon, SearchIcon, XIcon } from '@lucide/vue'
import { assertNever, connectionFamily } from '#shared/connection'

/**
 * The scope editor, shared by the create and edit flows so the two cannot
 * drift into disagreeing about what a scope is. One step of the setup flow at a
 * time (`section`); `TokenSetupFlow` keeps it mounted across steps, so the
 * fetches below run once and a chat added by number is not forgotten.
 */
type ScopeSection = 'actions' | 'reach' | 'sending' | 'review'

const props = defineProps<{
  instanceId: string
  kind: InstanceKind
  section: ScopeSection
  /** Name, holder, expiry — shown first on the review step. */
  basics?: { label: string, value: string }[]
  /** Whether the scope can send (`allowsSending`), decided by the flow that shows the sending step. */
  canSend: boolean
}>()
const emit = defineEmits<{ goto: [step: 'basics' | 'actions' | 'reach' | 'sending'] }>()
const scope = defineModel<TokenScope>({ required: true })
/**
 * The line appended to every message this token sends; `null` is off. Shown
 * only while the scope allows sending — the parent drops it on submit otherwise
 * (`disclaimerToSubmit`), so nothing hidden is stored.
 */
const disclaimer = defineModel<string | null>('disclaimer', { default: null })

function toggleDisclaimer(on: boolean) {
  disclaimer.value = on ? DEFAULT_SEND_DISCLAIMER : null
}

/**
 * Which axis this connection has, asked as a family rather than as
 * `kind === 'postgres'`.
 *
 * A kind check here is a boolean a new database kind falls off the wrong side
 * of: it would read as "not a database", fetch `/chats` (404), and render the
 * chat axis for something that has no chats. `connectionFamily` fails to
 * compile until the new kind has been placed, which is the whole point.
 */
const isDatabase = computed(() => connectionFamily(props.kind) === 'database')

/**
 * The chat axis's words. A mailbox scopes by folder on the same axis — its
 * token stores folder paths in `chat_jids` — so the section is shared and only
 * the vocabulary changes. A switch so a new messaging kind has to say what its
 * conversations are called rather than inheriting WhatsApp's.
 */
const chatAxis = computed(() => {
  switch (props.kind) {
    case 'whatsapp':
    case 'telegram':
    // A database never renders this section (it has the table axis instead).
    case 'postgres':
      return { blurb: 'Which conversations your AI can read and reply in.', all: 'All chats', some: 'Only selected chats', search: 'Search conversations', addable: true }
    case 'imap':
      return { blurb: 'Which folders your AI can list, search and read emails in. Saving drafts also needs the Drafts folder.', all: 'All folders', some: 'Only selected folders', search: 'Search folders', addable: false }
    default:
      return assertNever(props.kind, 'connection kind')
  }
})

// Deliberately not awaited. A top-level await makes setup() async, and Vue then
// withholds the entire component until every fetch settles — so the chats call,
// which can spend eight seconds inside Evolution's group lookup, would keep the
// Actions section (whose data is in-process and instant) off the screen with it.
// The dialog mounts on click, so that stall reads as a click that did nothing.
const { data: toolData, status: toolStatus } = useToolCatalogue(props.instanceId)
// Only the axis this kind actually has is fetched. `immediate: false` on the
// other one matters: asking a WhatsApp connection for its tables answers 404,
// and a 404 in the console on every open reads as a bug.
const picker = useChatPicker({
  instanceId: props.instanceId,
  kind: props.kind,
  enabled: !isDatabase.value,
  jids: computed({
    get: () => scope.value.chat_jids,
    set: jids => scope.value = { ...scope.value, chat_jids: jids },
  }),
})
const { data: tableData, status: tableStatus } = useFetch<{ tables: ScopedTable[], hasMore: boolean }>(
  () => `/api/instances/${props.instanceId}/tables`,
  { lazy: true, immediate: isDatabase.value, query: { limit: 500 } },
)

const tableSearch = ref('')

// 'idle' counts as loading: it is what status reads for the tick before the
// request is dispatched, and treating it as settled flashes the empty state.
const loading = (status: Ref<string>) => computed(() => status.value === 'idle' || status.value === 'pending')
const toolsLoading = loading(toolStatus)

const catalogue = computed(() => toolData.value?.tools ?? [])

/** The Actions step's groups. */
const toolGroups = computed(() => toolsByCategory(catalogue.value, scope.value))

const presets = computed(() => presetsFor(catalogue.value))
const preset = computed(() => presetOf(scope.value, catalogue.value))

function presetCopy(choice: ToolPreset): { title: string, blurb: string } {
  switch (choice) {
    case 'read':
      return { title: 'Read only', blurb: isDatabase.value ? 'Look at tables and run read-only queries. Nothing is changed.' : 'List, read and search. Nothing is sent or changed.' }
    case 'readSend':
      return { title: 'Read and send', blurb: 'Read, plus send messages and files as the account.' }
    case 'all':
      return { title: 'Everything', blurb: 'Every action, including ones added by later updates. Opt-in actions still need ticking.' }
    case 'custom':
      return { title: 'Custom', blurb: 'Pick actions one by one below.' }
    default:
      return assertNever(choice, 'tool preset')
  }
}

function pickPreset(choice: ToolPreset) {
  scope.value = applyPreset(scope.value, choice, catalogue.value)
}

/**
 * Tick or untick one action. Unticking an ordinary action under "All actions"
 * turns the token into a custom one holding every other ordinary action, which
 * is what the screen showed ticked a moment before.
 */
function setTools(tools: McpToolInfo[], on: boolean) {
  let next = scope.value
  // Ticking under "All actions" changes nothing for an ordinary action; unticking does.
  if (next.all_tools && !on && tools.some(tool => !tool.optIn)) next = applyPreset(next, 'custom', catalogue.value)
  const names = new Set(next.tool_names)
  for (const tool of tools) {
    if (next.all_tools && !tool.optIn) continue
    if (on) names.add(tool.name)
    else names.delete(tool.name)
  }
  scope.value = { ...next, tool_names: [...names] }
}

/** A group's own checkbox acts on its ordinary actions; opt-in ones are ticked one by one. */
function groupState(tools: McpToolInfo[]): boolean | 'indeterminate' {
  const ordinary = tools.filter(isOrdinaryTool)
  const held = ordinary.filter(tool => grantsTool(scope.value, tool)).length
  if (held === 0) return false
  return held === ordinary.length ? true : 'indeterminate'
}

const tablesLoading = loading(tableStatus)

const visibleTables = computed(() => {
  const rows = tableData.value?.tables ?? []
  const q = tableSearch.value.trim().toLowerCase()
  if (!q) return rows
  return rows.filter(t => t.qname.toLowerCase().includes(q))
})

function toggleTables(tables: string[], on: boolean) {
  scope.value = { ...scope.value, table_names: toggled(scope.value.table_names, tables, on) }
}

const tableBulk = computed(() => bulkState(scope.value.table_names, visibleTables.value.map(t => t.qname), tableSearch.value))

</script>

<template>
  <!--
    One step at a time; the flow around it supplies the question and the
    buttons. Each section fills the space left and scrolls inside itself, and
    every min-w-0 on the way down is what lets a long name truncate rather than
    widen the dialog.
  -->
  <div class="flex min-h-0 min-w-0 flex-1 flex-col">
    <!-- ── actions ─────────────────────────────────────────────────────── -->
    <section v-if="section === 'actions'" class="flex min-h-0 min-w-0 flex-1 flex-col gap-4 overflow-y-auto pr-1">
      <div v-if="toolsLoading" class="space-y-3" aria-busy="true">
        <span class="sr-only">Loading actions…</span>
        <Skeleton v-for="n in 4" :key="n" class="h-14 w-full" />
      </div>

      <template v-else>
        <RadioGroup
          :model-value="preset"
          class="grid gap-2 sm:grid-cols-2"
          @update:model-value="pickPreset($event as ToolPreset)"
        >
          <Label
            v-for="choice in presets"
            :key="choice"
            :for="`preset-${choice}`"
            class="flex cursor-pointer items-start gap-3 rounded-md border p-3 font-normal has-[[data-state=checked]]:border-primary has-[[data-state=checked]]:bg-accent/50"
          >
            <RadioGroupItem :id="`preset-${choice}`" :value="choice" class="mt-0.5" />
            <span class="min-w-0 flex-1">
              <span class="block text-sm font-medium">{{ presetCopy(choice).title }}</span>
              <span class="block text-xs text-muted-foreground">{{ presetCopy(choice).blurb }}</span>
            </span>
          </Label>
        </RadioGroup>

        <TooltipProvider :delay-duration="150">
          <div
            v-for="group in toolGroups"
            :key="group.category"
            class="space-y-2 rounded-md border p-3"
          >
            <div class="flex items-start gap-3">
              <Checkbox
                v-if="group.tools.some(isOrdinaryTool)"
                :id="`group-${group.category}`"
                :model-value="groupState(group.tools)"
                class="mt-0.5"
                @update:model-value="setTools(group.tools.filter(isOrdinaryTool), $event === true)"
              >
                <template #default="{ state }">
                  <MinusIcon v-if="state === 'indeterminate'" class="size-3.5" />
                  <CheckIcon v-else class="size-3.5" />
                </template>
              </Checkbox>
              <span v-else class="size-4 shrink-0" />
              <div class="min-w-0 flex-1">
                <Label :for="`group-${group.category}`" class="text-sm font-medium">{{ group.title }}</Label>
                <p class="text-xs text-muted-foreground">
                  {{ group.blurb }}
                </p>
              </div>
            </div>

            <div
              v-for="tool in group.tools"
              :key="tool.name"
              class="flex items-start gap-3 pl-7"
            >
              <Checkbox
                :id="`tool-${tool.name}`"
                :model-value="grantsTool(scope, tool)"
                class="mt-0.5"
                @update:model-value="setTools([tool], $event === true)"
              />
              <div class="min-w-0 flex-1">
                <div class="flex flex-wrap items-center gap-1.5">
                  <Label :for="`tool-${tool.name}`" class="font-normal">{{ tool.title }}</Label>
                  <Badge :variant="tool.readOnly ? 'secondary' : 'outline'" class="text-[10px]">
                    {{ tool.readOnly ? 'read' : 'write' }}
                  </Badge>
                  <Badge v-if="tool.optIn" variant="outline" class="border-dashed text-[10px]">
                    opt-in
                  </Badge>
                  <!-- Outside the label, so asking what it does never ticks it. -->
                  <Tooltip>
                    <TooltipTrigger as-child>
                      <button
                        type="button"
                        class="rounded-full text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                        :aria-label="`What ${tool.title} does`"
                      >
                        <InfoIcon class="size-3.5" />
                      </button>
                    </TooltipTrigger>
                    <TooltipContent side="top" class="max-w-64 space-y-1 text-left">
                      <p>{{ tool.summary }}</p>
                      <p v-if="tool.optIn" class="opacity-70">
                        Not included in "Everything": granted only when ticked here.
                      </p>
                      <p v-if="tool.deprecated" class="opacity-70">
                        An older name kept so existing connectors keep working. Untick once nothing uses it.
                      </p>
                    </TooltipContent>
                  </Tooltip>
                </div>
                <p
                  v-if="tool.allTablesOnly && !scope.all_tables && grantsTool(scope, tool)"
                  class="mt-0.5 text-xs text-amber-700 dark:text-amber-400"
                >
                  Needs “All tables”: unavailable while it is limited to selected tables.
                </p>
              </div>
            </div>
          </div>
        </TooltipProvider>
      </template>
    </section>

    <!-- ── tables (databases only) ─────────────────────────────────────── -->
    <section v-if="section === 'reach' && isDatabase" class="flex min-h-0 min-w-0 flex-1 flex-col gap-3">
      <div class="shrink-0">
        <p class="text-xs text-muted-foreground">
          Which tables your AI can reach. Checked against the query plan before
          any row is read, so a query that joins outside this list is refused
          rather than silently returning less.
        </p>
      </div>

      <ScopeModeRadio
        class="shrink-0"
        :model-value="scope.all_tables"
        name="tables"
        all-label="All tables the connection can read"
        some-label="Only selected tables"
        :bulk="tableBulk"
        @update:model-value="scope = { ...scope, all_tables: $event }"
        @bulk="scope = { ...scope, table_names: applyBulk(scope.table_names, tableBulk, $event) }"
      />

      <div v-if="!scope.all_tables" class="flex min-h-0 min-w-0 flex-1 flex-col gap-3 rounded-md border p-3">
        <div v-if="scope.table_names.length" class="flex max-h-20 shrink-0 flex-wrap gap-1.5 overflow-y-auto">
          <Badge
            v-for="qname in scope.table_names"
            :key="qname"
            variant="secondary"
            class="max-w-full gap-1 font-mono text-[10px]"
            :title="qname"
          >
            <span class="truncate">{{ qname }}</span>
            <button type="button" class="shrink-0" aria-label="Remove table" @click="toggleTables([qname], false)">
              <XIcon class="size-3" />
            </button>
          </Badge>
        </div>

        <div class="relative shrink-0">
          <SearchIcon class="absolute left-2.5 top-2.5 size-4 text-muted-foreground" />
          <Input v-model="tableSearch" placeholder="Search tables" class="pl-8" />
        </div>

        <div v-if="tablesLoading" class="space-y-2" aria-busy="true">
          <span class="sr-only">Loading tables…</span>
          <Skeleton v-for="n in 4" :key="n" class="h-8 w-full" />
        </div>

        <p v-else-if="!visibleTables.length" class="py-2 text-xs text-muted-foreground">
          No tables to show. If this database is reachable but empty here, the role
          it connects as has no SELECT grant on anything.
        </p>

        <div v-else class="min-h-28 flex-1 space-y-1 overflow-y-auto">
          <div
            v-for="table in visibleTables"
            :key="table.qname"
            class="flex items-start gap-3 rounded-sm px-1 py-1.5 hover:bg-accent"
          >
            <Checkbox
              :id="`table-${table.qname}`"
              :model-value="scope.table_names.includes(table.qname)"
              class="mt-0.5"
              @update:model-value="toggleTables([table.qname], $event === true)"
            />
            <Label :for="`table-${table.qname}`" class="block min-w-0 flex-1 font-normal" :title="table.qname">
              <span class="block truncate font-mono text-xs">{{ table.qname }}</span>
              <span class="block text-xs text-muted-foreground">{{ table.kind }}</span>
            </Label>
          </div>
        </div>

        <p v-if="tableData?.hasMore" class="shrink-0 text-xs text-muted-foreground">
          More tables exist than are listed. Search to narrow the list.
        </p>
      </div>
    </section>

    <!-- ── chats (WhatsApp and Telegram), folders (IMAP) ───────────────── -->
    <section v-else-if="section === 'reach'" class="flex min-h-0 min-w-0 flex-1 flex-col gap-3">
      <div class="shrink-0">
        <p class="text-xs text-muted-foreground">
          {{ chatAxis.blurb }}
        </p>
      </div>

      <ScopeModeRadio
        class="shrink-0"
        :model-value="scope.all_chats"
        name="chats"
        :all-label="chatAxis.all"
        :some-label="chatAxis.some"
        :bulk="picker.bulk.value"
        @update:model-value="scope = { ...scope, all_chats: $event }"
        @bulk="picker.applyBulk($event)"
      />

      <ChatPicker
        v-if="!scope.all_chats"
        :picker="picker"
        :search-label="chatAxis.search"
        :addable="chatAxis.addable"
      />
    </section>

    <!-- ── sending (only while the scope can send) ─────────────────────── -->
    <section v-else-if="section === 'sending'" class="flex min-h-0 min-w-0 flex-1 flex-col gap-4 overflow-y-auto">
      <NoticeCard title="Sending can get this account banned">
        <template #description>
          <p class="mt-1 text-xs text-muted-foreground">
            Your AI assistant will send from your real {{ kind === 'telegram' ? 'Telegram' : 'WhatsApp' }}
            account. Sending many messages, messaging people who have not
            messaged you first, or repeating the same text can get the account
            restricted or permanently banned. Keep volume low, and consider
            limiting it to selected chats.
          </p>
        </template>
      </NoticeCard>

      <div class="space-y-2 rounded-md border p-3">
        <div class="flex items-start gap-3">
          <Checkbox
            id="send-disclaimer-on"
            :model-value="disclaimer !== null"
            class="mt-0.5"
            @update:model-value="toggleDisclaimer($event === true)"
          />
          <div class="min-w-0 flex-1">
            <Label for="send-disclaimer-on" class="font-normal">
              Add a disclaimer to sent messages
            </Label>
            <p class="mt-0.5 text-xs text-muted-foreground">
              Added on its own line at the end of every message, caption and
              forwarded message your AI sends, and to a poll's question, so
              recipients know it came through an assistant. Reactions carry none.
            </p>
          </div>
        </div>
        <div v-if="disclaimer !== null" class="space-y-1 pl-7">
          <Input
            :model-value="disclaimer"
            aria-label="Disclaimer text"
            maxlength="200"
            :placeholder="DEFAULT_SEND_DISCLAIMER"
            @update:model-value="disclaimer = String($event)"
          />
          <p v-if="!disclaimer.trim()" class="text-xs text-muted-foreground">
            Blank — messages will be sent without a disclaimer.
          </p>
        </div>
      </div>
    </section>

    <!-- ── review ──────────────────────────────────────────────────────── -->
    <TokenScopeReview
      v-else-if="section === 'review'"
      :database="isDatabase"
      :scope="scope"
      :tools="catalogue"
      :reach-title="reachNounOf(kind)"
      :all-label="isDatabase ? 'All tables the connection can read' : chatAxis.all"
      :chat-names="picker.selected.value.map(chat => chat.name)"
      :can-send="canSend"
      :disclaimer="disclaimer"
      :basics="basics ?? []"
      @goto="emit('goto', $event)"
    />
  </div>
</template>
