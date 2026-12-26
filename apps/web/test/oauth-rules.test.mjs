import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  cleanClientName,
  clientHost,
  redirectHost,
  clientKeyFor,
  hostOfClientKey,
  isTokenShaped,
  issuerFrom,
  looksLikeConnectionId,
  parseResource,
  protectedResourceMetadataUrl,
  redirectLeavesClientHost,
  redirectMatches,
  redirectTarget,
  validateClientMetadata,
  validCimdUrl,
  validRedirectUri,
  validRegistrationRedirects,
  verifyPkceS256,
} from '../server/utils/oauth-rules.ts'

const ISSUER = 'https://app.example.com'
const ID = '0d6c1c1e-8d2b-4b55-9a1f-2f0b7e3c9a10'

test('issuer: https origin, http only on loopback', () => {
  assert.equal(issuerFrom('https://App.Example.com/some/path'), 'https://app.example.com')
  assert.equal(issuerFrom('https://app.example.com:443'), 'https://app.example.com')
  assert.equal(issuerFrom('http://localhost:3000'), 'http://localhost:3000')
  assert.equal(issuerFrom('http://127.0.0.1:3000'), 'http://127.0.0.1:3000')
  assert.equal(issuerFrom('http://app.example.com'), undefined)
  assert.equal(issuerFrom('https://user:pw@app.example.com'), undefined)
  assert.equal(issuerFrom(''), undefined)
  assert.equal(issuerFrom(undefined), undefined)
  assert.equal(issuerFrom('not a url'), undefined)
})

test('connection id shape: uuid or 15-char legacy id, never a token', () => {
  assert.ok(looksLikeConnectionId(ID))
  assert.ok(looksLikeConnectionId('abc123def456ghi'))
  assert.ok(!looksLikeConnectionId(ID.toUpperCase()))
  assert.ok(!looksLikeConnectionId('wamcp_abcdef'))
  assert.ok(!looksLikeConnectionId('amcp_at_abcdef'))
  assert.ok(!looksLikeConnectionId('abc123def456gh'))
  assert.ok(!looksLikeConnectionId(undefined))
  assert.ok(isTokenShaped('wamcp_x'))
  assert.ok(isTokenShaped('amcp_at_x'))
  assert.ok(isTokenShaped('amcp_rt_x'))
  assert.ok(!isTokenShaped(ID))
})

test('resource: bare /mcp and /mcp/<id>, normalised', () => {
  assert.deepEqual(parseResource(ISSUER, `${ISSUER}/mcp`), { resource: `${ISSUER}/mcp` })
  assert.deepEqual(parseResource(ISSUER, `${ISSUER}/mcp/`), { resource: `${ISSUER}/mcp` })
  assert.deepEqual(parseResource(ISSUER, `${ISSUER}/mcp/${ID}`), { resource: `${ISSUER}/mcp/${ID}`, instance: ID })
  assert.deepEqual(parseResource(ISSUER, `https://APP.example.com:443/mcp/${ID}/`), { resource: `${ISSUER}/mcp/${ID}`, instance: ID })
})

test('resource: refused shapes', () => {
  for (const value of [
    `${ISSUER}/mcp/wamcp_secret`,
    `${ISSUER}/mcp/amcp_at_secret`,
    `${ISSUER}/mcp/${ID}/extra`,
    `${ISSUER}/mcp/${ID}?x=1`,
    `${ISSUER}/mcp/${ID}#frag`,
    `${ISSUER}/other`,
    `https://evil.example.com/mcp/${ID}`,
    `http://app.example.com/mcp/${ID}`,
    `https://u:p@app.example.com/mcp/${ID}`,
    '',
    42,
    undefined,
    `${ISSUER}/mcp/${'a'.repeat(3000)}`,
  ]) {
    assert.equal(parseResource(ISSUER, value), undefined, String(value))
  }
})

test('protected resource metadata URL', () => {
  assert.equal(protectedResourceMetadataUrl(ISSUER, ID), `${ISSUER}/.well-known/oauth-protected-resource/mcp/${ID}`)
  assert.equal(protectedResourceMetadataUrl(ISSUER, undefined), `${ISSUER}/.well-known/oauth-protected-resource/mcp`)
})

test('redirect URIs seen in the spike are valid', () => {
  for (const uri of [
    'https://chatgpt.com/connector_platform_oauth_redirect',
    'https://claude.ai/api/mcp/auth_callback',
    'http://localhost:53172/callback',
    'http://localhost/callback',
    'http://127.0.0.1/callback',
    'https://www.cursor.com/agents/mcp/oauth/callback',
    'http://localhost:8787/callback',
    'cursor://anysphere.cursor-mcp/oauth/callback',
    'http://[::1]:4000/cb',
  ]) {
    assert.ok(validRedirectUri(uri), uri)
  }
})

test('redirect URIs refused', () => {
  for (const uri of [
    'http://example.com/callback',
    'https://example.com/cb#frag',
    'https://user:pw@example.com/cb',
    'javascript:alert(1)',
    'data:text/html,hi',
    'file:///etc/passwd',
    'vbscript:x',
    'blob:https://x/y',
    'not a url',
    '',
    42,
    `https://example.com/${'a'.repeat(3000)}`,
  ]) {
    assert.ok(!validRedirectUri(uri), String(uri))
  }
})

test('redirect matching: exact, loopback port ignored, path/host/query still exact', () => {
  const claudeCode = ['http://localhost/callback', 'http://127.0.0.1/callback']
  assert.ok(redirectMatches(claudeCode, 'http://localhost:53172/callback'))
  assert.ok(redirectMatches(claudeCode, 'http://127.0.0.1:9/callback'))
  assert.ok(!redirectMatches(claudeCode, 'http://localhost:53172/other'))
  assert.ok(!redirectMatches(claudeCode, 'http://localhost:53172/callback?x=1'))
  assert.ok(!redirectMatches(claudeCode, 'http://[::1]:53172/callback'))

  const web = ['https://claude.ai/api/mcp/auth_callback']
  assert.ok(redirectMatches(web, 'https://claude.ai/api/mcp/auth_callback'))
  assert.ok(!redirectMatches(web, 'https://claude.ai:8443/api/mcp/auth_callback'))
  assert.ok(!redirectMatches(web, 'https://claude.ai/api/mcp/auth_callback/'))
  assert.ok(!redirectMatches(web, 'https://evil.example/api/mcp/auth_callback'))
  assert.ok(!redirectMatches(web, 'javascript:alert(1)'))
  // An https registration never matches http on loopback, port aside.
  assert.ok(!redirectMatches(['https://localhost/cb'], 'http://localhost:1/cb'))
})

test('PKCE S256: RFC 7636 Appendix B vector', () => {
  const verifier = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk'
  const challenge = 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM'
  assert.ok(verifyPkceS256(verifier, challenge))
  assert.ok(!verifyPkceS256(`${verifier.slice(0, -1)}Y`, challenge))
  assert.ok(!verifyPkceS256('short', challenge))
  assert.ok(!verifyPkceS256(`${verifier}!`, challenge))
  assert.ok(!verifyPkceS256(undefined, challenge))
  assert.ok(!verifyPkceS256(verifier, 'not-a-challenge'))
})

const CLAUDE = 'https://claude.ai/oauth/mcp-oauth-client-metadata'
const CLAUDE_CODE = 'https://claude.ai/oauth/claude-code-client-metadata'

test('CIMD URL: https with a path, nothing else', () => {
  assert.ok(validCimdUrl(CLAUDE))
  assert.ok(validCimdUrl('https://chatgpt.com/oauth/client.json'))
  assert.ok(!validCimdUrl('http://claude.ai/oauth/x'))
  assert.ok(!validCimdUrl('https://claude.ai/'))
  assert.ok(!validCimdUrl('https://claude.ai'))
  assert.ok(!validCimdUrl('https://claude.ai/x?y=1'))
  assert.ok(!validCimdUrl('https://claude.ai/x#y'))
  assert.ok(!validCimdUrl('https://u:p@claude.ai/x'))
  assert.ok(!validCimdUrl('https://127.0.0.1/x'))
  assert.ok(!validCimdUrl('https://[::1]/x'))
  // Not in canonical form: two spellings would be two clients.
  assert.ok(!validCimdUrl('https://Claude.ai/x'))
  assert.ok(!validCimdUrl('https://claude.ai:443/x'))
  assert.ok(!validCimdUrl('oac_abc'))
  assert.ok(!validCimdUrl(`https://claude.ai/${'a'.repeat(520)}`))
})

test('CIMD document: client_id must be the URL, redirects checked', () => {
  const ok = validateClientMetadata({
    client_id: CLAUDE_CODE,
    client_name: '  Claude\u0000 Code  ',
    redirect_uris: ['http://localhost/callback', 'http://127.0.0.1/callback', 'http://localhost/callback'],
    token_endpoint_auth_method: 'none',
    grant_types: ['authorization_code', 'refresh_token', 'urn:ietf:params:oauth:grant-type:jwt-bearer'],
  }, CLAUDE_CODE)
  assert.deepEqual(ok, { ok: true, clientName: 'Claude Code', redirectUris: ['http://localhost/callback', 'http://127.0.0.1/callback'] })
  // Unused auth methods are ignored, not refused (ChatGPT prefers private_key_jwt).
  assert.equal(validateClientMetadata({ client_id: CLAUDE, redirect_uris: ['https://claude.ai/cb'], token_endpoint_auth_method: 'private_key_jwt' }, CLAUDE).ok, true)
  assert.equal(validateClientMetadata({ client_id: 'https://evil.example/x', redirect_uris: ['https://claude.ai/cb'] }, CLAUDE).ok, false)
  assert.equal(validateClientMetadata({ client_id: CLAUDE, redirect_uris: [] }, CLAUDE).ok, false)
  assert.equal(validateClientMetadata({ client_id: CLAUDE, redirect_uris: ['javascript:alert(1)'] }, CLAUDE).ok, false)
  assert.equal(validateClientMetadata({ client_id: CLAUDE, redirect_uris: ['http://evil.example/cb'] }, CLAUDE).ok, false)
  assert.equal(validateClientMetadata({ client_id: CLAUDE, redirect_uris: Array.from({ length: 11 }, (_, i) => `https://claude.ai/${i}`) }, CLAUDE).ok, false)
  assert.equal(validateClientMetadata([], CLAUDE).ok, false)
  assert.equal(validateClientMetadata('x', CLAUDE).ok, false)
})

test('client names: control and bidi characters out, clipped', () => {
  assert.equal(cleanClientName('Cursor'), 'Cursor')
  assert.equal(cleanClientName('a\u202Eb'), 'a b')
  assert.equal(cleanClientName('   '), undefined)
  assert.equal(cleanClientName(42), undefined)
  assert.equal(Array.from(cleanClientName('😀'.repeat(150))).length, 100)
})

test('dynamic registration redirects', () => {
  assert.deepEqual(validRegistrationRedirects(['https://www.cursor.com/agents/mcp/oauth/callback']), ['https://www.cursor.com/agents/mcp/oauth/callback'])
  assert.deepEqual(validRegistrationRedirects(['cursor://anysphere.cursor-mcp/oauth/callback']), ['cursor://anysphere.cursor-mcp/oauth/callback'])
  assert.equal(validRegistrationRedirects([]), undefined)
  assert.equal(validRegistrationRedirects('https://a.example/cb'), undefined)
  assert.equal(validRegistrationRedirects(['https://a.example/cb', 'data:text/html,x']), undefined)
})

test('client key and display host', () => {
  assert.equal(redirectTarget('http://localhost:8787/callback'), 'http://localhost')
  assert.equal(redirectTarget('https://www.cursor.com/agents/mcp/oauth/callback'), 'https://www.cursor.com')
  assert.equal(redirectTarget('cursor://anysphere.cursor-mcp/oauth/callback'), 'cursor:')
  assert.equal(redirectTarget('javascript:alert(1)'), undefined)

  const cimd = { id: CLAUDE_CODE, kind: 'cimd' }
  const dcr = { id: 'oac_x', kind: 'dcr' }
  assert.equal(clientKeyFor(cimd, 'http://localhost:51234/callback'), CLAUDE_CODE)
  // A dynamic client's key survives re-registration and a new loopback port.
  assert.equal(clientKeyFor(dcr, 'http://localhost:8787/callback'), clientKeyFor({ id: 'oac_y', kind: 'dcr' }, 'http://localhost:9999/callback'))
  assert.equal(clientKeyFor(dcr, 'https://www.cursor.com/agents/mcp/oauth/callback'), 'https://www.cursor.com')

  assert.deepEqual(clientHost(cimd, 'http://localhost:1/callback'), { host: 'claude.ai', verified: true })
  assert.deepEqual(clientHost(dcr, 'https://www.cursor.com/cb'), { host: 'www.cursor.com', verified: false })
  assert.deepEqual(clientHost(dcr, 'http://127.0.0.1:8787/cb'), { host: '127.0.0.1', verified: false })
  assert.deepEqual(clientHost(dcr, 'cursor://x/cb'), { host: 'cursor:', verified: false })
  assert.equal(redirectHost('https://chatgpt.com/connector/oauth/cb'), 'chatgpt.com')
  assert.equal(redirectHost('http://localhost:5555/callback'), 'localhost')
  assert.equal(redirectHost('not a uri'), '')

  assert.equal(hostOfClientKey(CLAUDE), 'claude.ai')
  assert.equal(hostOfClientKey('https://www.cursor.com'), 'www.cursor.com')
  assert.equal(hostOfClientKey('http://localhost'), 'localhost')
  assert.equal(hostOfClientKey('cursor:'), 'cursor:')
})

test('redirect leaving the metadata document host is flagged, loopback is not', () => {
  assert.equal(redirectLeavesClientHost(CLAUDE, 'https://claude.ai/api/mcp/auth_callback'), false)
  assert.equal(redirectLeavesClientHost('https://chatgpt.com/oauth/client.json', 'https://chatgpt.com/connector_platform_oauth_redirect'), false)
  assert.equal(redirectLeavesClientHost(CLAUDE_CODE, 'http://localhost:4000/callback'), false)
  assert.equal(redirectLeavesClientHost('https://www.example.com/client.json', 'https://example.com/cb'), false)
  assert.equal(redirectLeavesClientHost(CLAUDE, 'https://evil.example/cb'), true)
  assert.equal(redirectLeavesClientHost(CLAUDE, 'https://claude.ai.evil.example/cb'), true)
})
