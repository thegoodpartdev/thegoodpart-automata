/**
 * Daily: expired OAuth codes and tokens, grants nothing can use any more, and
 * dynamically registered clients nobody connected with. See `pruneOAuth` in
 * server/utils/oauth.ts. Safe on several replicas.
 */
export default defineTask({
  meta: {
    name: 'oauth:prune',
    description: 'Delete expired OAuth codes and tokens, revoke dead OAuth grants',
  },
  async run() {
    const result = await pruneOAuth()
    if (result.codes || result.tokens || result.grants || result.clients) {
      console.info(`[oauth] pruned ${result.codes} code(s), ${result.tokens} token(s), ${result.clients} client(s); revoked ${result.grants} grant(s) with no live refresh token`)
    }
    return { result }
  },
})
