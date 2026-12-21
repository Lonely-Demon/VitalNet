// frontend/src/components/ReferralsPanel.jsx
// Inter-facility referral workflow (FEATURES_ROADMAP §2.3) — outgoing and
// incoming referrals for the calling doctor's facility (or all, for admin).
import { useState, useEffect, useCallback, useRef } from 'react'
import { useAuth } from '../store/authStore'
import { useRealtimeReferrals } from '../hooks/useRealtimeReferrals'
import { listReferrals, updateReferralStatus, updateFacilityCapacity } from '../lib/api'

const STATUS_COLORS = {
  pending: 'bg-urgent/10 text-urgent-ink',
  acknowledged: 'bg-sage/20 text-forest',
  patient_arrived: 'bg-sage/20 text-forest',
  completed: 'bg-routine/10 text-routine-ink',
  cancelled: 'bg-surface3 text-text3',
}

const CAPACITY_OPTIONS = [
  { value: 'available', label: 'Available' },
  { value: 'limited', label: 'Limited' },
  { value: 'full', label: 'Full' },
]

const NEXT_ACTIONS = {
  pending: [{ status: 'acknowledged', label: 'Acknowledge' }],
  acknowledged: [{ status: 'patient_arrived', label: 'Patient Arrived' }],
  patient_arrived: [{ status: 'completed', label: 'Complete' }],
}

const URGENCY_TEXT_COLORS = {
  EMERGENCY: 'text-emergency',
  URGENT: 'text-urgent',
  ROUTINE: 'text-routine',
}

export default function ReferralsPanel() {
  const { profile } = useAuth()
  const facilityId = profile?.facility_id
  const [direction, setDirection] = useState('all')
  const [referrals, setReferrals] = useState([])
  const [nextCursor, setNextCursor] = useState(null)
  const [loadingMore, setLoadingMore] = useState(false)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState(null)
  const [pageError, setPageError] = useState(null)
  const [actioningId, setActioningId] = useState(null)
  const [copiedSbarId, setCopiedSbarId] = useState(null)
  const [editedSbar, setEditedSbar] = useState({})

  const [capacityStatus, setCapacityStatus] = useState(profile?.facilities?.capacity_status || 'available')
  const [savingCapacity, setSavingCapacity] = useState(false)

  async function handleCapacityChange(newStatus) {
    const previous = capacityStatus
    setCapacityStatus(newStatus)   // optimistic
    setSavingCapacity(true)
    try {
      await updateFacilityCapacity(facilityId, newStatus)
    } catch (e) {
      setCapacityStatus(previous)   // revert on failure
      alert(e.message)
    } finally {
      setSavingCapacity(false)
    }
  }

  // Ignore stale requests when a direction change or realtime refresh wins.
  const revision = useRef(0)
  const fetchReferrals = useCallback(async (cursor = null) => {
    const request = ++revision.current
    if (!cursor) setError(null)
    setPageError(null)
    setLoadingMore(Boolean(cursor))
    try {
      const data = await listReferrals({ direction, cursor })
      if (request !== revision.current) return
      const page = data.referrals || []
      setReferrals(current => cursor ? [...current, ...page] : page)
      setNextCursor(data.nextCursor || null)
    } catch (e) {
      if (request === revision.current) {
        if (cursor) setPageError(e.message)
        else setError(e.message)
      }
    } finally {
      if (request === revision.current) {
        setLoading(false)
        setLoadingMore(false)
      }
    }
  }, [direction])

  useEffect(() => {
    setLoading(true)
    setNextCursor(null)
    setReferrals([])
    fetchReferrals()
    return () => { revision.current++ }
  }, [fetchReferrals])

  useRealtimeReferrals({
    facilityId: profile?.role === 'admin' ? null : facilityId,
    onInsert: () => fetchReferrals(),
    onUpdate: () => fetchReferrals(),
  })

  async function handleAdvance(referralId, status) {
    setActioningId(referralId)
    try {
      await updateReferralStatus(referralId, status)
      await fetchReferrals()
    } catch (e) {
      alert(e.message)
    } finally {
      setActioningId(null)
    }
  }

  async function handleCancel(referralId) {
    if (!confirm('Cancel this referral?')) return
    handleAdvance(referralId, 'cancelled')
  }

  async function handleCopySbar(referralId, draft) {
    if (!draft || !navigator.clipboard) return
    try {
      await navigator.clipboard.writeText(draft)
      setCopiedSbarId(referralId)
      window.setTimeout(() => setCopiedSbarId((current) => current === referralId ? null : current), 1800)
    } catch (e) {
      console.error('Could not copy SBAR draft', e)
    }
  }

  if (loading) return <div className="text-center py-16 text-text3 text-sm">Loading referrals…</div>
  if (error) return <div className="bg-emergency/10 border border-emergency/30 rounded-lg px-4 py-3 text-emergency text-sm">{error}</div>

  return (
    <div>
      {profile?.role === 'doctor' && facilityId && (
        <div className="flex items-center gap-2 mb-4 p-3 rounded-lg border border-leaf/40 bg-surface2">
          <span className="text-xs font-mono text-text3 uppercase tracking-wide">Your facility's capacity</span>
          <select
            value={capacityStatus}
            onChange={(e) => handleCapacityChange(e.target.value)}
            disabled={savingCapacity}
            aria-label="Your facility's capacity"
            className="text-sm border border-surface3 rounded-md px-2 py-1 bg-surface disabled:opacity-50"
          >
            {CAPACITY_OPTIONS.map((c) => <option key={c.value} value={c.value}>{c.label}</option>)}
          </select>
          <span className="text-xs text-text3">Self-reported — shown to doctors referring a patient to you.</span>
        </div>
      )}
      <div className="flex items-center justify-between mb-4">
        <h2 className="text-base font-semibold text-text font-display font-bold">
          Referrals <span className="text-text3 font-normal font-body">({referrals.length})</span>
        </h2>
        <div className="flex gap-1">
          {['all', 'incoming', 'outgoing'].map((d) => (
            <button
              key={d}
              onClick={() => setDirection(d)}
              className={`text-xs px-3 py-1.5 rounded-pill font-medium capitalize transition-all ${
                direction === d ? 'bg-forest text-white' : 'bg-surface2 text-text2 hover:bg-surface3'
              }`}
            >
              {d}
            </button>
          ))}
        </div>
      </div>

      {referrals.length === 0 ? (
        <div className="text-center py-16 text-text3 text-sm">No referrals.</div>
      ) : (
        <div className="space-y-3">
          {referrals.map((r) => {
            const isReceivingFacility = profile?.role === 'admin' || r.receiving_facility_id === facilityId
            const nextActions = isReceivingFacility ? (NEXT_ACTIONS[r.status] || []) : []
            const canCancel = isReceivingFacility && ['pending', 'acknowledged', 'patient_arrived'].includes(r.status)
            const c = r.case_records || {}

            return (
              <div key={r.id} className="bg-surface border border-leaf/40 rounded-lg p-4 shadow-card">
                <div className="flex items-start justify-between gap-3">
                  <div>
                    <div className="flex items-center gap-2 mb-1">
                      <span className={`text-xs px-2 py-0.5 rounded-pill font-medium font-mono capitalize ${STATUS_COLORS[r.status]}`}>
                        {r.status.replace('_', ' ')}
                      </span>
                      <span className={`text-xs font-mono font-bold ${URGENCY_TEXT_COLORS[r.urgency]}`}>
                        {r.urgency}
                      </span>
                    </div>
                    <p className="text-sm font-medium text-text">
                      {c.patient_age}{c.patient_sex === 'male' ? 'M' : c.patient_sex === 'female' ? 'F' : ''}
                      {c.chief_complaint && <> · {c.chief_complaint}</>}
                    </p>
                    <p className="text-xs text-text2 mt-1">
                      {r.referring_facility?.name || 'Unknown facility'} → {r.receiving_facility?.name || 'Unknown facility'}
                    </p>
                    <p className="text-sm text-text2 mt-1">{r.reason}</p>
                    {r.sbar_draft && (
                      <details className="mt-3 rounded-lg border border-leaf/40 bg-surface2">
                        <summary className="cursor-pointer px-3 py-2 text-xs font-mono font-bold uppercase tracking-wide text-forest">
                          Structured SBAR handoff {r.sbar_version ? `(${r.sbar_version})` : ''}
                        </summary>
                        <div className="border-t border-leaf/30 p-3">
                          <textarea
                            value={editedSbar[r.id] ?? r.sbar_draft}
                            onChange={(e) => setEditedSbar((current) => ({ ...current, [r.id]: e.target.value }))}
                            aria-label={`SBAR handoff for referral ${r.id}`}
                            rows={12}
                            maxLength={5000}
                            className="w-full resize-y rounded-md border border-surface3 bg-surface px-3 py-2 text-xs leading-relaxed text-text2"
                          />
                          <button
                            type="button"
                            onClick={() => handleCopySbar(r.id, editedSbar[r.id] ?? r.sbar_draft)}
                            className="mt-3 rounded-pill bg-forest px-3 py-1.5 text-xs font-medium text-white"
                          >
                            {copiedSbarId === r.id ? 'Copied' : 'Copy handoff'}
                          </button>
                          <p className="mt-2 text-[11px] text-text3">
                            Deterministic draft from recorded case fields. Review and edit it before sending; edits stay local and do not replace clinical assessment.
                          </p>
                        </div>
                      </details>
                    )}
                    <p className="text-xs text-text3 mt-1 font-mono">
                      {new Date(r.created_at).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })}
                    </p>
                  </div>
                  {(nextActions.length > 0 || canCancel) && (
                    <div className="flex flex-col gap-1.5 shrink-0">
                      {nextActions.map((a) => (
                        <button
                          key={a.status}
                          onClick={() => handleAdvance(r.id, a.status)}
                          disabled={actioningId === r.id}
                          className="text-xs px-3 py-1.5 bg-forest text-white rounded-pill hover:shadow-btn disabled:opacity-50 transition-all whitespace-nowrap"
                        >
                          {actioningId === r.id ? '…' : a.label}
                        </button>
                      ))}
                      {canCancel && (
                        <button
                          onClick={() => handleCancel(r.id)}
                          disabled={actioningId === r.id}
                          className="text-xs px-3 py-1.5 text-emergency hover:text-emergency/80 font-medium disabled:opacity-50"
                        >
                          Cancel
                        </button>
                      )}
                    </div>
                  )}
                </div>
              </div>
            )
          })}
        </div>
      )}
      {pageError && (
        <div role="alert" className="mt-4 bg-emergency/10 border border-emergency/30 rounded-lg px-4 py-3 text-emergency text-sm flex items-center justify-between gap-3">
          <span>{pageError}</span>
          <button
            type="button"
            onClick={() => fetchReferrals(nextCursor)}
            className="underline font-semibold shrink-0"
          >
            Retry
          </button>
        </div>
      )}
      {nextCursor && (
        <div className="pt-4 text-center">
          <button type="button" onClick={() => fetchReferrals(nextCursor)} disabled={loadingMore}
            className="rounded-pill border border-leaf/40 bg-surface2 px-4 py-2 text-sm text-forest disabled:opacity-50">
            {loadingMore ? 'Loading…' : 'Load older referrals'}
          </button>
        </div>
      )}
    </div>
  )
}
