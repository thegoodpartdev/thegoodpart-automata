<script setup lang="ts">
import { TriangleAlertIcon } from '@lucide/vue'

/**
 * The one moment a token's plaintext is on screen, with what it means. Opens
 * over the connect steps (HowToConnectDialog) when a token is created or
 * generated; those steps carry the same value once this closes.
 */
const props = defineProps<{ token: string | null, kind: InstanceKind }>()
const emit = defineEmits<{ close: [] }>()

const open = computed({
  get: () => Boolean(props.token),
  set: (value: boolean) => {
    if (!value) emit('close')
  },
})
</script>

<template>
  <Dialog v-model:open="open">
    <DialogContent class="overflow-x-hidden sm:max-w-lg">
      <DialogHeader>
        <DialogTitle>Your token</DialogTitle>
        <DialogDescription class="font-semibold text-destructive">
          Copy it now. This will not be shown again.
        </DialogDescription>
      </DialogHeader>

      <div class="flex items-start gap-2 rounded-md border border-destructive/40 bg-destructive/5 p-3 text-sm">
        <TriangleAlertIcon class="mt-0.5 size-4 shrink-0 text-destructive" />
        <p v-if="kind === 'postgres'">
          Anyone with this token can query this database — and write to it, if you
          granted the write action. Treat it like a password.
        </p>
        <p v-else-if="kind === 'whatsapp'">
          Anyone with this token can read and send WhatsApp messages from this
          account. Treat it like a password.
        </p>
        <p v-else-if="kind === 'telegram'">
          Anyone with this token can read and send Telegram messages from this
          account. Treat it like a password.
        </p>
        <p v-else-if="kind === 'imap'">
          Anyone with this token can read the email in this mailbox, attachments
          included — and save drafts in it, if you granted that action. Treat it
          like a password.
        </p>
      </div>

      <CopyableSnippet v-if="token" :value="token" aria-label="Copy token" />

      <p class="text-sm text-muted-foreground">
        The steps behind this window now include it. If you lose it, generate a new
        one from How to — the old one then stops working.
      </p>

      <DialogFooter>
        <Button @click="emit('close')">
          Done
        </Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
</template>
