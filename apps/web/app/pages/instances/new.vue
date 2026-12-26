<script setup lang="ts">
/**
 * Add a connection: the picker and the chosen kind's form
 * (ConnectionCreateForm), then on to the new connection's page, where pairing
 * and tokens live. A mailbox stops on the way for its Test connection step
 * (ImapConnectionTest: can its search look inside emails, and if not, store
 * email text?) — held in the URL (`?connection=`), so a reload shows the test
 * again rather than the form, which would create a second connection.
 */
const route = useRoute()
// `?kind=` preselects a connector: "Delete and try again" lands here with the one just removed.
const kind = ref<InstanceKind | undefined>(kindFromQuery(route.query.kind))
const testing = computed(() => typeof route.query.connection === 'string' ? route.query.connection : undefined)

async function opened(instance: { id: string, kind: InstanceKind }) {
  if (instance.kind === 'imap') {
    await navigateTo({ query: { connection: instance.id } })
    return
  }
  await navigateTo(`/instances/${instance.id}`)
}

async function tested() {
  if (testing.value) await navigateTo(`/instances/${testing.value}`)
}

/** The mailbox is gone (deleted elsewhere): back to the picker. */
async function gone() {
  await navigateTo({ query: {} })
}
</script>

<template>
  <!--
    The picker takes the layout's full width so its cards sit in a grid; the
    form for a chosen kind is a single column of inputs and stays narrow.
  -->
  <div class="mx-auto space-y-6" :class="testing ? 'max-w-xl' : kind ? 'max-w-md' : 'max-w-5xl'">
    <template v-if="testing">
      <div>
        <h1 class="font-heading text-2xl font-semibold">
          Test the connection
        </h1>
        <p class="mt-1 text-sm text-muted-foreground">
          Your mailbox is connected. One check that your AI assistant can search inside your emails.
        </p>
      </div>

      <ImapConnectionTest :id="testing" @done="tested" @gone="gone" />
    </template>

    <template v-else>
      <div>
        <h1 class="font-heading text-2xl font-semibold">
          Add a connection
        </h1>
        <p class="mt-1 text-sm text-muted-foreground">
          Each connection gets its own connector, and each connector token
          reaches exactly one connection.
        </p>
      </div>

      <ConnectionCreateForm v-model:kind="kind" @created="opened" />
    </template>
  </div>
</template>
