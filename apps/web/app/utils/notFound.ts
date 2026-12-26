/**
 * Whether a request failed because what it asked for is gone (404), from a
 * `$fetch` error or a `useFetch` one: ofetch's carries `statusCode` and
 * `status`, Nuxt's `statusCode`.
 */
export function isNotFound(error: unknown): boolean {
  const e = error as { statusCode?: number, status?: number } | null | undefined
  return e?.statusCode === 404 || e?.status === 404
}
