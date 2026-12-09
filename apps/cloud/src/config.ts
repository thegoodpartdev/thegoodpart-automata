import { z } from 'zod'

/**
 * Everything the cloud service reads from its environment, validated once at
 * boot. A service missing its admin key, database or app URL would come up
 * healthy and fail every request, so it refuses to start instead. The error
 * names each variable and never echoes a value.
 *
 * **`STRIPE_SECRET_KEY` switches Stripe on.** Without it the service still
 * starts — it still owns plan definitions and entitlements — and every billing
 * route answers 503 `billing_not_configured`; any other `STRIPE_*` values are
 * ignored and named in `ignoredStripeVars`, which boot logs. That is what lets a
 * Railway PR environment run: sealed variables (the two secrets) are never
 * copied into one, while the price ids are. With the key set, the other three
 * are required and a missing one refuses to start — a deployment that set
 * billing up must fail loudly on a typo, not pass for "billing off".
 *
 * **`BREVO_API_KEY` switches the CRM sync on**, the same way and for the same
 * reason: without it the sync is off and the list ids are ignored (named in
 * `ignoredBrevoVars`). With the key set, both lists are required and must
 * differ — a key without the marketing list would quietly drop consent people
 * gave.
 *
 * **`POSTHOG_PERSONAL_API_KEY` switches PostHog erasure on** (deleted accounts'
 * persons removed from product analytics), same pattern: without it,
 * `POSTHOG_PROJECT_ID` / `POSTHOG_API_URL` are ignored and named at boot; with
 * it, the project id is required.
 */
const schema = z.object({
  CLOUD_ADMIN_KEY: z.string().min(24, 'use at least 24 characters (openssl rand -hex 24)'),
  CLOUD_DATABASE_URL: z.string().min(1),
  // The web app's public address. Checkout and the Customer Portal send the
  // browser back to it; it is never taken from a request.
  APP_URL: z.string().url().refine(url => /^https?:\/\//i.test(url), 'must be http or https'),
  STRIPE_SECRET_KEY: z.string().min(1).optional(),
  STRIPE_WEBHOOK_SECRET: z.string().min(1).optional(),
  STRIPE_PRICE_BASE: z.string().min(1).optional(),
  STRIPE_PRICE_SEAT: z.string().min(1).optional(),
  BREVO_API_KEY: z.string().min(1).optional(),
  BREVO_PRODUCT_LIST: z.string().regex(/^\d+$/, 'must be a numeric Brevo list id').optional(),
  BREVO_MARKETING_LIST: z.string().regex(/^\d+$/, 'must be a numeric Brevo list id').optional(),
  // Self-hosters who asked for update mail (breaking changes, security
  // advisories) from their install's onboarding — self-host-updates.ts. Optional
  // even with the key: without it signups are stored and synced once it is set.
  BREVO_SELF_HOST_LIST: z.string().regex(/^\d+$/, 'must be a numeric Brevo list id').optional(),
  // Double opt-in for that list: the Brevo template (with the {{ doubleoptin }}
  // link) that asks each address to confirm. Unset = added directly.
  BREVO_SELF_HOST_DOI_TEMPLATE: z.string().regex(/^\d+$/, 'must be a numeric Brevo template id').optional(),
  // Where Brevo sends someone after they confirm. Defaults to this service's
  // own page on the production domain (GET /self-host/confirmed).
  BREVO_SELF_HOST_REDIRECT_URL: z.string().url().refine(url => /^https:\/\//i.test(url), 'must be https').optional(),
  // The IP lookup that decides where the signup page's marketing box may start
  // ticked (consent-region.ts). Defaults to RevBull's zip-prepop service.
  IP_LOOKUP_URL: z.string().url().refine(url => /^https?:\/\//i.test(url), 'must be http or https').optional(),
  // Erasing deleted accounts from PostHog (analytics-erasure.ts). The key
  // switches it on and needs the project id beside it.
  POSTHOG_PERSONAL_API_KEY: z.string().min(1).optional(),
  POSTHOG_PROJECT_ID: z.string().regex(/^\d+$/, 'must be a numeric PostHog project id').optional(),
  // PostHog's app host, never the ingestion proxy (r.getautomata.app), which
  // only forwards event capture.
  POSTHOG_API_URL: z.string().url().refine(url => /^https:\/\//i.test(url), 'must be https').optional(),
  // Only for pointing the sync at a local stub while testing failure handling.
  BREVO_API_URL: z.string().url().refine(url => /^https?:\/\//i.test(url), 'must be http or https').optional(),
  CLOUD_PORT: z.coerce.number().int().min(1).max(65535).optional(),
  // Railway injects PORT into every service; following it is what makes the
  // service listen where the platform routes to.
  PORT: z.coerce.number().int().min(1).max(65535).optional(),
})

export interface StripeSettings {
  secretKey: string
  webhookSecret: string
  /** The flat monthly base price. */
  priceBase: string
  /** The per-seat price, charged for each member beyond the included ones. */
  priceSeat: string
}

export interface BrevoSettings {
  apiKey: string
  apiUrl: string
  /** Every contact is added to it when created. */
  productList: number
  /** A contact whose user gave marketing consent at signup is added to it when created. */
  marketingList: number
  /** Self-hosters who asked for update mail; absent = stored, not synced yet. */
  selfHostList?: number
  /**
   * Double opt-in for `selfHostList`: Brevo mails this template and adds the
   * address only once its link is clicked. Absent = added directly.
   */
  selfHostDoi?: { templateId: number, redirectUrl: string }
}

export interface PosthogSettings {
  apiKey: string
  /** Without a trailing slash, e.g. https://us.posthog.com. */
  apiUrl: string
  projectId: string
}

export interface CloudConfig {
  adminKey: string
  databaseUrl: string
  appUrl: string
  /** Absent when the service runs without Stripe. */
  stripe?: StripeSettings
  /** `STRIPE_*` values set without `STRIPE_SECRET_KEY`, so not used. Logged at boot. */
  ignoredStripeVars: string[]
  /** `BREVO_*` list ids set without `BREVO_API_KEY`, so not used. Logged at boot. */
  ignoredBrevoVars: string[]
  /** Absent when the service runs without the CRM sync. */
  brevo?: BrevoSettings
  /** Absent when deleted accounts are not erased from PostHog. */
  posthog?: PosthogSettings
  /** `POSTHOG_*` values set without `POSTHOG_PERSONAL_API_KEY`, so not used. Logged at boot. */
  ignoredPosthogVars: string[]
  /** zip-prepop's `POST /zip`. */
  ipLookupUrl: string
  port: number
}

const STRIPE_VARS = ['STRIPE_SECRET_KEY', 'STRIPE_WEBHOOK_SECRET', 'STRIPE_PRICE_BASE', 'STRIPE_PRICE_SEAT'] as const
const BREVO_VARS = ['BREVO_API_KEY', 'BREVO_PRODUCT_LIST', 'BREVO_MARKETING_LIST'] as const
/** Optional Brevo settings: ignored (and named at boot) without the key, never required by it. */
const BREVO_OPTIONAL_VARS = ['BREVO_SELF_HOST_LIST', 'BREVO_SELF_HOST_DOI_TEMPLATE', 'BREVO_SELF_HOST_REDIRECT_URL'] as const
const POSTHOG_VARS = ['POSTHOG_PROJECT_ID', 'POSTHOG_API_URL'] as const
/** Where Brevo sends a self-hoster who confirmed, unless BREVO_SELF_HOST_REDIRECT_URL says otherwise. */
export const DEFAULT_SELF_HOST_REDIRECT_URL = 'https://billing.getautomata.app/self-host/confirmed'

export function loadConfig(env: NodeJS.ProcessEnv = process.env): CloudConfig {
  // An empty value in a compose file or .env means "unset", not zero.
  const present = Object.fromEntries(Object.entries(env).filter(([, value]) => value !== ''))
  const parsed = schema.safeParse(present)
  if (!parsed.success) {
    const lines = parsed.error.issues.map(issue => `  ${issue.path.join('.')}: ${issue.message}`)
    throw new Error(`cloud cannot start. Fix these environment variables:\n${lines.join('\n')}`)
  }

  const e = parsed.data
  const set = STRIPE_VARS.filter(name => e[name] !== undefined)
  const stripeOn = e.STRIPE_SECRET_KEY !== undefined
  const brevoSet = [...BREVO_VARS, ...BREVO_OPTIONAL_VARS].filter(name => e[name] !== undefined)
  const brevoOn = e.BREVO_API_KEY !== undefined
  const incomplete = [
    ...(stripeOn
      ? STRIPE_VARS.filter(name => e[name] === undefined)
          .map(name => `  ${name}: set it too — STRIPE_SECRET_KEY turns billing on, and billing needs all four STRIPE_* variables (unset STRIPE_SECRET_KEY to run without billing)`)
      : []),
    ...(brevoOn
      ? BREVO_VARS.filter(name => e[name] === undefined)
          .map(name => `  ${name}: set it too — BREVO_API_KEY turns the CRM sync on, and the sync needs both list ids (unset BREVO_API_KEY to run without it)`)
      : []),
  ]
  if (brevoOn && e.BREVO_PRODUCT_LIST !== undefined && e.BREVO_PRODUCT_LIST === e.BREVO_MARKETING_LIST) {
    incomplete.push('  BREVO_MARKETING_LIST: must differ from BREVO_PRODUCT_LIST — everyone goes on the product list, only those who consented on the marketing one')
  }
  if (brevoOn && e.BREVO_SELF_HOST_LIST !== undefined
    && (e.BREVO_SELF_HOST_LIST === e.BREVO_PRODUCT_LIST || e.BREVO_SELF_HOST_LIST === e.BREVO_MARKETING_LIST)) {
    incomplete.push('  BREVO_SELF_HOST_LIST: must differ from BREVO_PRODUCT_LIST and BREVO_MARKETING_LIST — self-hosters asked for update mail only, not to join either')
  }
  if (brevoOn && e.BREVO_SELF_HOST_DOI_TEMPLATE !== undefined && e.BREVO_SELF_HOST_LIST === undefined) {
    incomplete.push('  BREVO_SELF_HOST_LIST: set it too — BREVO_SELF_HOST_DOI_TEMPLATE asks people to confirm joining that list')
  }
  const posthogOn = e.POSTHOG_PERSONAL_API_KEY !== undefined
  if (posthogOn && e.POSTHOG_PROJECT_ID === undefined) {
    incomplete.push('  POSTHOG_PROJECT_ID: set it too — POSTHOG_PERSONAL_API_KEY turns PostHog erasure on, and it needs the project (unset the key to run without it)')
  }
  if (incomplete.length > 0) {
    throw new Error(`cloud cannot start. Fix these environment variables:\n${incomplete.join('\n')}`)
  }

  return {
    adminKey: e.CLOUD_ADMIN_KEY,
    databaseUrl: e.CLOUD_DATABASE_URL,
    appUrl: e.APP_URL.replace(/\/+$/, ''),
    stripe: stripeOn
      ? {
          secretKey: e.STRIPE_SECRET_KEY!,
          webhookSecret: e.STRIPE_WEBHOOK_SECRET!,
          priceBase: e.STRIPE_PRICE_BASE!,
          priceSeat: e.STRIPE_PRICE_SEAT!,
        }
      : undefined,
    ignoredStripeVars: stripeOn ? [] : [...set],
    brevo: brevoOn
      ? {
          apiKey: e.BREVO_API_KEY!,
          apiUrl: (e.BREVO_API_URL ?? 'https://api.brevo.com/v3').replace(/\/+$/, ''),
          productList: Number(e.BREVO_PRODUCT_LIST),
          marketingList: Number(e.BREVO_MARKETING_LIST),
          selfHostList: e.BREVO_SELF_HOST_LIST === undefined ? undefined : Number(e.BREVO_SELF_HOST_LIST),
          selfHostDoi: e.BREVO_SELF_HOST_DOI_TEMPLATE === undefined
            ? undefined
            : {
                templateId: Number(e.BREVO_SELF_HOST_DOI_TEMPLATE),
                redirectUrl: e.BREVO_SELF_HOST_REDIRECT_URL ?? DEFAULT_SELF_HOST_REDIRECT_URL,
              },
        }
      : undefined,
    ignoredBrevoVars: brevoOn ? [] : [...brevoSet],
    posthog: posthogOn
      ? {
          apiKey: e.POSTHOG_PERSONAL_API_KEY!,
          apiUrl: (e.POSTHOG_API_URL ?? 'https://us.posthog.com').replace(/\/+$/, ''),
          projectId: e.POSTHOG_PROJECT_ID!,
        }
      : undefined,
    ignoredPosthogVars: posthogOn ? [] : POSTHOG_VARS.filter(name => e[name] !== undefined),
    ipLookupUrl: e.IP_LOOKUP_URL ?? 'https://api.revbull-services.com/ip-to-zip/zip',
    port: e.CLOUD_PORT ?? e.PORT ?? 8096,
  }
}
