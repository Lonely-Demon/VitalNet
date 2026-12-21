import { test, expect } from '@playwright/test'
import { execFileSync } from 'node:child_process'
import { loginAs, UUIDS } from './helpers/mockBackend.js'

// Local-only synthetic exercise. It uses the browser's real IndexedDB,
// WebCrypto, outbox, and processQueue modules; only the HTTP receiver is mocked.
test('synthetic offline outbox delivery and recovery measurement', async ({ page }) => {
  await page.goto('/')
  await loginAs(page, 'asha_worker')

  let accepted = 0
  let injectedFailures = 0
  const destinations = new Set()
  await page.route('**/api/submit', async (route) => {
    destinations.add(route.request().url())
    if (injectedFailures === 0) {
      injectedFailures += 1
      await route.fulfill({ status: 503, contentType: 'application/json', body: '{}' })
      return
    }
    accepted += 1
    await route.fulfill({ status: 200, contentType: 'application/json', body: '{}' })
  })

  const result = await page.evaluate(async (ownerId) => {
    const { enqueue, getPendingEventMetas } = await import('/src/lib/outbox.js')
    const { processQueue } = await import('/src/stores/syncStore.js')
    const ids = Array.from({ length: 3 }, (_, index) =>
      `00000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`
    )
    const startedAt = performance.now()

    for (const id of ids) {
      await enqueue(id, 'case.submit', {
        client_id: id,
        created_offline: true,
        patient_name: 'Synthetic queue measurement',
        patient_age: 42,
        chief_complaint: 'synthetic test input',
      }, ownerId)
    }
    const queuedAt = performance.now()
    const initialPending = (await getPendingEventMetas(ownerId)).length

    const firstPass = await processQueue()
    const remainingAfterFirstPass = (await getPendingEventMetas(ownerId)).length
    const recoveryStartedAt = performance.now()
    const recovery = await processQueue()
    const completedAt = performance.now()
    const finalPending = (await getPendingEventMetas(ownerId)).length

    return {
      queued: initialPending,
      firstPassSynced: firstPass.synced,
      firstPassFailed: firstPass.failed,
      remainingAfterFirstPass,
      recoveredSynced: recovery.synced,
      finalPending,
      enqueue_ms: queuedAt - startedAt,
      recovery_ms: completedAt - recoveryStartedAt,
      total_delivery_ms: completedAt - startedAt,
    }
  }, UUIDS.asha_worker)

  expect(result.queued).toBe(3)
  expect(result.firstPassSynced).toBe(2)
  expect(result.firstPassFailed).toBe(1)
  expect(result.remainingAfterFirstPass).toBe(1)
  expect(result.recoveredSynced).toBe(1)
  expect(result.finalPending).toBe(0)
  const expectedBase = process.env.VITE_API_BACKEND === 'edge'
    ? process.env.VITE_EDGE_API_BASE_URL
    : process.env.VITE_API_BASE_URL || 'http://localhost:8000'
  expect([...destinations]).toEqual([expectedBase.replace(/\/+$/, '') + '/api/submit'])
  expect(accepted).toBe(3)
  expect(injectedFailures).toBe(1)

  // Report only aggregate counts and timings. No event IDs or payload data.
  console.log(JSON.stringify({
    measurement: 'synthetic_local_offline_outbox_v1',
    study_provenance: {
      execution_mode: 'local_mocked_browser',
      evaluation_harness_version: '1.0.0',
      model_version: 'not_applicable',
      git_commit: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
      working_tree_dirty: execFileSync('git', ['status', '--porcelain'], { encoding: 'utf8' }).trim().length > 0,
      timestamp_utc: new Date().toISOString(),
      sample_size: result.queued,
      random_seed: null, // Fixed scenarios, with fresh UUIDs for outbox isolation.
    },
    sample_size: result.queued,
    first_pass_synced: result.firstPassSynced,
    transient_failures: result.firstPassFailed,
    recovered_on_retry: result.recoveredSynced,
    final_pending: result.finalPending,
    enqueue_ms: Math.round(result.enqueue_ms),
    retry_recovery_ms: Math.round(result.recovery_ms),
    total_delivery_ms: Math.round(result.total_delivery_ms),
  }))
})
