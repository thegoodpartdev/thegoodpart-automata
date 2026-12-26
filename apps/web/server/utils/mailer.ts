import nodemailer from 'nodemailer'
import type { Transporter } from 'nodemailer'
import type { EmailBrand } from '../emails/layout'

/**
 * Outbound email, over SMTP from this process.
 *
 * Configured from `NUXT_SMTP_*`. With `NUXT_SMTP_HOST` unset nothing is sent:
 * alerts are still computed, `sendAppEmail` answers false, and the callers that
 * care (the alert bookkeeping, the invitation dialog) treat that as "not
 * delivered" — an alert stays queued for the next sweep, and an invitation's
 * link is still on screen to copy.
 *
 * `NUXT_SMTP_TLS=true` is implicit TLS (port 465). False sends STARTTLS when the
 * server offers it, which is what port 587 wants.
 *
 * **Backup server.** `NUXT_SMTP_FALLBACK_*` names a second SMTP server (Resend:
 * `smtp.resend.com`, user `resend`, the API key as password), tried when the
 * primary refuses or can't be reached. It is a backup only: with
 * `NUXT_SMTP_HOST` unset it is ignored, so every "is mail configured" check
 * elsewhere (email verification, password reset, ops alerts) keeps reading the
 * primary alone. After a primary failure the backup goes first for
 * `PRIMARY_COOLDOWN_MS`, so an outage doesn't make every signup wait out the
 * primary's timeout; the primary is still tried second. A primary that took the
 * message and then failed to say so (a timeout after DATA) means the backup
 * sends it again — a duplicate mail, chosen over a lost one.
 *
 * Account emails (verification, already registered, email-change notice,
 * invitation, password reset, password-changed notice) are HTML with a
 * plain-text alternative, written by the templates in `server/emails/`.
 * Connection alerts are still plain text.
 */

export interface AppEmail {
  to: string
  subject: string
  text?: string
  html?: string
}

interface MailRoute {
  name: 'primary' | 'fallback'
  transport: Transporter
  from: string
}

/** How long the backup goes first after the primary failed. */
const PRIMARY_COOLDOWN_MS = 5 * 60_000

// nodemailer's defaults (2 min to connect, 10 min idle socket) would hold a
// signup request open that long against a dead server before the backup is
// even tried.
const SMTP_TIMEOUTS = { connectionTimeout: 10_000, greetingTimeout: 10_000, socketTimeout: 30_000 }

let primaryTransport: Transporter | undefined
let fallbackTransport: Transporter | undefined
let primaryFailedAt = 0
let warnedUnconfigured = false

function smtpTransport(host: string, port: unknown, tls: unknown, user: unknown, pass: unknown): Transporter {
  return nodemailer.createTransport({
    host,
    port: Number(port) || 587,
    secure: String(tls) === 'true',
    auth: user ? { user: String(user), pass: String(pass ?? '') } : undefined,
    ...SMTP_TIMEOUTS,
  })
}

/** Primary first, then the backup — reversed while the primary is cooling down. Empty = mail not configured. */
function mailRoutes(): MailRoute[] {
  const config = useRuntimeConfig()
  if (!config.smtpHost) {
    if (!warnedUnconfigured) {
      warnedUnconfigured = true
      console.warn('[mailer] NUXT_SMTP_HOST is not set; mail (connection alerts, invitation emails) will not be delivered.')
    }
    return []
  }

  primaryTransport ??= smtpTransport(config.smtpHost, config.smtpPort, config.smtpTls, config.smtpUsername, config.smtpPassword)
  const routes: MailRoute[] = [{ name: 'primary', transport: primaryTransport, from: String(config.mailFrom ?? '') }]

  const fallbackHost = String(config.smtpFallbackHost ?? '').trim()
  if (fallbackHost) {
    fallbackTransport ??= smtpTransport(
      fallbackHost,
      config.smtpFallbackPort,
      config.smtpFallbackTls,
      config.smtpFallbackUsername,
      config.smtpFallbackPassword,
    )
    const fallback: MailRoute = {
      name: 'fallback',
      transport: fallbackTransport,
      from: String(config.mailFromFallback || config.mailFrom || ''),
    }
    if (Date.now() - primaryFailedAt < PRIMARY_COOLDOWN_MS) routes.unshift(fallback)
    else routes.push(fallback)
  }
  return routes
}

/**
 * What the account-email templates need to know about this deployment. The
 * logo and any link built here need `NUXT_PUBLIC_APP_URL`; without it the
 * header shows the wordmark as text. The company address and "contact us"
 * appear in hosted mode only — a self-hosted install's users are not ours.
 */
export function emailBrand(): EmailBrand {
  const appUrl = String(useRuntimeConfig().public.appUrl ?? '').trim().replace(/\/+$/, '')
  return { appUrl: appUrl || undefined, hosted: hostedMode() }
}

/**
 * Send one email. Answers whether it went out; never throws.
 *
 * A caller here is a background sweep or a webhook ack, and neither has anyone
 * to report a failure to — so it is logged here, with what to check, and the
 * caller decides what "not sent" means for its own bookkeeping.
 */
export async function sendAppEmail(mail: AppEmail): Promise<boolean> {
  if (!mail.to) return false

  const routes = mailRoutes()
  if (!routes.length) return false

  const { mailFromName } = useRuntimeConfig()

  for (const route of routes) {
    try {
      await route.transport.sendMail({
        from: mailFromName ? { name: mailFromName, address: route.from } : route.from,
        to: mail.to,
        subject: mail.subject,
        text: mail.text || undefined,
        html: mail.html || undefined,
      })
      if (route.name === 'primary') primaryFailedAt = 0
      else console.warn(`[mailer] sent "${mail.subject}" through the backup SMTP server.`)
      return true
    }
    catch (error) {
      // A refused recipient says nothing about the server's health, so it
      // doesn't put the primary behind the backup for everyone else.
      if (route.name === 'primary' && (error as { code?: string })?.code !== 'EENVELOPE') primaryFailedAt = Date.now()
      const settings = route.name === 'primary'
        ? 'NUXT_SMTP_HOST and friends, and that NUXT_MAIL_FROM'
        : 'NUXT_SMTP_FALLBACK_HOST and friends, and that NUXT_MAIL_FROM_FALLBACK (or NUXT_MAIL_FROM)'
      console.error(
        `[mailer] ${route.name} SMTP could not send "${mail.subject}" to ${mail.to}. `
        + `Check ${settings} is an address the SMTP server may send as:`,
        error,
      )
    }
  }
  return false
}
