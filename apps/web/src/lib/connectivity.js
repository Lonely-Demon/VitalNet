// frontend/src/lib/connectivity.js
// True server reachability probe — replaces naive navigator.onLine checks.
// navigator.onLine only checks for a local interface connection, not backend reachability.
// In rural clinics with satellite internet, the local Wi-Fi can be up while the backend
// is unreachable — navigator.onLine stays true but all fetches hang for 60-90 seconds.

import { apiBase } from '../api/base.js'

const PROBE_TIMEOUT_MS = 5000

// General diagnostics may use either backend. A pending write must probe
// its own destination, since a reachable Edge read cannot accept that write.
export async function probeBackends(endpoint, resolve = apiBase, request = fetch) {
  const urls = endpoint ? [resolve(endpoint)] : [resolve('health'), resolve('cases.submit')]
  const targets = [...new Set(urls.filter(Boolean))]
  if (!targets.length) return false

  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS)
  try {
    await Promise.any(targets.map(async (url) => {
      const response = await request(`${url}/api/health`, {
        method: 'GET', cache: 'no-store', signal: controller.signal,
      })
      if (!response.ok) throw new Error('Backend unavailable')
    }))
    return true
  } catch {
    return false
  } finally {
    clearTimeout(timeout)
    controller.abort()
  }
}

export async function isServerReachable(endpoint) {
  if (!navigator.onLine) return false
  return probeBackends(endpoint)
}
