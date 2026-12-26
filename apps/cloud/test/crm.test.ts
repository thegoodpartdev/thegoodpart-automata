// The Brevo contact's subscription history: PRO_ENDED_ON and PRO_EVER_PAID.
//
//   pnpm test:crm
//
// `attributesOf()` is tested on its own. The query behind it (`loadUsers()`)
// needs a real Postgres: set TEST_DATABASE_URL to a role that may CREATE
// DATABASE (the local compose Postgres will do). The test creates a throwaway
// database, builds the few `app` columns the query reads plus the real `cloud`
// schema (`ensureCloudSchema`), and drops the database at the end. Without the
// variable those cases are skipped, never faked.

import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { after, before, describe, test } from 'node:test'
import postgres from 'postgres'
import { attributesOf, Crm, type CrmUser, withoutCleared } from '../src/crm.ts'
import { connect, ensureCloudSchema, type Sql } from '../src/db.ts'

const base: CrmUser = {
  id: 'u1',
  email: 'someone@example.com',
  name: 'Someone',
  created: '2026-10-01T12:00:00.000Z',
  role: 'admin',
  org_id: 'o1',
  org_name: 'Org',
  plan_label: 'Free',
  pro_ever_paid: false,
}

describe('attributesOf: subscription history', () => {
  test('never subscribed: date cleared on update, left out on create; never paid', () => {
    const attributes = attributesOf(base)
    assert.equal(attributes.PRO_ENDED_ON, '')
    assert.equal(attributes.PRO_EVER_PAID, false)
    const created = withoutCleared(attributes)
    assert.equal('PRO_ENDED_ON' in created, false)
    assert.equal(created.PRO_EVER_PAID, false, 'false is a value, not a clear')
  })

  test('canceled after paying: date sent, paid', () => {
    const attributes = attributesOf({ ...base, pro_ended_on: '2026-12-01', pro_ever_paid: true })
    assert.equal(attributes.PRO_ENDED_ON, '2026-12-01')
    assert.equal(attributes.PRO_EVER_PAID, true)
    assert.equal(withoutCleared(attributes).PRO_ENDED_ON, '2026-12-01')
  })

  test('canceled in trial: date sent, never paid', () => {
    const attributes = attributesOf({ ...base, pro_ended_on: '2026-12-01' })
    assert.equal(attributes.PRO_ENDED_ON, '2026-12-01')
    assert.equal(attributes.PRO_EVER_PAID, false)
  })

  test('resubscribed: date cleared, paid', () => {
    const attributes = attributesOf({ ...base, plan_label: 'Pro', pro_ever_paid: true })
    assert.equal(attributes.PRO_ENDED_ON, '')
    assert.equal(attributes.PRO_EVER_PAID, true)
  })

  test('sent with or without signup facts', () => {
    const attributes = attributesOf({ ...base, pro_ended_on: '2026-12-01' }, { plan: 'pro', invited: false })
    assert.equal(attributes.PRO_ENDED_ON, '2026-12-01')
    assert.equal(attributes.SIGNUP_PLAN, 'pro')
  })
})

const databaseUrl = process.env.TEST_DATABASE_URL

describe('loadUsers: subscription history from cloud.stripe_subscriptions', { skip: databaseUrl ? false : 'set TEST_DATABASE_URL' }, () => {
  const name = `crm_test_${randomBytes(6).toString('hex')}`
  let admin: postgres.Sql
  let sql: Sql
  let crm: Crm

  before(async () => {
    admin = postgres(databaseUrl!, { max: 1, onnotice: () => {} })
    await admin.unsafe(`CREATE DATABASE ${name}`)
    const url = new URL(databaseUrl!)
    url.pathname = `/${name}`
    sql = connect(url.toString())
    await ensureCloudSchema(sql)
    // Only the app columns loadUsers() reads, named as the web app's migrations name them.
    await sql.unsafe(`
      CREATE SCHEMA app;
      CREATE TABLE app.users (id text PRIMARY KEY, email text NOT NULL, name text NOT NULL,
        created timestamptz NOT NULL DEFAULT now(), marketing_consent_at timestamptz);
      CREATE TABLE app.organizations (id text PRIMARY KEY, name text NOT NULL, plan_label text,
        subscription_status text, stripe_customer_id text,
        tool_calls_required boolean NOT NULL DEFAULT true, record_tool_calls boolean NOT NULL DEFAULT false);
      CREATE TABLE app.memberships (user_id text PRIMARY KEY, org text NOT NULL, role text NOT NULL);
      CREATE TABLE app.instances (id text PRIMARY KEY, org text NOT NULL);
      CREATE TABLE app.mcp_tokens (id text PRIMARY KEY, instance text NOT NULL, assigned_to text, last_used_at timestamptz);
    `)
    crm = new Crm(sql)
  })

  after(async () => {
    await sql?.end({ timeout: 5 })
    await admin?.unsafe(`DROP DATABASE IF EXISTS ${name}`)
    await admin?.end({ timeout: 5 })
  })

  /** One user, alone in one organization. */
  async function member(id: string, status: string | null, customer: string | null): Promise<void> {
    const label = status === 'trialing' ? 'Pro (trial)' : status && ['active', 'past_due'].includes(status) ? 'Pro' : 'Free'
    await sql`INSERT INTO app.organizations (id, name, plan_label, subscription_status, stripe_customer_id)
              VALUES (${`org_${id}`}, ${`Org ${id}`}, ${label}, ${status}, ${customer})`
    await sql`INSERT INTO app.users (id, email, name) VALUES (${id}, ${`${id}@example.com`}, ${id})`
    await sql`INSERT INTO app.memberships (user_id, org, role) VALUES (${id}, ${`org_${id}`}, 'admin')`
  }

  async function subscription(row: {
    id: string
    customer: string
    org: string | null
    status: string
    ended?: string
    firstPaid?: string
  }): Promise<void> {
    await sql`
      INSERT INTO cloud.stripe_subscriptions (
        id, customer_id, organization_id, status, created, start_date, ended_at, first_paid_at,
        currency, "interval", interval_count, period_amount, items)
      VALUES (
        ${row.id}, ${row.customer}, ${row.org}, ${row.status}, '2026-09-01T00:00:00Z', '2026-09-01T00:00:00Z',
        ${row.ended ?? null}, ${row.firstPaid ?? null}, 'usd', 'month', 1, 2900, '[]'::jsonb)
    `
  }

  async function load(id: string): Promise<CrmUser> {
    const user = (await crm.loadUsers([id])).get(id)
    assert.ok(user, `user ${id} loaded`)
    return user
  }

  test('never subscribed: no date, never paid', async () => {
    await member('never', null, null)
    const user = await load('never')
    assert.equal(user.pro_ended_on, undefined)
    assert.equal(user.pro_ever_paid, false)
    assert.equal(attributesOf(user).PRO_ENDED_ON, '')
  })

  test('canceled after paying: the UTC day it ended, paid', async () => {
    await member('paid', 'canceled', 'cus_paid')
    // 23:30 in New York on Nov 30 is Dec 1 in UTC.
    await subscription({ id: 'sub_paid', customer: 'cus_paid', org: 'org_paid', status: 'canceled', ended: '2026-11-30T23:30:00-05:00', firstPaid: '2026-10-08T10:00:00Z' })
    const user = await load('paid')
    assert.equal(user.pro_ended_on, '2026-12-01')
    assert.equal(user.pro_ever_paid, true)
  })

  test('canceled in trial: date set, never paid', async () => {
    await member('trial', 'canceled', 'cus_trial')
    await subscription({ id: 'sub_trial', customer: 'cus_trial', org: 'org_trial', status: 'canceled', ended: '2026-11-05T09:00:00Z' })
    const user = await load('trial')
    assert.equal(user.pro_ended_on, '2026-11-05')
    assert.equal(user.pro_ever_paid, false)
  })

  test('resubscribed: date cleared, paid', async () => {
    await member('back', 'active', 'cus_back')
    await subscription({ id: 'sub_back_old', customer: 'cus_back', org: 'org_back', status: 'canceled', ended: '2026-10-20T09:00:00Z', firstPaid: '2026-09-08T09:00:00Z' })
    await subscription({ id: 'sub_back_new', customer: 'cus_back', org: 'org_back', status: 'active' })
    const user = await load('back')
    assert.equal(user.pro_ended_on, undefined)
    assert.equal(user.pro_ever_paid, true)
    assert.equal(attributesOf(user).PRO_ENDED_ON, '')
  })

  test('past_due counts as Pro: no date', async () => {
    await member('dunning', 'past_due', 'cus_dunning')
    await subscription({ id: 'sub_dunning_old', customer: 'cus_dunning', org: 'org_dunning', status: 'canceled', ended: '2026-09-20T09:00:00Z' })
    await subscription({ id: 'sub_dunning', customer: 'cus_dunning', org: 'org_dunning', status: 'past_due', firstPaid: '2026-10-01T09:00:00Z' })
    const user = await load('dunning')
    assert.equal(user.pro_ended_on, undefined)
    assert.equal(user.pro_ever_paid, true)
  })

  test('two subscriptions: the latest end wins, including one matched by customer only', async () => {
    await member('two', 'canceled', 'cus_two')
    await subscription({ id: 'sub_two_a', customer: 'cus_two', org: 'org_two', status: 'canceled', ended: '2026-12-10T09:00:00Z' })
    // Written without an organization id: belongs by the Stripe customer.
    await subscription({ id: 'sub_two_b', customer: 'cus_two', org: null, status: 'canceled', ended: '2026-12-15T09:00:00Z', firstPaid: '2026-11-01T09:00:00Z' })
    const user = await load('two')
    assert.equal(user.pro_ended_on, '2026-12-15')
    assert.equal(user.pro_ever_paid, true)
  })

  test("another organization's subscription on the same customer does not count", async () => {
    await member('mine', 'canceled', 'cus_shared')
    await subscription({ id: 'sub_mine', customer: 'cus_shared', org: 'org_mine', status: 'canceled', ended: '2026-11-01T09:00:00Z' })
    await subscription({ id: 'sub_theirs', customer: 'cus_shared', org: 'org_elsewhere', status: 'canceled', ended: '2026-12-20T09:00:00Z', firstPaid: '2026-11-02T09:00:00Z' })
    const user = await load('mine')
    assert.equal(user.pro_ended_on, '2026-11-01')
    assert.equal(user.pro_ever_paid, false)
  })

  test('a checkout whose first payment never went through is not a Pro that ended', async () => {
    await member('abandoned', 'incomplete_expired', 'cus_abandoned')
    await subscription({ id: 'sub_abandoned', customer: 'cus_abandoned', org: 'org_abandoned', status: 'incomplete_expired', ended: '2026-12-02T09:00:00Z' })
    const user = await load('abandoned')
    assert.equal(user.pro_ended_on, undefined)
    assert.equal(user.pro_ever_paid, false)
  })

  test('a user with no organization: no date, never paid', async () => {
    await sql`INSERT INTO app.users (id, email, name) VALUES ('alone', 'alone@example.com', 'alone')`
    const user = await load('alone')
    assert.equal(user.pro_ended_on, undefined)
    assert.equal(user.pro_ever_paid, false)
  })
})
