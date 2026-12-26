<script setup lang="ts">
/**
 * "Store email text on server" (#331), under Manage on a mailbox's page: a
 * button that shows whether it is on, and asks before either change — on
 * stores the mailbox's text here, off deletes it.
 */
const props = defineProps<{
  enabled: boolean
  unsupported?: boolean
  limitBytes?: number
  orgBytes?: number
  disabled?: boolean
}>()

const emit = defineEmits<{ change: [enabled: boolean] }>()
</script>

<template>
  <AlertDialog>
    <AlertDialogTrigger as-child>
      <Button variant="outline" :disabled="disabled" :aria-pressed="props.enabled">
        <span
          aria-hidden="true"
          class="relative inline-flex h-4 w-7 shrink-0 items-center rounded-full transition-colors"
          :class="props.enabled ? 'bg-primary' : 'bg-muted-foreground/30'"
        >
          <span
            class="size-3 rounded-full bg-background shadow-sm transition-transform"
            :class="props.enabled ? 'translate-x-3.5' : 'translate-x-0.5'"
          />
        </span>
        Store email text on server
      </Button>
    </AlertDialogTrigger>
    <AlertDialogContent>
      <AlertDialogHeader>
        <AlertDialogTitle>
          {{ props.enabled ? 'Stop storing email text?' : 'Store email text on server?' }}
        </AlertDialogTitle>
        <AlertDialogDescription as="div">
          <p v-if="props.enabled && props.unsupported" class="text-sm text-muted-foreground">
            The stored text of this mailbox will be deleted. Your mail server can't search inside
            emails, so your AI assistant will no longer be able to find an email by what it says.
          </p>
          <p v-else-if="props.enabled" class="text-sm text-muted-foreground">
            The stored text of this mailbox will be deleted. Your AI assistant will then search inside
            emails with your mail server's own search.
          </p>
          <MailTextStorageInfo
            v-else
            :unsupported="props.unsupported"
            :limit-bytes="props.limitBytes"
            :org-bytes="props.orgBytes"
          />
        </AlertDialogDescription>
      </AlertDialogHeader>
      <AlertDialogFooter>
        <AlertDialogCancel>Cancel</AlertDialogCancel>
        <AlertDialogAction @click="emit('change', !props.enabled)">
          {{ props.enabled ? 'Stop and delete' : 'Store email text' }}
        </AlertDialogAction>
      </AlertDialogFooter>
    </AlertDialogContent>
  </AlertDialog>
</template>
