import type { WritableComputedRef } from 'vue'

/**
 * Add or remove ids from a picked list. A chat row passes every JID it shows,
 * so they tick together.
 */
export function toggled(held: string[], values: string[], on: boolean): string[] {
  const next = new Set(held)
  for (const value of values) on ? next.add(value) : next.delete(value)
  return [...next]
}

/**
 * Check all / Uncheck all on one picked list. They act on the rows on screen,
 * so a search narrows them: search "Family", Uncheck all, and only the Family
 * rows lose their tick — everything else picked stays picked.
 *
 * With no search, Uncheck all empties the list outright, including entries no
 * row shows (a chat aged out of the listing, a table past the 500 listed), since
 * the chips above still list those and "all" should mean what it says.
 */
export interface BulkState { shown: string[], filtered: boolean, canCheck: boolean, canUncheck: boolean }

export function bulkState(picked: string[], shown: string[], query: string): BulkState {
  const held = new Set(picked)
  const filtered = query.trim() !== ''
  const checked = shown.filter(v => held.has(v)).length
  return {
    shown,
    filtered,
    canCheck: checked < shown.length,
    canUncheck: filtered ? checked > 0 : held.size > 0,
  }
}

export function applyBulk(picked: string[], state: BulkState, on: boolean): string[] {
  return !on && !state.filtered ? [] : toggled(picked, state.shown, on)
}

/**
 * Picking chats (a mailbox's folders, on the same axis) off a connection's list:
 * the listing, the search, what is ticked, and adding one by number. Drawn by
 * `ChatPicker.vue`.
 *
 * State lives with the caller, not in that component: token setup unmounts the
 * picker between steps, and a chat added by number must still have its name on
 * the review step.
 */
export function useChatPicker({ instanceId, kind, jids, enabled = true }: {
  instanceId: string
  kind: InstanceKind
  /** What is picked, as literal JIDs. */
  jids: WritableComputedRef<string[]> | Ref<string[]>
  /** False where the connection has no chats: asking would answer 404. */
  enabled?: boolean
}) {
  const { data, status } = useFetch<{ chats: ScopedChat[] }>(
    () => `/api/instances/${instanceId}/chats`,
    { lazy: true, immediate: enabled },
  )
  // 'idle' is what status reads for the tick before the request is dispatched;
  // treating it as settled flashes the empty state.
  const loading = computed(() => status.value === 'idle' || status.value === 'pending')

  // Chats picked by JID may not be in the fetched list — a number added by hand,
  // or one whose conversation has since aged out. Keep our own record of them so
  // the selection can always be rendered with a name.
  const extraChats = ref<ScopedChat[]>([])
  const search = ref('')
  const manualNumber = ref('')
  const resolving = ref(false)
  const manualError = ref('')

  const knownChats = computed<ScopedChat[]>(() => {
    const seen = new Map<string, ScopedChat>()
    for (const chat of [...(data.value?.chats ?? []), ...extraChats.value]) {
      if (!seen.has(chat.jid)) seen.set(chat.jid, chat)
    }
    return [...seen.values()]
  })

  const visibleChats = computed(() => {
    const q = search.value.trim().toLowerCase()
    if (!q) return knownChats.value
    return knownChats.value.filter(c =>
      c.name.toLowerCase().includes(q)
      || membersOf(c).some(jid => jid.toLowerCase().includes(q))
      || (c.phoneNumber?.includes(q) ?? false),
    )
  })

  /**
   * Every JID a picker row stands for. One, except for a WhatsApp person stored
   * under both a privacy alias (LID) and a phone number, whom the listing folds
   * into one row carrying both in `jids`.
   *
   * Scope stays a list of literal JIDs: ticking such a row writes both, so the
   * admin grants exactly the ids the row showed them, and nothing on the server
   * widens a token past what was ticked.
   */
  function membersOf(chat: ScopedChat): string[] {
    return chat.jids?.length ? chat.jids : [chat.jid]
  }

  /** The row a stored JID belongs to, if it is listed. */
  function chatFor(jid: string): ScopedChat | undefined {
    return knownChats.value.find(c => membersOf(c).includes(jid))
  }

  /** One chip per row, however many of its JIDs are in scope. */
  const selected = computed(() => {
    const chips = new Map<string, ScopedChat>()
    for (const jid of jids.value) {
      const chat = chatFor(jid) ?? { jid, name: jid.split('@')[0]! }
      if (!chips.has(chat.jid)) chips.set(chat.jid, chat)
    }
    return [...chips.values()]
  })

  /**
   * Ticked, unticked, or `indeterminate` when the list holds only some of a row's
   * JIDs — a list made before the two ids were linked, or by number. Shown,
   * never repaired silently: what an existing token reaches changes only when the
   * admin ticks the row, which then includes every JID it shows.
   */
  function chatState(chat: ScopedChat): boolean | 'indeterminate' {
    const members = membersOf(chat)
    const held = members.filter(jid => jids.value.includes(jid)).length
    if (held === 0) return false
    return held === members.length ? true : 'indeterminate'
  }

  function toggle(values: string[], on: boolean) {
    jids.value = toggled(jids.value, values, on)
  }

  const bulk = computed(() => bulkState(jids.value, visibleChats.value.flatMap(membersOf), search.value))

  /**
   * The muted line under a chat's name: a number for a person, a size for a group.
   * Two chats can share a display name, and this is what tells them apart.
   *
   * Digits only, deliberately. Formatting a number for reading needs
   * country-specific rules, and this app never applies those locally.
   */
  function secondaryLine(chat: ScopedChat): string {
    if (chat.synced === false) return 'not synced'
    if (chat.messages !== undefined) return chat.messages === 1 ? '1 email synced' : `${chat.messages} emails synced`
    if (chat.username) return `@${chat.username}`
    if (chat.isGroup) {
      if (!chat.participantCount) return ''
      return chat.participantCount === 1 ? '1 member' : `${chat.participantCount} members`
    }
    if (chat.number) return `+${chat.number}`
    // One person stored under a LID and a phone number: ticking writes both ids.
    if (membersOf(chat).length > 1) return `+${chat.phoneNumber ?? '?'} · 2 chats, LID and phone number`
    // A LID chat: the scope entry is the alias, not this number, so say so.
    return chat.phoneNumber ? `+${chat.phoneNumber} (via LID)` : ''
  }

  async function addByNumber() {
    manualError.value = ''
    const number = manualNumber.value.trim()
    if (!number) return

    resolving.value = true
    try {
      // WhatsApp resolves a phone number; Telegram an @username, t.me link or phone.
      const result = await $fetch<{ jid: string, name?: string, username?: string }>(
        `/api/instances/${instanceId}/chats/resolve`,
        { method: 'POST', body: kind === 'telegram' ? { query: number } : { number } },
      )
      if (kind === 'telegram') {
        if (!chatFor(result.jid)) {
          extraChats.value.push({ jid: result.jid, name: result.name?.trim() || result.jid, username: result.username })
        }
      }
      else if (!chatFor(result.jid)) {
        // The number under the name comes off the resolved JID, not what was typed:
        // Evolution's rules may have rewritten it, and the JID is what scope matches.
        const resolvedNumber = result.jid.split('@')[0]!
        extraChats.value.push({
          jid: result.jid,
          name: result.name?.trim() || resolvedNumber,
          isGroup: false,
          number: resolvedNumber,
        })
      }
      toggle([result.jid], true)
      manualNumber.value = ''
    }
    catch (err: any) {
      manualError.value = apiErrorMessage(err, 'Could not add that number')
    }
    finally {
      resolving.value = false
    }
  }

  return {
    kind,
    loading,
    knownChats,
    visibleChats,
    selected,
    search,
    manualNumber,
    manualError,
    resolving,
    bulk,
    applyBulk: (on: boolean) => { jids.value = applyBulk(jids.value, bulk.value, on) },
    toggle,
    membersOf,
    chatState,
    secondaryLine,
    addByNumber,
  }
}

export type ChatPickerState = ReturnType<typeof useChatPicker>
