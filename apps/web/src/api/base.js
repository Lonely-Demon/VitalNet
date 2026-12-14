// Existing builds can continue to route a small set of reads to Edge.
// An explicit backend selects the entire API, including queued writes.
const EDGE_READS = new Set(['health', 'outbreak.signals', 'referrals.listFacilities'])

export function resolveApiBase(endpoint, legacy, edge, backend = '') {
  if (backend === 'edge') {
    if (!edge) throw new Error('Edge mode requires VITE_EDGE_API_BASE_URL')
    return edge
  }
  if (backend === 'legacy') {
    if (!legacy) throw new Error('Legacy mode requires VITE_API_BASE_URL')
    return legacy
  }
  if (backend) throw new Error('VITE_API_BACKEND must be edge, legacy, or unset')
  return edge && EDGE_READS.has(endpoint) ? edge : legacy
}

// Validate before Vite emits a bundle. A misconfigured project must never
// receive credentials or queued patient data from another project.
export function validateApiRouting(env) {
  const backend = env.VITE_API_BACKEND
  const edge = env.VITE_EDGE_API_BASE_URL
  const target = resolveApiBase('cases.submit', env.VITE_API_BASE_URL, edge, backend)
  if (!backend) return // Preserve the original partial routing configuration.
  let url
  try {
    url = new URL(target)
  } catch {
    throw new Error('The selected API backend requires an absolute base URL')
  }
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
  if (url.username || url.password || url.search || url.hash ||
      (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback))) {
    throw new Error('Use an HTTPS API base URL without credentials, query parameters or fragment')
  }
  if (backend === 'edge') {
    let project
    try {
      project = new URL(env.VITE_SUPABASE_URL)
    } catch {
      throw new Error('Edge mode requires a valid absolute VITE_SUPABASE_URL')
    }
    if (url.origin !== project.origin || url.pathname.replace(/\/+$/, '') !== '/functions/v1/api') {
      throw new Error('VITE_EDGE_API_BASE_URL must point to /functions/v1/api on the configured Supabase project')
    }
  }
}

const legacyBase = import.meta.env?.VITE_API_BASE_URL?.replace(/\/+$/, '')
const edgeBase = import.meta.env?.VITE_EDGE_API_BASE_URL?.replace(/\/+$/, '')

export function apiBase(endpoint) {
  return resolveApiBase(endpoint, legacyBase, edgeBase, import.meta.env?.VITE_API_BACKEND)
}
