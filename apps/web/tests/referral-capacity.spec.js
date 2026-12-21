import { test, expect } from '@playwright/test'
import { loginAs } from './helpers/mockBackend.js'

test('a stale destination requires a fresh full-capacity confirmation', async ({ page }) => {
  await page.goto('/')
  await loginAs(page, 'doctor')
  const sends = []
  await page.route('**/api/facilities', route => route.fulfill({ json: [
    { id: 'fac-2', name: 'Synthetic PHC', capacity_status: sends.length ? 'full' : 'available' },
  ] }))
  await page.route('**/api/cases/*/refer', route => {
    if (process.env.VITE_API_BACKEND === 'edge') {
      expect(route.request().url()).toMatch(/\/functions\/v1\/api\/api\/cases\/[^/]+\/refer$/)
    }
    sends.push(route.request().postDataJSON())
    return sends.length === 1
      ? route.fulfill({ status: 409, json: { detail: 'Receiving facility capacity changed' } })
      : route.fulfill({ json: { status: 'pending' } })
  })
  await page.getByRole('button', { name: 'Refer to another facility' }).first().click()
  await page.getByLabel('Reason for referral').fill('Synthetic referral')
  const submit = page.getByRole('button', { name: 'Confirm referral' })
  await submit.click()
  const confirmation = page.getByRole('checkbox', { name: /reports full capacity/ })
  await expect(confirmation).toBeVisible()
  await expect(submit).toBeDisabled()
  await confirmation.check()
  await submit.click()
  await expect(page.getByText('Referred to Synthetic PHC')).toBeVisible()
  expect(sends.map(s => [s.capacity_status_seen, s.confirm_full_capacity])).toEqual([
    ['available', false], ['full', true],
  ])
})
