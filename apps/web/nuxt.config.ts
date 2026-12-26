import tailwindcss from '@tailwindcss/vite'
import { WHATSAPP_INSTRUCTIONS } from './server/utils/mcp-instructions'

// https://nuxt.com/docs/api/configuration/nuxt-config
export default defineNuxtConfig({
  compatibilityDate: '2025-07-15',
  devtools: { enabled: true },
  // vue-sonner 2 no longer injects its own stylesheet. Without it every toast
  // renders as unstyled text after the page content — below the fold, so
  // error toasts were created and never seen.
  css: ['vue-sonner/style.css', '~/assets/css/tailwind.css'],

  app: {
    head: {
      meta: [
        // The page's own --background, so a mobile browser's chrome matches it.
        { name: 'theme-color', content: '#f4f1e8' },
      ],
      link: [
        { rel: 'icon', href: '/favicon.ico', sizes: 'any' },
        { rel: 'icon', href: '/favicon-16x16.png', type: 'image/png', sizes: '16x16' },
        { rel: 'icon', href: '/favicon-32x32.png', type: 'image/png', sizes: '32x32' },
        { rel: 'apple-touch-icon', href: '/apple-touch-icon.png', sizes: '180x180' },
      ],
    },
  },

  vite: {
    plugins: [
      tailwindcss(),
    ],
  },

  modules: ['shadcn-nuxt', '@nuxtjs/mcp-toolkit'],

  routeRules: {
    // The OAuth consent screen and endpoints (#413). Never framed (a framed
    // consent screen is a clickjacking kit for "Allow access"), never cached,
    // and no Referer: the page URL carries the request's state and PKCE
    // challenge, and the token endpoint's answers carry tokens.
    '/oauth/**': {
      headers: {
        'x-frame-options': 'DENY',
        'content-security-policy': "frame-ancestors 'none'",
        'cache-control': 'no-store',
        'referrer-policy': 'no-referrer',
      },
    },
  },

  nitro: {
    // Required. unimport 7.2's default regex scanner (nitropack 2.14 / Nuxt 4.7)
    // stops seeing identifiers after a TypeScript generic holding a string-literal
    // type, e.g. `new Map<string, 'a' | 'b'>()` — every auto-import below such a
    // line is silently left out, builds and typechecks fine, then throws
    // `ReferenceError: X is not defined` at runtime (unjs/unimport#602; #456 took
    // production down that way). The oxc parser reads the code as an AST instead.
    // scripts/check-free-refs.mjs, run in the Dockerfile build, catches any
    // auto-import that still goes missing.
    imports: { parser: 'oxc' },
    experimental: {
      // Required. MCP tool handlers are invoked by the MCP SDK and receive its
      // `RequestHandlerExtra` — not an H3 event. `useEvent()` is the only way to
      // reach per-request credentials from inside a tool, and it needs this flag.
      asyncContext: true,
      // Required for `scheduledTasks` below and for server/tasks/ to be built.
      tasks: true,
    },
    /**
     * The connection sweep. It is not a backstop for the webhook — a close
     * Evolution intends to retry emits no `connection.update` at all, so this is
     * the only thing that ever sees a session that dropped and stayed dropped.
     *
     * Runs in-process, once per running instance of this server. More than one
     * replica means more than one sweep, and so duplicate emails; keep this
     * service to a single instance or give the sweep a lock first.
     */
    scheduledTasks: {
      // Outgoing webhooks: messages no hint announced, then whatever is due.
      // Connections are claimed and webhooks leased, so replicas are fine, and
      // both bound their own length.
      '* * * * *': ['webhooks:detect', 'webhooks:deliver'],
      '17 * * * *': ['webhooks:prune'],
      // Every five minutes so an outage that outlasts the 10-minute grace is
      // mailed soon after it does. Webhook re-registration stays hourly.
      '*/5 * * * *': ['alerts:sweep'],
      '0 * * * *': ['alerts:register-webhooks'],
      // Mailbox headers. Safe on several replicas: each mailbox is leased.
      '*/2 * * * *': ['imap:sync'],
      // Recorded tool calls past their 30 days. Idempotent, so replicas are fine.
      '23 4 * * *': ['mcp:prune-tool-calls'],
      // Expired OAuth codes and tokens, dead grants. Idempotent, replicas fine.
      '41 4 * * *': ['oauth:prune'],
      // WhatsApp connections never paired within an hour (leased per row), and
      // upload links an hour past expiry (idempotent). Replicas are fine.
      '*/10 * * * *': ['instances:reap-unpaired', 'uploads:prune'],
    },
  },

  mcp: {
    // Static: the toolkit reads it before auth has run, so it cannot vary by
    // connection. Per-kind `instructions` can, and do.
    name: 'MCP Controller',
    version: '0.1.0',
    route: '/mcp',
    // The fallback, used for an unauthenticated request and if the hook in
    // server/plugins/mcp-instructions.ts ever stops firing. WhatsApp rather than
    // something neutral, so a degradation lands on today's behaviour.
    instructions: WHATSAPP_INSTRUCTIONS,
    // Opt out of evlog wide-events on the MCP route. Request bodies and headers on
    // /mcp carry bearer tokens; see server/utils/redact.ts.
    logging: false,
  },

  runtimeConfig: {
    // The app's own database: users, sessions, organizations, connections,
    // tokens. Required. Tables live in the `app` schema and are migrated at boot.
    databaseUrl: '',

    // Outbound mail (connection alerts, invitation emails). Optional: with no
    // host, mail is computed and not delivered. See server/utils/mailer.ts.
    smtpHost: '',
    smtpPort: '587',
    smtpUsername: '',
    smtpPassword: '',
    smtpTls: 'false',
    mailFrom: '',
    mailFromName: 'Automata MCP',
    // Backup SMTP server (e.g. Resend), tried when the one above refuses or
    // can't be reached. Optional, and used only while smtpHost is set.
    // mailFromFallback defaults to mailFrom. See server/utils/mailer.ts.
    smtpFallbackHost: '',
    smtpFallbackPort: '587',
    smtpFallbackUsername: '',
    smtpFallbackPassword: '',
    smtpFallbackTls: 'false',
    mailFromFallback: '',
    // Where a WhatsApp reconnect loop on the deployment's own Evolution server
    // is reported, since only whoever runs that service can end it. Optional:
    // empty sends no operator mail. On the hosted offering, setting it is what
    // lets the customer-facing wording say the fix is on us. See alerts.ts.
    opsAlertEmail: '',

    // The *default* Evolution server, used by any WhatsApp connection that did
    // not bring its own. Optional: with these unset the app still runs, and the
    // WhatsApp create flow requires the user to supply a server.
    evolutionUrl: '',
    // That server's global key. Used ONLY to create and delete instances on it,
    // by server/utils/instances.ts. Never stored on a record and never used to
    // serve a request on behalf of a user — see server/utils/evolution.ts. A
    // user-supplied server carries its own key on the instance row instead; the
    // two are never cross-paired.
    evolutionAdminKey: '',
    // Read-only connection to Evolution's own Postgres, behind both
    // `read-messages` and `search-messages`. Unset, both fail for accounts on the
    // default server (announced once at startup); a bring-your-own connection
    // carries its own URL instead. This reaches every user's messages, so the
    // role behind it must be SELECT-only — see server/utils/evolution-db.ts and
    // docs/whatsapp.md "Reading and searching messages".
    evolutionDatabaseUrl: '',
    // That server's share of new WhatsApp connections beside the extra servers
    // below: 1 when unset, 0 takes none. Matters only with extra servers.
    evolutionWeight: '',
    // More Evolution servers of this deployment, each with its own Redis and
    // Postgres — hosted only; leave unset for a single server. JSON array of
    // { name, url, adminKey, databaseUrl, weight? }; malformed refuses to
    // start. New connections go to whichever server has the fewest per unit of
    // weight. See server/utils/evolution-servers.ts.
    evolutionExtraServers: '',
    // What decides whether a WhatsApp connection is looping or stuck when its
    // Evolution server reports its own `health` (the fork from 3.3.0):
    // `compare` (default) keeps the app's own signals and logs every
    // disagreement with Evolution's report; `use` lets the report decide. See
    // server/utils/evolution-health.ts and ju-li/automata-mcp#306.
    evolutionHealth: 'compare',

    // The *default* Telegram bridge (apps/telegram-bridge), for Telegram
    // connections that did not bring their own. Optional, like Evolution's.
    telegramUrl: '',
    // That bridge's admin key. Creates and deletes sessions only; never used to
    // read or send on a user's behalf — see server/utils/telegram.ts.
    telegramAdminKey: '',
    // Read-only connection to that bridge's database as telegram_reader, behind
    // list-, read- and search-telegram-messages. Unset, those fail for
    // connections on the default bridge (announced at startup).
    telegramDatabaseUrl: '',
    // Where the bridge posts connection events for alerting. Unset, the public
    // app URL + /api/webhook/telegram; set it where the bridge cannot reach that
    // (in development, http://host.docker.internal:3000/api/webhook/telegram).
    telegramWebhookUrl: '',
    // That bridge's share of new Telegram connections beside the extra bridges
    // below: 1 when unset, 0 takes none. Matters only with extra bridges.
    telegramWeight: '',
    // More bridges of this deployment, each with its own database — hosted
    // only; leave unset for a single bridge. JSON array of
    // { name, url, adminKey, databaseUrl, weight? }; malformed refuses to
    // start. New connections go to whichever bridge has the fewest per unit of
    // weight. See server/utils/telegram-bridges.ts.
    telegramExtraBridges: '',

    // IMAP mailboxes: how far back the header sync reaches, per folder, and the
    // largest attachment a tool will fetch. Attachments are fetched from the
    // mail server on request and never stored. See server/utils/imap-sync.ts.
    imapBackfillDays: '365',
    imapBackfillMax: '50000',
    imapAttachmentMaxBytes: String(10 * 1024 * 1024),

    // Encrypts message content at rest — today the synced mail headers — and
    // keys the blind index that searches it. 32 bytes, base64 or hex
    // (`openssl rand -base64 32`). Never stored in the database. Unset = mail
    // connections stop syncing; malformed = the server refuses to start.
    // Previous keys (comma-separated) still open old values while rows are
    // re-sealed after a rotation. See server/utils/message-crypto.ts and
    // docs/encryption.md.
    encryptionMasterKey: '',
    encryptionPreviousKeys: '',

    // WhatsApp / Telegram media downloads (download-whatsapp-media,
    // download-telegram-media): the largest file fetched at all, and the
    // largest returned inline in the tool result. Between the two, the tool
    // hands back a short-lived signed URL instead. Never stored. See
    // server/utils/media.ts.
    mediaMaxBytes: String(25 * 1024 * 1024),
    mediaInlineMaxBytes: String(5 * 1024 * 1024),
    // Seals the signed download URLs. Unset = a random key per process (links
    // then end with the process); set it for several replicas.
    mediaUrlSecret: '',

    // Per-minute budgets on /mcp, so one runaway agent loop cannot slow the
    // shared backends for everyone: every request per token and per
    // organization, and calls to costly tools (searches, run-query) per
    // connection. 0 turns one off. Over budget = 429 with Retry-After. See
    // server/utils/mcp-rate-limit.ts and docs/self-hosting.md.
    mcpRateTokenPerMinute: '120',
    mcpRateOrgPerMinute: '600',
    mcpRateExpensivePerMinute: '30',
    // Optional Redis for state that should hold across replicas — those
    // budgets, and the short-lived caches in shared-cache.ts (chat listing,
    // history setting). Set on the hosted offering; unset, both are kept
    // in-process. Unreachable =
    // in-process too, never an error. Use a database number of its own
    // (Evolution's cache uses /6). See server/utils/redis.ts.
    redisUrl: '',

    // Let a user-supplied Postgres DSN or Evolution URL point at a private or
    // loopback address. Correct for a single-tenant, self-hosted deployment;
    // wrong for anything shared, where it lets one user's connection reach this
    // deployment's own backends. See server/utils/net-guard.ts.
    allowPrivateTargets: false,

    // Who may create an account without an invitation: `open` or `invite-only`.
    // Invite-only lets the first account on an empty database through, so a new
    // deployment still works unconfigured. See server/utils/signup-policy.ts.
    signup: 'invite-only',
    // Optional, invite-only mode only: a shared code that lets its holder sign
    // up and create their own organization. When set, the first account needs
    // it too.
    signupCode: '',
    // Prove an address before it becomes a sign-in: `auto` (on when
    // NUXT_SMTP_HOST is set), `required` or `off`; anything else is read as
    // required. See server/utils/email-verification.ts.
    emailVerification: 'auto',
    // OAuth sign-in for MCP connectors (#413). On whenever NUXT_PUBLIC_APP_URL
    // is a usable issuer (https, or loopback http). Empty or `on` = on, `off` =
    // off, anything else = off and logged. See server/utils/oauth.ts.
    oauth: '',

    webhookUrl: '',
    webhookSecret: '',

    // The hosted offering only: the cloud service (apps/cloud) that sells plans
    // and owns Stripe. Unset — every self-hosted deployment — means no plans,
    // no limits, no Billing page and no hosted events. See server/utils/cloud.ts
    // and docs/billing.md.
    cloudUrl: '',
    cloudAdminKey: '',
    // Self-hosted only: where onboarding's "email me about breaking changes and
    // security advisories" signup is posted — our cloud service's public
    // endpoint (apps/cloud/src/self-host-updates.ts). The admin's address
    // leaves this install only when they submit it there. `off` hides the
    // offer. Ignored on the hosted offering. See server/utils/onboarding.ts.
    selfHostUpdatesUrl: 'https://billing.getautomata.app/self-host/updates',
    // Hosted offering only: a promotion banner for organizations on Free, as
    // `Holiday,YYYY-MM-DD,CODE,details` (end date inclusive, US Eastern). Empty
    // = no banner. See server/utils/promo.ts.
    promo: '',
    // Superseded by cloudUrl. Still read so a hosted deployment that upgrades
    // without setting the new variables keeps its plans on (fail closed).
    billing: '',

    public: {
      appUrl: '',
      // Operator's status note (NUXT_PUBLIC_STATUS_NOTE), a banner at the top
      // of every page while non-empty — outages, maintenance. Plain text; read
      // at startup, so changing it takes a restart, not a rebuild. See
      // app/components/StatusNote.vue.
      statusNote: '',
      // Product analytics in the browser, hosted offering only: the plugin
      // also asks /api/hosted, so a self-hosted deployment never loads it even
      // with a key set. Cookieless, follows each organization's telemetry
      // switch. See app/plugins/posthog.client.ts and docs/billing.md.
      posthogKey: '',
      // Our reverse proxy in front of PostHog's US ingestion, so ad blockers
      // that list *.posthog.com leave it alone. The UI host is only for links
      // PostHog builds (toolbar), never a request the page makes.
      posthogHost: 'https://r.getautomata.app',
      posthogUiHost: 'https://us.posthog.com',
      // The git commit this image was built from, baked in by CI at build
      // time via NUXT_PUBLIC_GIT_SHA (see deploy-image.yml). Empty in a
      // plain `pnpm dev`, so the footer then stays hidden.
      gitSha: '',
    },
  },

  shadcn: {
    /**
     * Prefix for all the imported component.
     * @default "Ui"
     */
    prefix: '',
    /**
     * Directory that the component lives in.
     * Will respect the Nuxt aliases.
     * @link https://nuxt.com/docs/api/nuxt-config#alias
     * @default "@/components/ui"
     */
    componentDir: '@/components/ui',
  },
})
