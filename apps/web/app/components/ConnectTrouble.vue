<script setup lang="ts">
import { RotateCwIcon } from '@lucide/vue'
import type { RouteLocationRaw } from 'vue-router'

/**
 * "Having trouble connecting?" under a pairing QR (#386). Replaces the list of
 * likely causes WhatsApp's screen used to carry (#258): users who were stuck
 * did not get through by reading causes, they got through by refreshing the
 * page, or by deleting the connection and creating it again. So it offers
 * exactly those two, in that order, as buttons.
 *
 * Managers only — the panels show a QR to nobody else, and delete is refused
 * to anyone who does not manage the connection.
 */
const props = withDefaults(defineProps<{
  id: string
  label?: string
  kind: InstanceKind
  /** First-run setup: delete returns to its form, and refresh stays inside the run. */
  setup?: boolean
}>(), { label: undefined, setup: false })

/** Setup only: a reload would end the run (`welcome:active` is per page load), so the panel restarts pairing in place. */
const emit = defineEmits<{ restart: [] }>()

const open = defineModel<boolean>('open', { default: false })

function refreshPage() {
  if (props.setup) emit('restart')
  else window.location.reload()
}

/** Back to the create form, with this connector already picked. */
const next = computed<RouteLocationRaw>(() => ({
  path: props.setup ? '/welcome' : '/instances/new',
  query: { kind: props.kind },
}))
</script>

<template>
  <details
    class="w-full max-w-sm rounded-md border p-3 text-sm"
    :open="open"
    @toggle="open = ($event.target as HTMLDetailsElement).open"
  >
    <summary class="cursor-pointer font-medium">
      Having trouble connecting?
    </summary>
    <ol class="mt-3 space-y-3">
      <li class="flex items-center justify-between gap-3">
        <div>
          <p class="font-medium">
            1. Refresh the page
          </p>
          <p class="text-muted-foreground">
            Loads a fresh code.
          </p>
        </div>
        <Button variant="outline" size="sm" class="shrink-0" @click="refreshPage">
          <RotateCwIcon class="size-4" />
          Refresh
        </Button>
      </li>
      <li class="flex items-center justify-between gap-3">
        <div>
          <p class="font-medium">
            2. Delete it and try again
          </p>
          <p class="text-muted-foreground">
            If refreshing didn't help. Removes this connection and takes you back to set it up again.
          </p>
        </div>
        <div class="shrink-0">
          <DeleteConnectionDialog
            :id="id"
            :label="label"
            :kind="kind"
            :next="next"
            trigger-label="Delete and try again"
            trigger-variant="outline"
            trigger-size="sm"
          />
        </div>
      </li>
    </ol>
    <p v-if="kind === 'whatsapp'" class="mt-3 text-xs text-muted-foreground">
      If WhatsApp itself says it couldn't link the device, wait a few hours before
      trying again: WhatsApp limits how often a number can link devices, and more
      attempts can extend the wait.
    </p>
  </details>
</template>
