/** An outgoing webhook as `/api/instances/:id/webhooks` answers it (`PublicWebhook` in webhook-settings.ts). */
export interface WebhookRow {
  id: string
  url: string
  sources: string[] | null
  textOnly: boolean
  includeText: boolean
  /** Hours a file's download link works; `null` = no links. */
  fileUrlHours: number | null
  headerName?: string
  status: 'active' | 'paused' | 'disabled'
  statusReason?: 'user' | 'creator_lost_access' | 'failing' | 'gone'
  withinPlan: boolean
  failingSince?: string
  lastDeliveredAt?: string
}

export interface WebhookDeliveryRow {
  id: string
  status: 'pending' | 'delivered' | 'failed' | 'skipped'
  attempts: number
  occurredAt: string
  nextAttemptAt?: string
  lastStatus?: number
  lastError?: string
}

/** The part of the URL worth showing in a list: the path is often a secret. */
export function webhookUrlHost(url: string): string {
  try {
    return new URL(url).host
  }
  catch {
    return url
  }
}

type BadgeVariant = 'default' | 'secondary' | 'destructive' | 'outline'

/**
 * A webhook's state, and what to do about it when it is not sending.
 * "22 hours" is `DISABLE_AFTER_MS` in webhook-rules.ts: change both.
 */
export function webhookState(hook: WebhookRow): { label: string, variant: BadgeVariant, hint?: string } {
  if (hook.status === 'active') {
    if (!hook.withinPlan) return { label: 'Not in your plan', variant: 'outline', hint: 'Nothing is sent until you upgrade. After that, only new messages are.' }
    if (hook.failingSince) {
      return { label: 'Failing', variant: 'destructive', hint: `No delivery has worked since ${formatDateTime(hook.failingSince)}. Still trying; it is turned off after 22 hours.` }
    }
    return { label: 'Active', variant: 'default' }
  }
  switch (hook.statusReason) {
    case 'creator_lost_access':
      return { label: 'Stopped', variant: 'destructive', hint: 'Whoever set it up no longer manages this connection. Check the URL, then turn it on.' }
    case 'failing':
      return { label: 'Turned off', variant: 'destructive', hint: 'Every delivery failed for 22 hours. Fix the URL or header, send a test, then turn it on.' }
    case 'gone':
      return { label: 'Turned off', variant: 'destructive', hint: 'The URL answered 410, which means stop sending. Turn it on to send again.' }
    default:
      return { label: 'Paused', variant: 'secondary' }
  }
}

/**
 * Why a delivery or a test did not work, in words. "10 seconds" is
 * `REQUEST_DEADLINE_MS` in webhook-request.ts: change both.
 */
export function webhookOutcome(status?: number, error?: string): string {
  if (status !== undefined) return `The URL answered ${status}`
  switch (error) {
    case 'timeout': return 'No answer within 10 seconds'
    case 'unreachable': return 'Could not connect to the URL'
    case 'refused_address': return 'The URL points to an address this server does not connect to'
    case 'filtered': return 'Does not match this webhook\'s chats or message types'
    case 'message_gone': return 'Message deleted, or not one to send'
    case 'webhook_stopped': return 'The webhook was paused or turned off first'
    case 'plan_limit': return 'Not in your plan at the time'
    case 'expired': return 'Not delivered within a day'
    default: return ''
  }
}
