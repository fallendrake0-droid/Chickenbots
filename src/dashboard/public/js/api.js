export class ApiError extends Error {
  constructor(message, { status = 0, code = null, payload = null } = {}) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.payload = payload;
  }
}

async function request(path, { method = 'GET', body = null, headers = null, timeoutMs = 25000, signal = null } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const abortFromCaller = () => controller.abort();
  if (signal) {
    if (signal.aborted) controller.abort();
    else signal.addEventListener('abort', abortFromCaller, { once: true });
  }
  try {
    const response = await fetch(path, {
      method,
      headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(headers || {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: controller.signal,
      credentials: 'same-origin'
    });
    if (response.status === 304) return { ok: true, notModified: true, etag: response.headers.get('etag') };
    const text = await response.text();
    let payload = null;
    if (text) {
      try { payload = JSON.parse(text); } catch (_) { payload = { ok: false, error: text.slice(0, 300) }; }
    }
    if (!response.ok) {
      throw new ApiError((payload && payload.error) || `request failed (${response.status})`, {
        status: response.status,
        code: payload && payload.code,
        payload
      });
    }
    const etag = response.headers.get('etag');
    if (etag && payload && typeof payload === 'object') {
      Object.defineProperty(payload, 'etag', { value: etag, enumerable: false, configurable: true });
    }
    return payload;
  } catch (err) {
    if (err.name === 'AbortError') {
      if (signal && signal.aborted) throw new ApiError('request cancelled', { code: 'ABORTED' });
      throw new ApiError('request timed out', { code: 'TIMEOUT' });
    }
    if (err instanceof ApiError) throw err;
    throw new ApiError(err.message || 'network error', { code: 'NETWORK' });
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', abortFromCaller);
  }
}

export const api = {
  state: () => request('/api/state'),
  health: () => request('/healthz', { timeoutMs: 5000 }),
  buildInfo: () => request('/api/build', { timeoutMs: 5000 }),
  commands: () => request('/api/commands'),
  commandManifest: (etag = null) => request('/api/commands/manifest', {
    timeoutMs: 10000,
    headers: etag ? { 'If-None-Match': etag } : null
  }),
  commandPreview: (name, args = []) => request('/api/commands/preview', {
    method: 'POST', body: { name, args }, timeoutMs: 10000
  }),
  commandJob: (id) => request(`/api/commands/jobs/${encodeURIComponent(id)}`, { timeoutMs: 10000 }),
  commandJobs: (ids = []) => request(`/api/commands/jobs?ids=${ids.map(encodeURIComponent).join(',')}`, { timeoutMs: 10000 }),
  cancelCommandJob: (id) => request(`/api/commands/jobs/${encodeURIComponent(id)}/cancel`, { method: 'POST', body: {}, timeoutMs: 10000 }),
  execute: (input, { confirm = false, operator = 'dashboard' } = {}) =>
    request('/api/command', {
      method: 'POST',
      // A string keeps the terminal/palette on the raw-line path; an object is
      // the structured path {name,args} and is serialised by the server.
      body: typeof input === 'string' ? { line: input, confirm, operator } : { ...input, confirm, operator },
      timeoutMs: 120000
    }),
  commandTargets: () => request('/api/commands/targets', { timeoutMs: 10000 }),
  logs: (params = {}) => {
    const query = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) {
      if (value !== undefined && value !== null && value !== '') query.set(key, value);
    }
    return request(`/api/logs?${query.toString()}`, { timeoutMs: 10000 });
  },
  settings: () => request('/api/settings'),
  world: ({ bot = null, radius = 20, height = null, mode = null, x = null, y = null, z = null, signal = null } = {}) => {
    const query = new URLSearchParams();
    if (bot) query.set('bot', bot);
    if (radius) query.set('radius', String(radius));
    if (height) query.set('height', String(height));
    if (mode) query.set('mode', mode);
    if (x !== null && y !== null && z !== null) {
      query.set('x', String(x)); query.set('y', String(y)); query.set('z', String(z));
    }
    return request(`/api/world?${query.toString()}`, { timeoutMs: 30000, signal });
  },
  schematics: (params = {}) => {
    const query = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) {
      if (value !== undefined && value !== null && value !== '') query.set(key, value);
    }
    return request(`/api/schematics?${query.toString()}`, { timeoutMs: 20000 });
  },
  schematic: (id) => request(`/api/schematics/${encodeURIComponent(id)}`, { timeoutMs: 30000 }),
  building: () => request('/api/building', { timeoutMs: 30000 }),
  build: (id) => request(`/api/builds/${encodeURIComponent(id)}`, { timeoutMs: 30000 }),
  buildAction: (id, action, extra = {}) => request(`/api/builds/${encodeURIComponent(id)}/action`, { method: 'POST', body: { action, ...extra }, timeoutMs: 120000 }),
  customScan: () => request('/api/schematics/scan', { method: 'POST', body: {}, timeoutMs: 120000 }),
  customAction: (id, action, body = {}) => request(`/api/schematics/${encodeURIComponent(id)}/${encodeURIComponent(action)}`, { method: 'POST', body, timeoutMs: 60000 }),
  customDelete: (id) => request(`/api/schematics/${encodeURIComponent(id)}`, { method: 'DELETE', timeoutMs: 30000 }),
  botAction: (name, action) => request(`/api/bot/${encodeURIComponent(name)}/${encodeURIComponent(action)}`, { method: 'POST', body: {}, timeoutMs: 120000 }),
  queue: () => request('/api/queue', { timeoutMs: 10000 }),
  queueAction: (action) => request(`/api/queue/${encodeURIComponent(action)}`, { method: 'POST', body: {}, timeoutMs: 120000 })
};
