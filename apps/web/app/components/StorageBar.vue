<script setup lang="ts">
/** How full an organization's storage is. A limit of 0 reads as full. */
const props = defineProps<{ used: number, limit: number }>()

const share = computed(() => props.limit > 0 ? Math.min(100, Math.round((props.used / props.limit) * 100)) : 100)
</script>

<template>
  <div class="h-2 overflow-hidden rounded-full bg-muted">
    <div class="h-full rounded-full bg-primary" :style="{ width: `${share}%` }" />
  </div>
</template>
