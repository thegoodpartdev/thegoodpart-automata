type HostedAnswer = { hosted: boolean, oauth?: boolean }

/** `/api/hosted`, fetched once per page load: the shared key and `getCachedData` let every caller after the first reuse its answer. */
function useHostedAnswer() {
  return useFetch<HostedAnswer>('/api/hosted', {
    key: 'hosted',
    getCachedData: (key, nuxtApp) => nuxtApp.payload.data[key] ?? nuxtApp.static.data[key],
  })
}

/**
 * Whether this deployment is the hosted offering, from `/api/hosted`. False on
 * every self-hosted deployment, and while the answer is unknown, so nothing
 * hosted-only flashes onto a self-hosted page.
 */
export function useHosted() {
  const { data } = useHostedAnswer()
  return computed(() => Boolean(data.value?.hosted))
}

/**
 * Whether MCP clients can sign in with OAuth instead of using a token
 * (`NUXT_OAUTH`, #413). False while unknown and on a server too old to say, so
 * connect instructions never send someone to a sign-in that answers 404.
 */
export function useOAuthSignIn() {
  const { data } = useHostedAnswer()
  return computed(() => data.value?.oauth === true)
}
