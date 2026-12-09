<script setup lang="ts">
import type { RouteLocationRaw } from 'vue-router'
import type { ButtonVariants } from '@/components/ui/button'
import { assertNever } from '#shared/connection'

/**
 * Remove a connection, behind a typed confirmation.
 *
 * Shared by both dashboard panels rather than duplicated in each: the flow is
 * identical — same typed `delete` gate, same navigation away, same "the row and
 * its tokens go, the remote thing may not" reasoning — and only the prose
 * differs by kind. The panels themselves stay separate; this is one part of
 * them, not the whole.
 *
 * What the deletion actually releases per kind is `deleteInstance()`'s business,
 * not this dialog's. All the wording has to get right is what the owner loses.
 */
const props = withDefaults(defineProps<{
  id: string
  label?: string
  kind: InstanceKind
  /**
   * Where to go once it is gone. The connection list by default; "Delete and
   * try again" (ConnectTrouble.vue) sends the create form for the same kind.
   */
  next?: RouteLocationRaw
  /** The button that opens the dialog. Defaults to "Remove connection/account". */
  triggerLabel?: string
  triggerVariant?: ButtonVariants['variant']
  triggerSize?: ButtonVariants['size']
}>(), { next: '/instances', triggerLabel: undefined, triggerVariant: 'destructive', triggerSize: 'default' })

/** What the owner calls the thing: a messaging account, or a connection to a database. */
const noun = computed<'connection' | 'account'>(() => {
  switch (props.kind) {
    case 'postgres':
    case 'imap':
      return 'connection'
    case 'whatsapp':
    case 'telegram':
      return 'account'
    default:
      return assertNever(props.kind, 'connection kind')
  }
})

const { busy, run } = useApiAction()
const confirmation = ref('')

/** Typed exactly, or the button stays disabled. */
const confirmed = computed(() => confirmation.value === 'delete')

async function destroy() {
  await run(
    async () => {
      await $fetch(`/api/instances/${props.id}`, { method: 'DELETE' })
      track('connection_deleted', { connection_id: props.id, kind: props.kind })
      await navigateTo(props.next)
    },
    {
      success: noun.value === 'connection' ? 'Connection removed' : 'Account removed',
      // A generic, deliberately: the failures here answer "Not found" or "Not
      // signed in", which is a worse thing to show someone than this sentence.
      failure: `Could not remove the ${noun.value}`,
      preferServerMessage: false,
      // Navigating away — clearing the flag would re-enable a button on a page
      // that is already going.
      keepBusyOnSuccess: true,
    },
  )
}
</script>

<template>
  <AlertDialog>
    <AlertDialogTrigger as-child>
      <Button :variant="triggerVariant" :size="triggerSize" :disabled="busy">
        {{ triggerLabel ?? (noun === 'connection' ? 'Remove connection' : 'Remove account') }}
      </Button>
    </AlertDialogTrigger>
    <AlertDialogContent>
      <AlertDialogHeader>
        <AlertDialogTitle>Remove “{{ label }}”?</AlertDialogTitle>
        <AlertDialogDescription>
          <template v-if="kind === 'postgres'">
            This deletes the stored connection string and every connector token
            issued for it, and your AI assistant immediately loses access. Your database
            and its data are not touched. This cannot be undone.
          </template>
          <template v-else-if="kind === 'whatsapp'">
            This permanently deletes the connection, every message and chat
            stored for it, and every connector token issued for it. Your AI
            assistant immediately loses access. This cannot be undone.
          </template>
          <template v-else-if="kind === 'telegram'">
            This logs this app out of the Telegram account and permanently
            deletes every message and chat synced for it, and every connector
            token issued for it. Your AI assistant immediately loses access. Your
            Telegram account itself is not touched. This cannot be undone.
          </template>
          <template v-else-if="kind === 'imap'">
            This deletes the stored password, every email header synced for
            it, and every connector token issued for it, and your AI assistant
            immediately loses access. Your mailbox and its mail are not
            touched. This cannot be undone.
          </template>
        </AlertDialogDescription>
      </AlertDialogHeader>

      <div class="space-y-2">
        <Label for="confirm">Type <span class="font-mono">delete</span> to confirm</Label>
        <Input id="confirm" v-model="confirmation" autocomplete="off" />
      </div>

      <AlertDialogFooter>
        <AlertDialogCancel @click="confirmation = ''">
          Cancel
        </AlertDialogCancel>
        <AlertDialogAction :disabled="!confirmed || busy" @click="destroy">
          Remove permanently
        </AlertDialogAction>
      </AlertDialogFooter>
    </AlertDialogContent>
  </AlertDialog>
</template>
