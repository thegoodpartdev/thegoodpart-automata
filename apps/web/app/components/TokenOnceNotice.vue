<script setup lang="ts">
import { TriangleAlertIcon } from '@lucide/vue'

/** Above token steps once a token is on screen (TokenSnippet filled in). */
</script>

<template>
  <p class="flex items-start gap-2 rounded-md border border-destructive/40 bg-destructive/5 p-3 text-sm">
    <TriangleAlertIcon class="mt-0.5 size-4 shrink-0 text-destructive" aria-hidden="true" />
    <span>
      The token in these steps is shown only this once. Copy what you need now, and
      treat it like a password.
    </span>
  </p>
</template>
