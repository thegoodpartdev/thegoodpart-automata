<script setup lang="ts">
/**
 * What storing a mailbox's email text means (#331), said once for both places
 * that offer it: the "Store email text on server" dialog on the mailbox's page
 * and the Test connection step of setup.
 */
withDefaults(defineProps<{
  /** The sync found this server's own search ignores message text. */
  unsupported?: boolean
  /** The organization's storage limit; absent = none (self-hosted). */
  limitBytes?: number
  /** What the organization already stores. */
  orgBytes?: number
  /** Open with what search does today; off where a warning above already said it. */
  lead?: boolean
}>(), { lead: true })
</script>

<template>
  <div class="space-y-2 text-sm text-muted-foreground">
    <p v-if="lead">
      <template v-if="unsupported">
        Your mail server can't search inside emails, so your AI assistant can't find an email by
        what it says.
      </template>
      <template v-else>
        Right now your AI assistant searches inside emails with your mail server's own search.
      </template>
    </p>
    <p>
      Store the text of your emails here, encrypted, and your assistant can search inside them in
      every synced folder, by whole words and the start of words.
    </p>
    <ul class="list-disc space-y-1 pl-5">
      <li>The newest emails become searchable within minutes. A large mailbox takes longer to finish.</li>
      <li>Only the text is stored, never attachments. Your emails stay unread on the mail server.</li>
      <li v-if="limitBytes">
        It counts against your organization's storage: {{ formatSize(orgBytes ?? 0) }} of
        {{ formatSize(limitBytes) }} used. When that is full, the oldest emails' text is dropped to make
        room for new ones.
      </li>
      <li>Turn it off any time; that deletes the stored text.</li>
    </ul>
  </div>
</template>
