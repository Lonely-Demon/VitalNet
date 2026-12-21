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

  const validateUrl = (raw) => {
    let parsed
    try {
      parsed = new URL(raw)
    } catch (cause) {
      throw new Error('The selected API backend requires an absolute base URL', { cause })
    }
    const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname)
    if (parsed.username || parsed.password || parsed.search || parsed.hash ||
        (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && loopback))) {
      throw new Error('Use an HTTPS API base URL without credentials, query parameters or fragment')
    }
    return parsed
  }

  const validateEdgeUrl = (rawEdge) => {
    const edgeUrl = validateUrl(rawEdge)
    let project
    try {
      project = new URL(env.VITE_SUPABASE_URL)
    } catch (cause) {
      throw new Error('Edge mode requires a valid absolute VITE_SUPABASE_URL', { cause })
    }
    if (edgeUrl.origin !== project.origin || edgeUrl.pathname.replace(/\/+$/, '') !== '/functions/v1/api') {
      throw new Error('VITE_EDGE_API_BASE_URL must point to /functions/v1/api on the configured Supabase project')
    }
  }

  // Always validate Edge URL when configured — partial routing sends authenticated
  // health, outbreak, and facility reads to Edge even when VITE_API_BACKEND is unset.
  if (edge) {
    validateEdgeUrl(edge)
  } else if (backend === 'edge') {
    validateEdgeUrl(target)
  }

  if (!backend) return // Preserve partial routing when Edge URL is absent or valid.
  if (backend !== 'edge') {
    validateUrl(target)
  }
}

const legacyBase = import.meta.env?.VITE_API_BASE_URL?.replace(/\/+$/, '')
const edgeBase = import.meta.env?.VITE_EDGE_API_BASE_URL?.replace(/\/+$/, '')

export function apiBase(endpoint) {
  return resolveApiBase(endpoint, legacyBase, edgeBase, import.meta.env?.VITE_API_BACKEND)
}
