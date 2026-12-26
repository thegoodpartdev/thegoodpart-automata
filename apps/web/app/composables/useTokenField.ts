import type { ComputedRef, InjectionKey } from 'vue'

/**
 * What every token field in one set of connect steps shares (TokenSnippet):
 * whether the plaintext is on screen, and the one Generate token action that
 * fills them all. Provided by ConnectInstructions.
 */
export interface TokenFieldContext {
  known: ComputedRef<boolean>
  /** Why this viewer may not generate a token, shown in the field; unset when they may. */
  generateBlock: ComputedRef<string | undefined>
  generating: ComputedRef<boolean>
  generate: () => void
}

export const TOKEN_FIELD: InjectionKey<TokenFieldContext> = Symbol('token-field')
