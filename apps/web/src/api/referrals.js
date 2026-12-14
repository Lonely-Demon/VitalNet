/**
 * referrals.js — Stateless API wrappers for the inter-facility referral
 * workflow (FEATURES_ROADMAP §2.3).
 */
import { authHeaders } from '@/api/auth'
import { getWithRetry } from '@/api/retry'
import { apiBase } from '@/api/base'

export async function listActiveFacilities() {
  const headers = await authHeaders()
  const res = await getWithRetry(`${apiBase('referrals.listFacilities')}/api/facilities`, headers)
  if (!res.ok) throw new Error(await res.text())
  return res.json()
}

export async function createReferral(caseId, { receiving_facility_id, reason, urgency, capacity_status_seen, confirm_full_capacity = false }) {
  const headers = await authHeaders()
  const res = await fetch(`${apiBase('referrals.create')}/api/cases/${caseId}/refer`, {
    method: 'POST', headers,
    body: JSON.stringify({ receiving_facility_id, reason, urgency, capacity_status_seen, confirm_full_capacity }),
  })
  if (!res.ok) {
    const error = new Error(await res.text())
    error.status = res.status
    throw error
  }
  return res.json()
}

export async function listReferrals({ direction = 'all', limit = 50, cursor } = {}) {
  const headers = await authHeaders()
  const url = new URL(`${apiBase('referrals.list')}/api/referrals`)
  url.searchParams.set('direction', direction)
  url.searchParams.set('limit', String(limit))
  if (cursor?.before_created_at && cursor?.before_id) {
    url.searchParams.set('before_created_at', cursor.before_created_at)
    url.searchParams.set('before_id', cursor.before_id)
  }
  const res = await getWithRetry(url.toString(), headers)
  if (!res.ok) throw new Error(await res.text())
  return res.json()   // Returns { referrals }
}

export async function updateReferralStatus(referralId, status) {
  const headers = await authHeaders()
  const res = await fetch(`${apiBase('referrals.updateStatus')}/api/referrals/${referralId}/status`, {
    method: 'PATCH', headers,
    body: JSON.stringify({ status }),
  })
  if (!res.ok) throw new Error(await res.text())
  return res.json()
}

export async function updateFacilityCapacity(facilityId, capacityStatus) {
  const headers = await authHeaders()
  const res = await fetch(`${apiBase('referrals.updateCapacity')}/api/facilities/${facilityId}/capacity`, {
    method: 'PATCH', headers,
    body: JSON.stringify({ capacity_status: capacityStatus }),
  })
  if (!res.ok) throw new Error(await res.text())
  return res.json()
}
