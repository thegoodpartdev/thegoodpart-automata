<script setup lang="ts">
import { ChevronRightIcon } from '@lucide/vue'

/**
 * The token steps of a connect tab. While clients can sign in (`collapsed`),
 * they are the fallback, so they sit closed under "Not working? …" and the
 * sign-in steps lead; otherwise they are the steps, shown as they are.
 *
 * A native `<details>`: keyboard, screen readers and find-in-page work with no
 * script. The triangle turns down when open (`group-open:`).
 *
 * `open` opens it when a token has just been generated, so the steps it fills
 * in are in view; the person can still close it.
 */
defineProps<{ collapsed: boolean, open?: boolean }>()
</script>

<template>
  <details v-if="collapsed" :open="open || undefined" class="group min-w-0 rounded-md border">
    <summary class="flex cursor-pointer list-none items-center gap-2 px-3 py-2 text-sm font-medium select-none [&::-webkit-details-marker]:hidden">
      <ChevronRightIcon class="size-4 shrink-0 text-muted-foreground transition-transform group-open:rotate-90" aria-hidden="true" />
      Not working? Try using a token instead
    </summary>
    <div class="min-w-0 space-y-2 border-t px-3 pt-3 pb-3">
      <slot />
    </div>
  </details>
  <div v-else class="min-w-0 space-y-2">
    <slot />
  </div>
</template>
