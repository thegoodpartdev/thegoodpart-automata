<script setup lang="ts">
import { CheckIcon, FolderIcon, MinusIcon, PlusIcon, SearchIcon, UsersIcon, XIcon } from '@lucide/vue'

/**
 * The list of chats to tick, with search, chips and "add by number". Fills the
 * height it is given and scrolls inside itself. Its state is the caller's
 * (`useChatPicker`), so it survives this being unmounted.
 */
const props = defineProps<{
  picker: ChatPickerState
  searchLabel: string
  /** Whether a chat that is not listed can be added by number or username. */
  addable: boolean
}>()

const {
  kind, loading, knownChats, visibleChats, selected, search, manualNumber, manualError, resolving,
  toggle, membersOf, chatState, secondaryLine, addByNumber,
} = props.picker
</script>

<template>
  <div class="flex min-h-0 min-w-0 flex-1 flex-col gap-3 rounded-md border p-3">
    <div v-if="selected.length" class="flex max-h-20 shrink-0 flex-wrap gap-1.5 overflow-y-auto">
      <Badge
        v-for="chat in selected"
        :key="chat.jid"
        variant="secondary"
        class="max-w-full gap-1"
        :title="chat.name"
      >
        <span class="truncate">{{ chat.name }}</span>
        <button type="button" class="shrink-0" :aria-label="`Remove ${chat.name}`" @click="toggle(membersOf(chat), false)">
          <XIcon class="size-3" />
        </button>
      </Badge>
    </div>

    <div class="relative shrink-0">
      <SearchIcon class="absolute top-1/2 left-2 size-4 -translate-y-1/2 text-muted-foreground" />
      <Input v-model="search" :placeholder="searchLabel" class="pl-8" />
    </div>

    <div class="min-h-28 flex-1 space-y-1 overflow-y-auto">
      <div v-if="loading" class="space-y-1" aria-busy="true" aria-live="polite">
        <span class="sr-only">Loading conversations…</span>
        <div v-for="n in 4" :key="n" class="flex items-center gap-3 px-2 py-1.5">
          <Skeleton class="size-4 rounded-sm" />
          <Skeleton class="size-8 rounded-full" />
          <div class="min-w-0 flex-1 space-y-1">
            <Skeleton class="h-3.5 w-32" />
            <Skeleton class="h-3 w-20" />
          </div>
        </div>
      </div>

      <p v-else-if="!knownChats.length" class="py-2 text-xs text-muted-foreground">
        <template v-if="kind === 'telegram'">
          No chats synced yet — they appear once the account is linked. Add one by
          username below.
        </template>
        <template v-else-if="kind === 'imap'">
          No folders yet — they appear after the mailbox's first sync, a minute or
          two after it is connected.
        </template>
        <template v-else>
          No conversations recorded yet — they appear here once messages are
          exchanged. Add a number directly below.
        </template>
      </p>

      <p v-else-if="!visibleChats.length" class="py-2 text-xs text-muted-foreground">
        Nothing matches “{{ search }}”.
      </p>

      <label
        v-for="chat in visibleChats"
        :key="chat.jid"
        class="flex cursor-pointer items-center gap-3 rounded-md px-2 py-1.5 hover:bg-accent"
      >
        <Checkbox
          :model-value="chatState(chat)"
          @update:model-value="toggle(membersOf(chat), $event === true)"
        >
          <template #default="{ state }">
            <MinusIcon v-if="state === 'indeterminate'" class="size-3.5" />
            <CheckIcon v-else class="size-3.5" />
          </template>
        </Checkbox>
        <img v-if="chat.profilePicUrl" :src="chat.profilePicUrl" alt="" class="size-8 rounded-full object-cover">
        <span v-else class="flex size-8 items-center justify-center rounded-full bg-muted">
          <FolderIcon v-if="kind === 'imap'" class="size-3.5" />
          <UsersIcon v-else-if="chat.isGroup" class="size-3.5" />
        </span>
        <span class="min-w-0 flex-1">
          <span class="block truncate text-sm">{{ chat.name }}</span>
          <span
            v-if="secondaryLine(chat)"
            class="block truncate text-xs text-muted-foreground tabular-nums"
          >{{ secondaryLine(chat) }}</span>
          <span
            v-if="chatState(chat) === 'indeterminate'"
            class="block text-xs text-amber-700 dark:text-amber-400"
          >Only one of this person's two chats is included. Tick to include both.</span>
        </span>
        <Badge v-if="chat.isGroup" variant="outline" class="text-[10px]">
          group
        </Badge>
      </label>
    </div>

    <div v-if="addable" class="shrink-0 space-y-1 border-t pt-3">
      <Label for="manual-number" class="text-xs">{{ kind === 'telegram' ? 'Add by @username or t.me link' : 'Add by phone number' }}</Label>
      <div class="flex gap-2">
        <Input
          id="manual-number"
          v-model="manualNumber"
          :placeholder="kind === 'telegram' ? '@username' : '5511999999999'"
          class="min-w-0 flex-1"
          @keydown.enter.prevent="addByNumber"
        />
        <Button
          type="button"
          variant="outline"
          size="icon"
          class="shrink-0"
          :disabled="resolving"
          :aria-label="kind === 'telegram' ? 'Add chat' : 'Add number'"
          @click="addByNumber"
        >
          <PlusIcon class="size-4" />
        </Button>
      </div>
      <p v-if="manualError" class="text-xs text-destructive">
        {{ manualError }}
      </p>
      <p v-else-if="kind === 'telegram'" class="text-xs text-muted-foreground">
        A person, group or channel with a public username. Checked with Telegram
        before it is added, so the account must be connected.
      </p>
      <p v-else class="text-xs text-muted-foreground">
        International format, no “+”. Checked against WhatsApp before it is added.
      </p>
    </div>
  </div>
</template>
