import { useState, useEffect } from 'react'
import { useTranslation } from 'react-i18next'
import { v4 as uuidv4 } from 'uuid'
import { TriangleAlert, QrCode } from 'lucide-react'
import { submitCase, processQueue } from '../lib/api'
import { useToast } from '../components/ToastProvider'
import { useAuth } from '../store/authStore'
import { useLocalTriage } from '../hooks/useLocalTriage'
import { useDraftSave } from '../hooks/useDraftSave'
import { validateIntakeForm, generatePatientKey, normalizePatientKey, encodeEmergencySmsFrame } from '@vitalnet/clinical-core'
import VoiceInputButton from '../components/VoiceInputButton'
import { EmergencySmsAlert } from '../components/EmergencySmsAlert'
import { AmbulanceCallButton } from '../components/AmbulanceCallButton'
import { PatientKeyCard } from '../components/PatientKeyCard'
import { getCaseHistoryByPatientKey } from '../api/cases'
import { serializeIntakePayload } from '../lib/intakePayload'
import QrScannerModal from '../components/QrScannerModal'
import VitalCaptureAssist from '../components/VitalCaptureAssist'
import { cachePatientVisit, cachePatientVisits, getOfflinePatientHistory } from '../lib/patientHistoryCache'

// Stable English identifiers — these are the actual values submitted to the
// API (chief_complaint is a free-text-ish field, not a coded enum server-
// side). Only the DISPLAYED label is translated (via the *_LABEL_KEYS maps
// below); selecting a different language never changes what gets submitted
// (FEATURES_ROADMAP §2.1 acceptance check).
const COMPLAINT_IDS = [
  "Chest pain / tightness",
  "Breathlessness / difficulty breathing",
  "Fever",
  "Abdominal pain",
  "Headache / dizziness",
  "Weakness / fatigue",
  "Altered consciousness / confusion",
  "Seizure",
  "Severe bleeding",
  "Nausea / vomiting",
  "Baby / child unwell",
  "Pregnancy complication",
  "Injury / trauma",
  "Other",
]

const COMPLAINT_LABEL_KEYS = {
  "Chest pain / tightness": "chestPain",
  "Breathlessness / difficulty breathing": "breathlessness",
  "Fever": "fever",
  "Abdominal pain": "abdominalPain",
  "Headache / dizziness": "headacheDizziness",
  "Weakness / fatigue": "weaknessFatigue",
  "Altered consciousness / confusion": "alteredConsciousness",
  "Seizure": "seizure",
  "Severe bleeding": "severeBleeding",
  "Nausea / vomiting": "nauseaVomiting",
  "Baby / child unwell": "babyChildUnwell",
  "Pregnancy complication": "pregnancyComplication",
  "Injury / trauma": "injuryTrauma",
  "Other": "other",
}

const DURATION_IDS = [
  "Less than 1 hour",
  "1–6 hours",
  "6–24 hours",
  "1–3 days",
  "More than 3 days",
]

const DURATION_LABEL_KEYS = {
  "Less than 1 hour": "lessThan1h",
  "1–6 hours": "oneToSixH",
  "6–24 hours": "sixToTwentyFourH",
  "1–3 days": "oneToThreeDays",
  "More than 3 days": "moreThanThreeDays",
}

// Symptom ids are both the stable wire value (sent as `symptoms: [ids...]`)
// AND the i18n key under intakeForm.symptoms.* — no separate label map needed.
const SYMPTOM_IDS = [
  "chest_pain",
  "breathlessness",
  "high_fever",
  "altered_consciousness",
  "seizure",
  "severe_bleeding",
  "severe_abdominal_pain",
  "persistent_vomiting",
  "severe_headache",
  "weakness_one_side",
  "difficulty_speaking",
  "swelling_face_throat",
]

const SEX_OPTIONS = ["male", "female", "other"]

const SPEECH_LANG_MAP = { en: "en-US", hi: "hi-IN", ta: "ta-IN" }
const PAEDIATRIC_CAPTURE_ENABLED = import.meta.env.VITE_ENABLE_PAEDIATRIC_CAPTURE === 'true'

const BADGE_COLORS = {
  EMERGENCY: "bg-emergency text-white",
  URGENT: "bg-urgent text-white",
  ROUTINE: "bg-routine text-white",
}

// Preliminary-result card styling — container (border + faint bg) and badge
// (bg + text, no border) classes per tier, keyed the same way as BADGE_COLORS
// but distinct shapes, so not reused from it. PENDING (no tree model
// available offline, and no safety-net override fired — see
// triageClassifier.js's runTriage()) is deliberately NEUTRAL, not ROUTINE —
// unlike a real ROUTINE result, this means "unknown," not "checked and
// low-risk," and must not visually imply the latter.
const PRELIM_RESULT_STYLES = {
  EMERGENCY: { stripe: "bg-emergency", badge: "bg-emergency text-white" },
  URGENT: { stripe: "bg-urgent", badge: "bg-urgent text-white" },
  ROUTINE: { stripe: "bg-routine", badge: "bg-routine text-white" },
  PENDING: { stripe: "bg-text3", badge: "bg-text3 text-white" },
}

const emptyForm = {
  patient_name: "",
  patient_age: "",
  age_months: "",
  muac_mm: "",
  patient_sex: "",
  chief_complaint: "",
  custom_complaint: "",
  complaint_duration: "",
  location: "",
  bp_systolic: "",
  bp_diastolic: "",
  spo2: "",
  heart_rate: "",
  temperature: "",
  symptoms: [],
  observations: "",
  known_conditions: "",
  current_medications: "",
  is_pregnant: false,
  human_review_requested: false,
  human_review_reason: "",
  consent_captured: false,
  patient_key: "",
}

export default function IntakeForm() {
  const { t, i18n } = useTranslation()
  const speechLang = SPEECH_LANG_MAP[i18n.language] || "en-US"

  const [clientId] = useState(() => uuidv4())
  const [form, setForm] = useState(emptyForm)
  const [loading, setLoading] = useState(false)
  const [result, setResult] = useState(null)
  const [error, setError] = useState(null)
  const [fieldErrors, setFieldErrors] = useState({})
  const [localResult, setLocalResult] = useState(null)
  const [newPatientKey, setNewPatientKey] = useState(null)
  const [historyLookup, setHistoryLookup] = useState(null)
  const [historyLoading, setHistoryLoading] = useState(false)
  const [qrModalOpen, setQrModalOpen] = useState(false)
  const [draftRecovery, setDraftRecovery] = useState(false)
  const [draftStorageWarning, setDraftStorageWarning] = useState(false)
  const [draftClearError, setDraftClearError] = useState(false)
  const [queueSyncing, setQueueSyncing] = useState(false)

  const { profile } = useAuth()
  const { showToast } = useToast()
  const { classify } = useLocalTriage()

  // Tie draft strictly to the authenticated worker so tab evictions safely
  // restore. Never fall back to a shared 'anonymous' key: on a shared PHC
  // tablet that would let one worker's in-progress patient data restore into
  // another worker's form before the profile resolves. Null ⇒ no draft
  // persistence until the profile is known (see useDraftSave).
  const { loadDraft, saveDraft, clearDraft } = useDraftSave(profile?.id ?? null)
  const profileId = profile?.id ?? null
  const [draftOwner, setDraftOwner] = useState(null)
  const draftReady = Boolean(profileId && draftOwner === profileId)
  useEffect(() => {
    let mounted = true
    setDraftOwner(null)
    setDraftRecovery(false)
    setDraftStorageWarning(false)
    setDraftClearError(false)
    setForm(emptyForm)
    if (!profileId) return
    loadDraft().then(draft => {
      if (!mounted || !draft) return
      setForm(draft)
      showToast('Restored unsaved draft', 'info')
    }).catch((err) => {
      if (!mounted) return
      if (err?.message === 'DRAFT_STORAGE_UNAVAILABLE') {
        setDraftStorageWarning(true)
      } else {
        setDraftRecovery(true)
      }
    }).finally(() => {
      if (mounted) setDraftOwner(profileId)
    })
    return () => { mounted = false }
  }, [profileId, loadDraft, showToast])

  // Auto-save draft on form change (debounced 1s)
  useEffect(() => {
    if (form === emptyForm || draftRecovery || !draftReady) return
    const timer = setTimeout(() => {
      saveDraft(form).catch(console.error)
    }, 1000)
    return () => clearTimeout(timer)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [form, draftRecovery, draftReady, saveDraft])

  const handleChange = (e) => {
    const { name, value } = e.target
    setForm(prev => {
      const updated = { ...prev, [name]: value }
      // Clear custom complaint when changing away from "Other"
      if (name === 'chief_complaint' && value !== 'Other') {
        updated.custom_complaint = ''
      }
      return updated
    })
  }

  const handleSymptom = (symptomId) => {
    setForm(prev => ({
      ...prev,
      symptoms: prev.symptoms.includes(symptomId)
        ? prev.symptoms.filter(s => s !== symptomId)
        : [...prev.symptoms, symptomId]
    }))
  }

  // Appends a voice transcript to the named field rather than overwriting it
  // — the transcribed text always stays visible in the field for the worker
  // to review/edit before submit (never auto-submitted).
  const appendVoiceTranscript = (field) => (transcript) => {
    setForm(prev => ({
      ...prev,
      [field]: prev[field] ? `${prev[field]} ${transcript}` : transcript,
    }))
  }

  const handleCheckPatientHistory = async (overrideKey = null) => {
    const key = normalizePatientKey(overrideKey || form.patient_key)
    if (!key) return
    setHistoryLoading(true)
    setHistoryLookup(null)
    try {
      const data = await getCaseHistoryByPatientKey(key)
      const cases = data.cases || []
      setHistoryLookup({ cases, source: 'network' })
      // Cache fetched visits in IndexedDB patient_history_cache in a batch (BUG-25)
      if (cases.length > 0) {
        await cachePatientVisits(cases.map((c) => ({ ...c, patient_key: key })), profile?.id).catch(() => {})
      }
    } catch {
      // Offline fallback: check 14-day local cache & 7-day longitudinal deterioration
      const offlineHistory = await getOfflinePatientHistory(key, profile?.id).catch(() => null)
      if (offlineHistory && offlineHistory.found && offlineHistory.cases.length > 0) {
        setHistoryLookup({
          cases: offlineHistory.cases,
          source: 'offline_cache',
          offlineDeteriorationAlert: offlineHistory.offlineDeteriorationAlert,
          deteriorationVisitCount: offlineHistory.deteriorationVisitCount,
        })
      } else {
        setHistoryLookup({ error: true })
      }
    } finally {
      setHistoryLoading(false)
    }
  }

  const handleSubmit = async (e) => {
    if (e?.preventDefault) e.preventDefault()
    if (draftRecovery || !draftReady) return
    setError(null)
    setFieldErrors({})
    setLocalResult(null)
    setNewPatientKey(null)
    setLoading(true)

    if (!form.consent_captured) {
      setError(t('intakeForm.errors.consentRequired'))
      setFieldErrors({ consent_captured: t('intakeForm.errors.consentRequiredShort') })
      setLoading(false)
      return
    }

    let patientKey = null
    let isNewPatientKey = false
    if (form.patient_key?.trim()) {
      patientKey = normalizePatientKey(form.patient_key)
      if (!patientKey) {
        setError(t('intakeForm.errors.validationFailed'))
        setFieldErrors({ patient_key: t('intakeForm.errors.patientKeyInvalid') })
        setLoading(false)
        return
      }
    } else {
      patientKey = generatePatientKey()
      isNewPatientKey = true
    }

    const payload = serializeIntakePayload(form, patientKey)

    // Zod clinical boundary validation — the same schema the server enforces
    const validation = validateIntakeForm(payload)
    if (!validation.success) {
      setError(t('intakeForm.errors.validationFailed'))
      setFieldErrors(validation.errors)
      setLoading(false)
      return
    }

    // Run local offline triage immediately — before any network call
    const local = await classify(payload)
    if (local) {
      setLocalResult(local)
    }

    try {
      const data = await submitCase(payload)

      // Clear draft since it is successfully saved or queued
      await clearDraft().catch(console.error)

      if (isNewPatientKey) setNewPatientKey(patientKey)
      setHistoryLookup(null)

      // Cache this visit into IndexedDB patient_history_cache (ADR §49)
      await cachePatientVisit({
        ...payload,
        patient_key: patientKey,
        triage_level: data.queued ? (local?.triageLevel || null) : (data.triage_level || data.triageLevel || null),
        triage_source: data.queued ? (local?.triageLevel ? 'provisional' : 'pending') : 'server',
        client_id: data.client_id,
      }, profile?.id).catch(() => {})

      if (data.queued) {
        // If offline emergency, encode compact authenticated VN1: SMS frame (ADR §51)
        let smsFrame = null
        if (local?.triageLevel === 'EMERGENCY' && typeof encodeEmergencySmsFrame === 'function') {
          try {
            smsFrame = encodeEmergencySmsFrame({
              clientId: data.client_id,
              client_id: data.client_id,
              patient_age: payload.patient_age != null ? Number(payload.patient_age) : 30,
              patientAge: payload.patient_age != null ? Number(payload.patient_age) : 30,
              age: payload.patient_age != null ? Number(payload.patient_age) : 30,
              age_months: payload.age_months != null ? Number(payload.age_months) : null,
              ageMonths: payload.age_months != null ? Number(payload.age_months) : null,
              patient_sex: payload.patient_sex || 'other',
              patientSex: payload.patient_sex || 'other',
              sex: payload.patient_sex || 'other',
              is_pregnant: !!payload.is_pregnant,
              isPregnant: !!payload.is_pregnant,
              triage_level: 'EMERGENCY',
              triageTier: 'EMERGENCY',
              tier: 'EMERGENCY',
              symptoms: payload.symptoms || [],
              bp_systolic: payload.bp_systolic != null ? Number(payload.bp_systolic) : null,
              bpSystolic: payload.bp_systolic != null ? Number(payload.bp_systolic) : null,
              bp_diastolic: payload.bp_diastolic != null ? Number(payload.bp_diastolic) : null,
              bpDiastolic: payload.bp_diastolic != null ? Number(payload.bp_diastolic) : null,
              spo2: payload.spo2 != null ? Number(payload.spo2) : null,
              heart_rate: payload.heart_rate != null ? Number(payload.heart_rate) : null,
              heartRate: payload.heart_rate != null ? Number(payload.heart_rate) : null,
              temperature: payload.temperature != null ? Number(payload.temperature) : null,
            })
          } catch (smsErr) {
            console.warn('[VitalNet] SMS frame encoding error', smsErr)
          }
        }

        setResult({ ...data, localTriage: local, smsFrame })
        showToast('Saved offline — will sync when connected', 'warning')
      } else {
        setResult(data)
        setLocalResult(null)
        showToast('Case submitted successfully', 'success')
      }
      setForm(emptyForm)
    } catch (err) {
      // If offline or network error — local result stays displayed
      // The Phase 8 queue handles the actual sync
      setError(err.message?.includes('queue is full')
        ? t('intakeForm.errors.queueFull')
        : (err.message || t('intakeForm.errors.submissionFailed')))
    } finally {
      setLoading(false)
    }
  }

  if (result) {
    const isQueued = result.queued
    const offlineTriage = result.localTriage
    return (
      <div className="max-w-lg mx-auto p-4 mt-8 animate-fade-up">
        <div className="bg-surface rounded-xl shadow-card border border-leaf/40 p-8 text-center hover:shadow-card-hover transition-shadow duration-300">
          {isQueued ? (
            <>
              {offlineTriage && (
                <div className="mb-4">
                  {offlineTriage.triageLevel ? (
                    <span className={`inline-block px-5 py-2 rounded-pill font-bold text-lg tracking-wide font-mono ${BADGE_COLORS[offlineTriage.triageLevel]}`}>
                      {offlineTriage.triageLevel}
                    </span>
                  ) : (
                    <span className="inline-block px-5 py-2 rounded-pill font-bold text-lg tracking-wide font-mono bg-text3 text-white">
                      {t('intakeForm.preliminary.pendingBadge')}
                    </span>
                  )}
                  {offlineTriage.classificationError && <p role="alert" className="text-sm text-urgent mt-2">{t('intakeForm.preliminary.classificationUnavailable')}</p>}
                  {offlineTriage.lowConfidence && (
                    <p className="text-xs text-urgent mt-2 font-mono">{t('intakeForm.result.lowConfidenceShort')}</p>
                  )}
                  {offlineTriage.contraindicationFlags?.length > 0 && (
                    <div className="mt-3 text-left text-xs text-urgent-ink bg-urgent/5 border border-urgent/20 rounded-lg p-3">
                      <p className="font-semibold mb-1">{t('intakeForm.result.contraindicationTitle')}</p>
                      <ul className="list-disc ml-4 space-y-1">
                        {offlineTriage.contraindicationFlags.map((flag) => <li key={flag}>{flag}</li>)}
                      </ul>
                    </div>
                  )}
                </div>
              )}
              {offlineTriage?.triageLevel === 'EMERGENCY' && (
                <>
                  <AmbulanceCallButton />
                  <EmergencySmsAlert smsFrame={result.smsFrame} />
                </>
              )}
              <div className="mb-6">
                <span className="inline-block px-5 py-2 rounded-pill font-bold text-lg tracking-wide shadow-sm bg-sand text-urgent-ink border border-urgent/20 font-mono">
                  {t('intakeForm.result.savedOfflineBadge')}
                </span>
              </div>
              <h2 className="text-text text-xl font-bold tracking-tight mb-2 font-display">{t('intakeForm.result.savedLocallyTitle')}</h2>
              <p className="text-text2 leading-relaxed mb-8">
                {offlineTriage?.triageLevel
                  ? t('intakeForm.result.savedLocallyWithTriage')
                  : t('intakeForm.result.savedLocallyNoTriage')}
              </p>
              <PatientKeyCard patientKey={newPatientKey} />
            </>
          ) : (
            <>
              <div className="mb-6">
                <span className={`inline-block px-5 py-2 rounded-pill font-bold text-lg tracking-wide font-mono ${BADGE_COLORS[result.triage_level]}`}>
                  {result.triage_level}
                </span>
              </div>
              {result.contraindication_flags?.length > 0 && (
                <div className="mb-4 text-left text-xs text-urgent-ink bg-urgent/5 border border-urgent/20 rounded-lg p-3">
                  <p className="font-semibold mb-1">{t('intakeForm.result.contraindicationTitle')}</p>
                  <ul className="list-disc ml-4 space-y-1">
                    {result.contraindication_flags.map((flag) => <li key={flag}>{flag}</li>)}
                  </ul>
                </div>
              )}
              {result.triage_level === 'EMERGENCY' && <AmbulanceCallButton />}
              <h2 className="text-text text-xl font-bold tracking-tight mb-2 font-display">{t('intakeForm.result.successTitle')}</h2>
              <p className="text-text2 leading-relaxed mb-8">{result.risk_driver}</p>
              <PatientKeyCard patientKey={newPatientKey} />
            </>
          )}
          <button
            onClick={() => { setResult(null); setNewPatientKey(null) }}
            className="bg-forest text-white px-8 py-3 rounded-pill font-medium cursor-pointer shadow-btn hover:shadow-card-hover transition-all active:scale-[0.98]"
          >
            {t('intakeForm.actions.submitAnother')}
          </button>
        </div>
      </div>
    )
  }

  const prelimStyle = localResult
    ? (PRELIM_RESULT_STYLES[localResult.triageLevel] || PRELIM_RESULT_STYLES.PENDING)
    : null

  return (
    <form onSubmit={handleSubmit} className="max-w-xl mx-auto p-6 md:p-8 mt-6 mb-20 bg-surface shadow-card border border-leaf/40 rounded-xl hover:shadow-card-hover transition-shadow duration-300 relative pb-32">
      <h1 className="text-2xl font-display font-bold text-text tracking-tight mb-8 text-center">{t('intakeForm.title')}</h1>

      {draftStorageWarning && (
        <div role="status" className="bg-urgent/10 border border-urgent/30 text-urgent px-4 py-3 rounded-md mb-4 text-sm">
          {t('intakeForm.errors.draftStorageUnavailable')}
        </div>
      )}
      {draftRecovery && (
        <div role="alert" className="bg-urgent/10 border border-urgent/30 text-urgent px-4 py-3 rounded-md mb-4 text-sm">
          {t('intakeForm.errors.draftUnreadable')}
          <button
            type="button"
            className="ml-2 underline font-semibold"
            onClick={async () => {
              try {
                await clearDraft()
                setDraftRecovery(false)
                setDraftClearError(false)
                setForm(emptyForm)
              } catch {
                setDraftClearError(true)
              }
            }}
          >
            {t('intakeForm.actions.clearUnreadableDraft')}
          </button>
          {draftClearError && (
            <div className="mt-2 text-xs">
              <span>{t('intakeForm.errors.draftClearFailed')}</span>
              <button
                type="button"
                className="ml-2 underline font-semibold"
                onClick={() => {
                  setDraftRecovery(false)
                  setDraftClearError(false)
                  setForm(emptyForm)
                }}
              >
                {t('intakeForm.actions.continueFreshForm')}
              </button>
            </div>
          )}
        </div>
      )}
      {error && (
        <div role="alert" aria-live="assertive" className="bg-emergency/10 border border-emergency/30 text-emergency px-4 py-3 rounded-md mb-4 text-sm">
          {error}
          {error === t('intakeForm.errors.queueFull') && <button type="button" disabled={queueSyncing} onClick={async () => { setQueueSyncing(true); try { await processQueue() } finally { setQueueSyncing(false) } }} className="ml-2 underline font-semibold">{queueSyncing ? t('intakeForm.actions.syncing') : t('intakeForm.actions.syncPending')}</button>}
        </div>
      )}

      {/* Patient Location */}
      <Section title={t('intakeForm.sections.location')}>
        <Field label={t('intakeForm.fields.location')} error={fieldErrors.location} id="location">
          <input id="location" name="location" value={form.location} onChange={handleChange} required
            aria-describedby={fieldErrors.location ? "location-error" : undefined}
            placeholder={t('intakeForm.placeholders.location')} maxLength={200} className={`${inputClass} ${fieldErrors.location ? 'border-emergency/50 ring-1 ring-emergency/50' : ''}`} />
        </Field>
      </Section>

      {/* Patient */}
      <Section title={t('intakeForm.sections.patientDetails')}>
        <Field label={t('intakeForm.fields.patientName')} error={fieldErrors.patient_name} id="patient_name">
          <input id="patient_name" name="patient_name" value={form.patient_name} onChange={handleChange}
            aria-describedby={fieldErrors.patient_name ? "patient_name-error" : undefined}
            placeholder={t('intakeForm.placeholders.patientName')} className={`${inputClass} ${fieldErrors.patient_name ? 'border-emergency/50 ring-1 ring-emergency/50' : ''}`} maxLength={100} />
        </Field>
        <Field label={t('intakeForm.fields.patientAge')} error={fieldErrors.patient_age} id="patient_age">
          <input id="patient_age" name="patient_age" type="number" min="0" max="120" value={form.patient_age}
            onChange={handleChange} aria-describedby={fieldErrors.patient_age ? "patient_age-error" : undefined}
            placeholder={t('intakeForm.placeholders.patientAge')} className={`${inputClass} ${fieldErrors.patient_age ? 'border-emergency/50 ring-1 ring-emergency/50' : ''}`} />
        </Field>
        {PAEDIATRIC_CAPTURE_ENABLED && Number.isFinite(Number(form.patient_age)) && Number(form.patient_age) <= 4 && (
          <div className="col-span-full rounded-lg border border-urgent/30 bg-urgent/5 p-3 space-y-3">
            <p className="text-xs text-text3">{t('intakeForm.hints.paediatricCapture')}</p>
            {Number(form.patient_age) < 2 && (
              <Field label={t('intakeForm.fields.ageMonths')} error={fieldErrors.age_months} id="age_months">
                <input id="age_months" name="age_months" type="number" min="0" max="23" value={form.age_months}
                  onChange={handleChange} aria-describedby={fieldErrors.age_months ? "age_months-error" : undefined}
                  placeholder={t('intakeForm.placeholders.ageMonths')} className={`${inputClass} ${fieldErrors.age_months ? 'border-emergency/50 ring-1 ring-emergency/50' : ''}`} />
              </Field>
            )}
            <Field label={t('intakeForm.fields.muacMm')} error={fieldErrors.muac_mm} id="muac_mm">
              <input id="muac_mm" name="muac_mm" type="number" min="50" max="300" value={form.muac_mm}
                onChange={handleChange} aria-describedby={fieldErrors.muac_mm ? "muac_mm-error" : undefined}
                placeholder={t('intakeForm.placeholders.muacMm')} className={`${inputClass} ${fieldErrors.muac_mm ? 'border-emergency/50 ring-1 ring-emergency/50' : ''}`} />
            </Field>
          </div>
        )}
        <Field label={t('intakeForm.fields.patientSex')} error={fieldErrors.patient_sex} id="patient_sex">
          <fieldset className="mt-1">
            <legend className="sr-only">{t('intakeForm.fields.patientSex')}</legend>
            <div className="flex gap-4" aria-describedby={fieldErrors.patient_sex ? "patient_sex-error" : undefined}>
              {SEX_OPTIONS.map(s => (
                <label key={s} className="flex items-center gap-2 cursor-pointer group p-2 min-w-[44px] min-h-[44px]">
                  <input type="radio" name="patient_sex" value={s}
                    checked={form.patient_sex === s} onChange={handleChange}
                    className="accent-forest w-5 h-5" />
                  <span className="capitalize text-sm text-text2 group-hover:text-forest transition-colors">{t(`intakeForm.sexOptions.${s}`)}</span>
                </label>
              ))}
            </div>
          </fieldset>
        </Field>
        {form.patient_sex === "female" && (
          <label htmlFor="is_pregnant" className="flex items-center gap-2 cursor-pointer p-2 min-w-[44px] min-h-[44px]">
            <input id="is_pregnant" type="checkbox" name="is_pregnant" checked={form.is_pregnant}
              onChange={(e) => setForm(prev => ({ ...prev, is_pregnant: e.target.checked }))}
              className="accent-forest w-5 h-5 rounded" />
            <span className="text-sm text-text2">{t('intakeForm.fields.isPregnant')}</span>
          </label>
        )}
      </Section>

      {/* Returning Patient */}
      <Section title={t('intakeForm.sections.returningPatient')}>
        <Field label={t('intakeForm.fields.patientKey')} error={fieldErrors.patient_key} id="patient_key">
          <div className="flex items-center gap-2">
            <input id="patient_key" name="patient_key" value={form.patient_key}
              onChange={(e) => setForm(prev => ({ ...prev, patient_key: e.target.value.toUpperCase() }))}
              aria-describedby={fieldErrors.patient_key ? "patient_key-error" : undefined}
              placeholder={t('intakeForm.placeholders.patientKey')} maxLength={9}
              className={`${inputClass} flex-1 font-mono tracking-widest ${fieldErrors.patient_key ? 'border-emergency/50 ring-1 ring-emergency/50' : ''}`} />
            <button
              type="button"
              onClick={() => setQrModalOpen(true)}
              className="px-3 py-3 rounded-md text-sm font-medium bg-surface2 border border-surface3 text-text2 hover:border-sage hover:text-forest cursor-pointer transition-all flex items-center gap-1.5"
              title="Scan ABDM ABHA or Patient Card QR"
            >
              <QrCode size={16} />
              <span className="hidden sm:inline">Scan QR</span>
            </button>
            <button
              type="button"
              onClick={() => handleCheckPatientHistory()}
              disabled={!normalizePatientKey(form.patient_key) || historyLoading}
              className="px-4 py-3 rounded-md text-sm font-medium bg-surface2 border border-surface3 text-text2 hover:border-sage disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer transition-all"
            >
              {historyLoading ? t('intakeForm.actions.checking') : t('intakeForm.actions.checkHistory')}
            </button>
          </div>
          <p className="text-xs text-text3 mt-1.5 ml-1">{t('intakeForm.hints.patientKey')}</p>
        </Field>
        {historyLookup && (
          historyLookup.error ? (
            <p className="text-xs text-text3 italic">{t('intakeForm.result.historyUnavailable')}</p>
          ) : historyLookup.cases.length === 0 ? (
            <p className="text-xs text-text3 italic">{t('intakeForm.result.historyNone')}</p>
          ) : (
            <div className="text-xs bg-surface2 border border-surface3 rounded-lg p-3 space-y-2">
              <div className="flex items-center justify-between">
                <p className="font-semibold text-text2">
                  {t('intakeForm.result.historyFound', { count: historyLookup.cases.length })}
                  {historyLookup.source === 'offline_cache' && (
                    <span className="ml-2 text-[10px] font-mono px-1.5 py-0.5 rounded bg-surface3 text-text3 font-normal">
                      Offline Cache
                    </span>
                  )}
                </p>
              </div>

              {historyLookup.offlineDeteriorationAlert && (
                <div className="p-2.5 rounded-md bg-urgent/15 border border-urgent/30 text-urgent-ink flex items-start gap-2 animate-fade-in">
                  <TriangleAlert size={16} className="text-urgent shrink-0 mt-0.5" />
                  <div>
                    <p className="font-bold text-xs">7-Day Severe Deterioration Alert</p>
                    <p className="text-[11px] leading-tight mt-0.5">
                      Patient has {historyLookup.deteriorationVisitCount} URGENT/EMERGENCY visit{historyLookup.deteriorationVisitCount > 1 ? 's' : ''} recorded within trailing 7 days.
                    </p>
                  </div>
                </div>
              )}

              <ul className="space-y-1">
                {historyLookup.cases.slice(0, 5).map(c => (
                  <li key={c.id || c.client_id || c.created_at} className="flex items-center justify-between text-text3">
                    <span>{new Date(c.created_at).toLocaleDateString()} — {c.chief_complaint}</span>
                    <span className={`ml-2 px-2 py-0.5 rounded-pill text-[10px] font-bold font-mono ${BADGE_COLORS[c.triage_level] || ''}`}>{c.triage_level || t('intakeForm.preliminary.pendingBadge')}{c.triage_source === 'provisional' ? ' · provisional' : ''}</span>
                  </li>
                ))}
              </ul>
            </div>
          )
        )}
      </Section>

      {/* Complaint */}
      <Section title={t('intakeForm.sections.chiefComplaint')}>
        <Field label={t('intakeForm.fields.chiefComplaint')} error={fieldErrors.chief_complaint} id="chief_complaint">
          <select id="chief_complaint" name="chief_complaint" value={form.chief_complaint}
            onChange={handleChange} aria-describedby={fieldErrors.chief_complaint ? "chief_complaint-error" : undefined}
            className={`${inputClass} ${fieldErrors.chief_complaint ? 'border-emergency/50 ring-1 ring-emergency/50' : ''}`}>
            <option value="">{t('intakeForm.placeholders.selectComplaint')}</option>
            {COMPLAINT_IDS.map(id => (
              <option key={id} value={id}>{t(`intakeForm.complaints.${COMPLAINT_LABEL_KEYS[id]}`)}</option>
            ))}
          </select>
        </Field>
        {form.chief_complaint === "Other" && (
          <Field label={t('intakeForm.fields.customComplaint')} error={fieldErrors.chief_complaint} id="custom_complaint">
            <input
              id="custom_complaint"
              name="custom_complaint"
              value={form.custom_complaint}
              onChange={handleChange}
              aria-describedby={fieldErrors.chief_complaint ? "custom_complaint-error" : undefined}
              placeholder={t('intakeForm.placeholders.customComplaint')}
              className={inputClass}
              maxLength={200}
            />
          </Field>
        )}
        <Field label={t('intakeForm.fields.duration')} error={fieldErrors.complaint_duration} id="complaint_duration">
          <select id="complaint_duration" name="complaint_duration" value={form.complaint_duration}
            onChange={handleChange} aria-describedby={fieldErrors.complaint_duration ? "complaint_duration-error" : undefined}
            className={`${inputClass} ${fieldErrors.complaint_duration ? 'border-emergency/50 ring-1 ring-emergency/50' : ''}`}>
            <option value="">{t('intakeForm.placeholders.selectDuration')}</option>
            {DURATION_IDS.map(id => (
              <option key={id} value={id}>{t(`intakeForm.durations.${DURATION_LABEL_KEYS[id]}`)}</option>
            ))}
          </select>
        </Field>
      </Section>

      {/* Vitals */}
      <Section title={t('intakeForm.sections.vitals')}>
        <VitalCaptureAssist
          onApplyVitals={(vitals) => {
            setForm((prev) => ({
              ...prev,
              ...Object.fromEntries(
                Object.entries(vitals)
                  .filter(([, v]) => v != null)
                  .map(([k, v]) => [k, String(v)])
              ),
            }))
          }}
        />
        <div className="grid grid-cols-2 gap-3">
          <Field label={t('intakeForm.fields.bpSystolic')} error={fieldErrors.bp_systolic} id="bp_systolic">
            <input id="bp_systolic" name="bp_systolic" type="number" value={form.bp_systolic}
              onChange={handleChange} aria-describedby={fieldErrors.bp_systolic ? "bp_systolic-error" : undefined}
              placeholder={t('intakeForm.placeholders.bpSystolic')} className={`${inputClass} ${fieldErrors.bp_systolic ? 'border-emergency/50 ring-1 ring-emergency/50' : ''}`} />
          </Field>
          <Field label={t('intakeForm.fields.bpDiastolic')} error={fieldErrors.bp_diastolic} id="bp_diastolic">
            <input id="bp_diastolic" name="bp_diastolic" type="number" value={form.bp_diastolic}
              onChange={handleChange} aria-describedby={fieldErrors.bp_diastolic ? "bp_diastolic-error" : undefined}
              placeholder={t('intakeForm.placeholders.bpDiastolic')} className={`${inputClass} ${fieldErrors.bp_diastolic ? 'border-emergency/50 ring-1 ring-emergency/50' : ''}`} />
          </Field>
          <Field label={t('intakeForm.fields.spo2')} error={fieldErrors.spo2} id="spo2">
            <input id="spo2" name="spo2" type="number" value={form.spo2}
              onChange={handleChange} aria-describedby={fieldErrors.spo2 ? "spo2-error" : undefined}
              placeholder={t('intakeForm.placeholders.spo2')} className={`${inputClass} ${fieldErrors.spo2 ? 'border-emergency/50 ring-1 ring-emergency/50' : ''}`} />
          </Field>
          <Field label={t('intakeForm.fields.heartRate')} error={fieldErrors.heart_rate} id="heart_rate">
            <input id="heart_rate" name="heart_rate" type="number" value={form.heart_rate}
              onChange={handleChange} aria-describedby={fieldErrors.heart_rate ? "heart_rate-error" : undefined}
              placeholder={t('intakeForm.placeholders.heartRate')} className={`${inputClass} ${fieldErrors.heart_rate ? 'border-emergency/50 ring-1 ring-emergency/50' : ''}`} />
          </Field>
          <Field label={t('intakeForm.fields.temperature')} error={fieldErrors.temperature} id="temperature">
            <input id="temperature" name="temperature" type="number" step="0.1" value={form.temperature}
              onChange={handleChange} aria-describedby={fieldErrors.temperature ? "temperature-error" : undefined}
              placeholder={t('intakeForm.placeholders.temperature')} className={`${inputClass} ${fieldErrors.temperature ? 'border-emergency/50 ring-1 ring-emergency/50' : ''}`} />
          </Field>
        </div>
      </Section>

      {/* Symptoms */}
      <Section title={t('intakeForm.sections.symptoms')}>
        <div className="grid grid-cols-2 gap-3">
          {SYMPTOM_IDS.map((id, idx) => {
            const isSelected = form.symptoms.includes(id);
            return (
              <label
                key={id}
                style={{ animationDelay: `${idx * 40}ms` }}
                className={`flex items-center justify-center p-3 rounded-lg border text-sm transition-all duration-200 cursor-pointer animate-fade-up
                ${isSelected
                  ? 'bg-forest text-white border-forest shadow-btn font-medium tracking-tight'
                  : 'bg-surface2 border-surface3 text-text2 hover:border-sage hover:shadow-card'
                }`}
              >
                <input type="checkbox" checked={isSelected}
                  onChange={() => handleSymptom(id)}
                  className="sr-only" />
                <span className="text-center">{t(`intakeForm.symptoms.${id}`)}</span>
              </label>
            )
          })}
        </div>
      </Section>

      {/* Observations */}
      <Section title={t('intakeForm.sections.observations')}>
        <Field label={t('intakeForm.fields.observations')} id="observations">
          <div className="flex items-start gap-2">
            <textarea id="observations" name="observations" value={form.observations} onChange={handleChange}
              placeholder={t('intakeForm.placeholders.observations')}
              rows={3} className={`${inputClass} resize-none flex-1`} maxLength={500} />
            <VoiceInputButton lang={speechLang} onTranscript={appendVoiceTranscript('observations')} />
          </div>
        </Field>
        <Field label={t('intakeForm.fields.knownConditions')} id="known_conditions">
          <div className="flex items-center gap-2">
            <input id="known_conditions" name="known_conditions" value={form.known_conditions}
              onChange={handleChange} placeholder={t('intakeForm.placeholders.knownConditions')}
              maxLength={300} className={`${inputClass} flex-1`} />
            <VoiceInputButton lang={speechLang} onTranscript={appendVoiceTranscript('known_conditions')} />
          </div>
        </Field>
        <Field label={t('intakeForm.fields.currentMedications')} id="current_medications">
          <div className="flex items-center gap-2">
            <input id="current_medications" name="current_medications" value={form.current_medications}
              onChange={handleChange} placeholder={t('intakeForm.placeholders.currentMedications')}
              maxLength={300} className={`${inputClass} flex-1`} />
            <VoiceInputButton lang={speechLang} onTranscript={appendVoiceTranscript('current_medications')} />
          </div>
        </Field>
      </Section>

      {/* Patient Consent */}
      <Section title={t('intakeForm.sections.consent')}>
        <div className={`p-4 rounded-lg border ${fieldErrors.consent_captured ? 'border-emergency/50 bg-emergency/5' : 'border-surface3 bg-surface2'}`}>
          <label className="flex items-start gap-3 cursor-pointer">
            <input
              type="checkbox"
              name="consent_captured"
              checked={form.consent_captured}
              onChange={(e) => setForm(prev => ({ ...prev, consent_captured: e.target.checked }))}
              aria-describedby={fieldErrors.consent_captured ? "consent_captured-error" : undefined}
              className="mt-1 w-5 h-5 accent-forest rounded"
            />
            <span className="text-sm text-text2 leading-relaxed">
              <strong className="text-text">{t('intakeForm.consent.title')}</strong>
              <br />
              {t('intakeForm.consent.intro')}
              <ul className="mt-2 ml-4 list-disc space-y-1 text-text3">
                {t('intakeForm.consent.items', { returnObjects: true }).map((item, i) => (
                  <li key={i}>{item}</li>
                ))}
              </ul>
            </span>
          </label>
          {fieldErrors.consent_captured && (
            <p id="consent_captured-error" role="alert" className="text-emergency text-xs mt-2 font-medium">{fieldErrors.consent_captured}</p>
          )}
        </div>
      </Section>

      {/* Clinician Review Request */}
      <Section title={t('intakeForm.sections.clinicianReview')}>
        <div className="p-4 rounded-lg border border-leaf/40 bg-surface2">
          <label className="flex items-start gap-3 cursor-pointer">
            <input
              type="checkbox"
              name="human_review_requested"
              checked={form.human_review_requested}
              onChange={(e) => setForm(prev => ({ ...prev, human_review_requested: e.target.checked }))}
              className="mt-1 w-5 h-5 accent-forest rounded"
            />
            <span className="text-sm text-text2 leading-relaxed">
              <strong className="text-text">{t('intakeForm.review.title')}</strong>
              <br />
              {t('intakeForm.review.description')}
            </span>
          </label>
          {form.human_review_requested && (
            <textarea
              name="human_review_reason"
              value={form.human_review_reason}
              onChange={handleChange}
              placeholder={t('intakeForm.placeholders.reviewReason')}
              aria-label={t('intakeForm.placeholders.reviewReason')}
              rows={2}
              maxLength={500}
              className={`${inputClass} mt-3 resize-none`}
            />
          )}
        </div>
      </Section>

      {/* Submit */}
      <div className="fixed sm:absolute bottom-0 left-0 right-0 sm:left-auto sm:right-auto sm:w-full p-4 bg-surface sm:bg-transparent border-t border-surface3 sm:border-none shadow-[0_-4px_10px_rgba(0,0,0,0.1)] sm:shadow-none z-20">
        <button
          type="submit"
          disabled={loading || draftRecovery || !draftReady}
          className="w-full bg-forest text-white py-4 rounded-pill font-bold text-lg shadow-btn hover:shadow-card-hover disabled:opacity-75 disabled:cursor-wait transition-all duration-200 active:scale-[0.98] cursor-pointer flex justify-center items-center min-h-[56px]"
        >
          {loading ? <span className="animate-pulse">{t('intakeForm.actions.analyzing')}</span> : t('intakeForm.actions.submit')}
        </button>
      </div>

      {/* Preliminary Triage Result Display — perforated severity edge,
          same signature as the doctor's case-review card (BriefingCard.jsx). */}
      {localResult && (
        <div className="mt-4 flex rounded-lg border border-leaf/40 overflow-hidden animate-fade-up">
          <div className={`w-[7px] shrink-0 tag-perforated ${prelimStyle.stripe}`} aria-hidden="true"></div>
          <div className="flex-1 min-w-0 bg-surface p-4">
            <div className="flex items-center gap-3">
              <span className={`inline-flex items-center rounded px-2.5 py-0.5 text-xs font-display font-bold tracking-wide uppercase ${prelimStyle.badge}`}>
                {localResult.triageLevel || t('intakeForm.preliminary.pendingBadge')}
              </span>
              <span className="text-sm font-medium text-text2">
                {localResult.triageLevel ? t('intakeForm.preliminary.label') : t('intakeForm.preliminary.pendingLabel')}
              </span>
            </div>
            {localResult.lowConfidence && (
              <p className="mt-2 text-xs text-urgent font-medium flex items-start gap-1.5">
                <TriangleAlert size={14} className="shrink-0 mt-0.5" aria-hidden="true" />
                {t('intakeForm.preliminary.lowConfidence')}
              </p>
            )}
            <p className="mt-2 text-xs text-text3">
              {navigator.onLine
                ? t('intakeForm.preliminary.sendingOnline')
                : t('intakeForm.preliminary.sendingOffline')}
            </p>
          </div>
        </div>
      )}

      {/* ABDM ABHA & Patient Card Camera Scanner Modal (ADR §49) */}
      <QrScannerModal
        isOpen={qrModalOpen}
        onClose={() => setQrModalOpen(false)}
        onDetected={(scanned) => {
          setForm((prev) => {
            const next = { ...prev }
            const isDifferentKey = Boolean(
              prev.patient_key && scanned.patientKey && prev.patient_key !== scanned.patientKey
            )

            if (scanned.patientKey) {
              next.patient_key = scanned.patientKey
            }

            if (isDifferentKey) {
              // Rescanning for a distinct patient: clear and replace prior demographic data
              // to prevent cross-patient record splicing (BUG-65)
              next.patient_name = scanned.patientName || ''
              next.patient_age = scanned.patientAge != null ? String(scanned.patientAge) : ''
              next.age_months = ''
              next.patient_sex = scanned.patientSex || ''
            } else {
              // First scan or re-scan of same patient key
              if (scanned.patientName) next.patient_name = scanned.patientName
              if (scanned.patientAge != null) next.patient_age = String(scanned.patientAge)
              if (scanned.patientSex) next.patient_sex = scanned.patientSex
            }
            return next
          })
          if (scanned.patientKey) {
            handleCheckPatientHistory(scanned.patientKey)
          }
        }}
      />
    </form>
  )
}

// Utility components
const inputClass = "w-full border border-surface3 rounded-md px-4 py-3 text-sm text-text bg-surface2 shadow-sm transition-all duration-200 outline-none focus:ring-2 focus:ring-leaf focus:border-sage hover:border-sage"

function Section({ title, children }) {
  return (
    <div className="mb-8">
      <h2 className="text-xs font-mono font-bold text-text3 uppercase tracking-widest mb-4 flex items-center gap-3">
        {title}
        <div className="h-px bg-leaf/60 flex-1"></div>
      </h2>
      <div className="space-y-4">{children}</div>
    </div>
  )
}

function Field({ label, error, id, children }) {
  return (
    <div>
      <label htmlFor={id} className="block text-sm font-medium text-text2 mb-2 ml-1">{label}</label>
      {children}
      {error && (
        <p id={id ? `${id}-error` : undefined} role="alert" className="text-emergency text-xs mt-1.5 ml-1 animate-fade-up font-medium">
          {error}
        </p>
      )}
    </div>
  )
}
