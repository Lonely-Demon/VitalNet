// Review regression test for PR192/PR194's API routing validation.
//
// Expected behaviour: whenever VITE_EDGE_API_BASE_URL is set, it must be
// validated against the configured Supabase project, even when
// VITE_API_BACKEND is unset. In that "partial" mode the app still sends
// Authorization headers to VITE_EDGE_API_BASE_URL for health, outbreak and
// facility reads, so a typo or foreign origin receives every user's token.

import test from 'node:test'
import assert from 'node:assert/strict'
import { validateApiRouting } from '../src/api/base.js'

const baseEnv = {
  VITE_SUPABASE_URL: 'https://example.supabase.co',
  VITE_API_BASE_URL: 'https://api.example.com',
}

test('partial routing must reject a foreign edge origin even without VITE_API_BACKEND', () => {
  assert.throws(
    () => validateApiRouting({
      ...baseEnv,
      VITE_EDGE_API_BASE_URL: 'https://attacker.example/functions/v1/api',
    }),
    /VITE_EDGE_API_BASE_URL/,
  )
})

test('partial routing accepts the matching Supabase project origin and path', () => {
  assert.doesNotThrow(() => validateApiRouting({
    ...baseEnv,
    VITE_EDGE_API_BASE_URL: 'https://example.supabase.co/functions/v1/api',
  }))
})

test('explicit edge mode also rejects a foreign origin (control)', () => {
  assert.throws(
    () => validateApiRouting({
      ...baseEnv,
      VITE_API_BACKEND: 'edge',
      VITE_EDGE_API_BASE_URL: 'https://attacker.example/functions/v1/api',
    }),
    /VITE_EDGE_API_BASE_URL/,
  )
})
