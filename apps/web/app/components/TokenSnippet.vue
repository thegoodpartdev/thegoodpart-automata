<script setup lang="ts">
/**
 * A step's value that carries the token (the token itself, a header, a
 * command, a URL with it). Once the plaintext is on screen, an ordinary
 * CopyableSnippet; before that, the field itself holds the Generate token
 * button — never a masked value that looks copyable.
 */
defineProps<{ value: string, wrap?: boolean, ariaLabel?: string }>()

const field = inject(TOKEN_FIELD)
if (!field) throw new Error('TokenSnippet needs ConnectInstructions around it')
const { known, generateBlock, generating, generate } = field
</script>

<template>
  <CopyableSnippet v-if="known" :value="value" :wrap="wrap" :aria-label="ariaLabel" />
  <div
    v-else
    class="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2 rounded-md border border-dashed bg-muted px-3 py-2 text-sm"
  >
    <template v-if="!generateBlock">
      <Button size="sm" :disabled="generating" @click="generate">
        {{ generating ? 'Generating…' : 'Generate token' }}
      </Button>
      <span class="text-muted-foreground">A token is a password for your AI. It is shown once.</span>
    </template>
    <span v-else class="text-muted-foreground">{{ generateBlock }}</span>
  </div>
</template>
