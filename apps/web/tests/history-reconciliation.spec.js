import { test, expect } from '@playwright/test'

test('encrypted offline history distinguishes pending from routine and reconciles by client ID', async ({page}) => {
  await page.goto('/')
  const result = await page.evaluate(async () => {
    const { cachePatientVisit, getOfflinePatientHistory } = await import('/src/lib/patientHistoryCache.js')
    const visit = { patient_key: 'ABCD-2345', client_id: crypto.randomUUID(), patient_age: 35 }
    const owner = crypto.randomUUID()
    const read = () => getOfflinePatientHistory(visit.patient_key, owner)
    await cachePatientVisit({ ...visit, triage_source: 'pending' }, owner)
    const pending = await read()
    await cachePatientVisit({ ...visit, triage_source: 'server', triage_level: 'URGENT' }, owner)
    const confirmed = await read()
    return { pending, confirmed }
  })
  expect(result.pending.cases[0].triage_level).toBeNull()
  expect(result.confirmed.cases).toHaveLength(1)
  expect(result.confirmed.cases[0]).toMatchObject({ triage_source: 'server', triage_level: 'URGENT' })
  expect(result.confirmed.offlineDeteriorationAlert).toBe(true)
})
