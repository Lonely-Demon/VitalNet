import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

import { validateApiRouting } from '../src/api/base.js'
import { fetchWithRetry, parseRetryAfterMs } from '../src/api/retry.js'

test('P192-C6 / P194-H2 / P194-L1: validateApiRouting checks Edge URL in partial mode and preserves cause', () => {
  // Partial routing (VITE_API_BACKEND unset) still rejects mismatched Edge URL
  assert.throws(
    () =>
      validateApiRouting({
        VITE_API_BASE_URL: 'https://legacy.example.org',
        VITE_SUPABASE_URL: 'https://project.supabase.co',
        VITE_EDGE_API_BASE_URL: 'https://other.supabase.co/functions/v1/api',
      }),
    /configured Supabase project/,
  )

  // Preserves cause when VITE_SUPABASE_URL cannot be parsed
  let caught
  try {
    validateApiRouting({
      VITE_API_BACKEND: 'edge',
      VITE_SUPABASE_URL: 'not-a-valid-url',
      VITE_EDGE_API_BASE_URL: 'https://project.supabase.co/functions/v1/api',
    })
  } catch (err) {
    caught = err
  }
  assert.ok(caught instanceof Error)
  assert.ok(caught.cause instanceof Error)
})

test('P192-H9: retry.js parses numeric Retry-After headers clamped to 1s..10s and honors them on 503', async () => {
  assert.equal(parseRetryAfterMs({ headers: new Headers({ 'Retry-After': '5' }) }), 5000)
  assert.equal(parseRetryAfterMs({ headers: new Headers({ 'Retry-After': '0' }) }), 1000)
  assert.equal(parseRetryAfterMs({ headers: new Headers({ 'Retry-After': '120' }) }), 10000)
  assert.equal(parseRetryAfterMs({ headers: new Headers({ 'Retry-After': 'Wed, 21 Oct 2015 07:28:00 GMT' }) }), null)

  const originalFetch = globalThis.fetch
  const originalSetTimeout = globalThis.setTimeout
  const delays = []
  let calls = 0

  globalThis.fetch = async () => {
    calls++
    if (calls === 1) {
      return new Response('unavailable', { status: 503, headers: { 'Retry-After': '5' } })
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 })
  }
  globalThis.setTimeout = (fn, ms) => {
    delays.push(ms)
    fn()
    return 0
  }

  try {
    const res = await fetchWithRetry('https://example.invalid/api/health', { method: 'GET' }, { maxRetries: 1 })
    assert.equal(res.status, 200)
    assert.deepEqual(delays, [5000])
  } finally {
    globalThis.fetch = originalFetch
    globalThis.setTimeout = originalSetTimeout
  }
})

test('P192-H6: useDraftSave and IntakeForm distinguish storage unavailability from unreadable drafts', () => {
  const draftSaveSrc = fs.readFileSync(path.resolve('apps/web/src/hooks/useDraftSave.js'), 'utf8')
  const intakeSrc = fs.readFileSync(path.resolve('apps/web/src/pages/IntakeForm.jsx'), 'utf8')

  assert.ok(draftSaveSrc.includes("throw new Error('DRAFT_STORAGE_UNAVAILABLE')"))
  assert.ok(draftSaveSrc.includes("throw new Error('DRAFT_UNREADABLE')"))

  assert.ok(intakeSrc.includes("err?.message === 'DRAFT_STORAGE_UNAVAILABLE'"))
  assert.ok(intakeSrc.includes('setDraftStorageWarning(true)'))
  assert.ok(intakeSrc.includes('await clearDraft()') && intakeSrc.includes('setDraftClearError(true)'))
  assert.ok(intakeSrc.includes('continueFreshForm'))

  // Ensure all 3 locales carry the new keys
  for (const locale of ['en.json', 'hi.json', 'ta.json']) {
    const json = JSON.parse(fs.readFileSync(path.resolve('apps/web/src/locales', locale), 'utf8'))
    assert.ok(json.intakeForm.actions.continueFreshForm, `${locale} missing continueFreshForm`)
    assert.ok(json.intakeForm.errors.draftStorageUnavailable, `${locale} missing draftStorageUnavailable`)
    assert.ok(json.intakeForm.errors.draftClearFailed, `${locale} missing draftClearFailed`)
  }
})

test('P192-M12: ReferralsPanel separates pageError and useRealtimeReferrals uses callback refs', () => {
  const panelSrc = fs.readFileSync(path.resolve('apps/web/src/components/ReferralsPanel.jsx'), 'utf8')
  const rtSrc = fs.readFileSync(path.resolve('apps/web/src/hooks/useRealtimeReferrals.js'), 'utf8')

  assert.ok(panelSrc.includes('const [pageError, setPageError] = useState(null)'))
  assert.ok(panelSrc.includes('if (cursor) setPageError(e.message)'))
  assert.ok(panelSrc.includes('fetchReferrals(nextCursor)'))

  assert.ok(rtSrc.includes('const onInsertRef = useRef(onInsert)'))
  assert.ok(rtSrc.includes('const onUpdateRef = useRef(onUpdate)'))
  assert.ok(rtSrc.includes('onInsertRef.current?.(payload.new)'))
  assert.ok(rtSrc.includes('onUpdateRef.current?.(payload.new)'))
})

test('P192-M11: dead adminGetStats and adminGetAuditLog wrappers removed', () => {
  const adminSrc = fs.readFileSync(path.resolve('apps/web/src/api/admin.js'), 'utf8')
  const apiBarrelSrc = fs.readFileSync(path.resolve('apps/web/src/lib/api.js'), 'utf8')

  assert.equal(adminSrc.includes('adminGetStats'), false)
  assert.equal(adminSrc.includes('adminGetAuditLog'), false)
  assert.equal(apiBarrelSrc.includes('adminGetStats'), false)
  assert.equal(apiBarrelSrc.includes('adminGetAuditLog'), false)
})
