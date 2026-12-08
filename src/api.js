async function request(path, options = {}) {
  const response = await fetch(path, {
    ...options,
    headers: {
      ...(options.body ? { 'content-type': 'application/json' } : {}),
      ...(options.headers || {}),
    },
  })
  const text = await response.text()
  let data = null
  if (text) {
    try {
      data = JSON.parse(text)
    } catch {
      data = null
    }
  }
  if (!response.ok) {
    const error = new Error(data?.error?.message || `Request failed with HTTP ${response.status}.`)
    error.code = data?.error?.code || 'http_error'
    error.nextStep = data?.error?.nextStep || ''
    error.status = response.status
    throw error
  }
  return data
}

function json(method, body) {
  return { method, body: JSON.stringify(body ?? {}) }
}

export const api = {
  status: () => request('/api/status'),
  listRemotes: () => request('/api/remotes'),
  createRemote: (name, path) => request('/api/remotes', json('POST', { name, path })),
  deleteRemote: (name) => request(`/api/remotes/${encodeURIComponent(name)}`, { method: 'DELETE' }),
  list: (remote, path) => request(`/api/list?remote=${encodeURIComponent(remote)}&path=${encodeURIComponent(path || '')}`),

  listFilters: () => request('/api/filters'),
  createFilter: (name, rules) => request('/api/filters', json('POST', { name, rules })),
  updateFilter: (id, patch) => request(`/api/filters/${encodeURIComponent(id)}`, json('PUT', patch)),
  deleteFilter: (id) => request(`/api/filters/${encodeURIComponent(id)}`, { method: 'DELETE' }),

  startSync: (payload) => request('/api/sync', json('POST', payload)),
  job: (id) => request(`/api/jobs/${encodeURIComponent(id)}`),

  listHistory: () => request('/api/history'),
  transfer: (id) => request(`/api/history/${encodeURIComponent(id)}`),
  exportReport: (id, format) => request(`/api/history/${encodeURIComponent(id)}/export`, json('POST', { format })),

  listPlans: () => request('/api/plans'),
  createPlan: (plan) => request('/api/plans', json('POST', plan)),
  runPlan: (id) => request(`/api/plans/${encodeURIComponent(id)}/run`, { method: 'POST' }),
  deletePlan: (id) => request(`/api/plans/${encodeURIComponent(id)}`, { method: 'DELETE' }),
}
