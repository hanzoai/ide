/**
 * Shared OS-wide `hanzod` (`http://127.0.0.1:3690`) Local AI client for Hanzo IDE.
 *
 * Mirrors the exact `@hanzo/app/localNode` HTTP contract so Hanzo IDE shares
 * the same model discovery stores, concurrent download queue, runtime detection,
 * and OpenAI-compatible streaming endpoint as Hanzo Web, Desktop, Dev, Bot, and Team.
 */

export const DEFAULT_HANZOD_URL = 'http://127.0.0.1:3690'
export const HANZOD_URL_STORAGE_KEY = 'hanzo.hanzod.url'

const DEFAULT_TIMEOUT_MS = 1800
const LOAD_TIMEOUT_MS = 30_000

export interface NodeRequestOptions {
  baseUrl?: string
  timeoutMs?: number
  signal?: AbortSignal
  fetchImpl?: typeof fetch
  headers?: Record<string, string>
}

export interface NodeRuntime {
  id: string
  name: string
  default: boolean
  installed: boolean
  running: boolean
  url: string
  openai_url: string
  anthropic_url?: string | null
  models: string[]
  models_count: number
}

export interface NodePull {
  repo: string
  id: string
  file?: string | null
  state: 'queued' | 'pulling' | 'done' | 'failed' | 'cancelled' | 'idle'
  done: number
  total: number
  percent: number | null
  error?: string | null
}

export interface NodeModel {
  id: string
  repo?: string | null
  path?: string | null
  format: string
  model_type: string
  quantization?: string | null
  size_bytes: number
  source: string
  store: string
  runtime: string
  loaded: boolean
}

export interface NodeStatus {
  online: boolean
  base_url: string
  status: 'running' | 'idle' | 'offline'
  engine_running: boolean
  active_runtime: string | null
  default_runtime: string
  active_model: string | null
  models_available: number
  memory_bytes: number
  runtimes: NodeRuntime[]
  active_pulls: NodePull[]
  error?: string
}

export interface NodeActionResult<T = unknown> {
  ok: boolean
  online: boolean
  status?: number
  data?: T
  error?: string
}

export const CANONICAL_NODE_RUNTIMES: ReadonlyArray<{
  id: string
  label: string
  ports: string
}> = [
  { id: 'hanzo-engine', label: 'Hanzo Engine', ports: ':3690' },
  { id: 'omlx', label: 'oMLX', ports: ':8000' },
  { id: 'lmstudio', label: 'LM Studio', ports: ':1234/:1235' },
  { id: 'ollama', label: 'Ollama', ports: ':11434' },
  { id: 'llamacpp', label: 'llama.cpp', ports: ':8080' },
]

function trimTrailingSlash(url: string): string {
  return url.trim().replace(/\/+$/, '')
}

export function getHanzodUrl(override?: string): string {
  if (override && override.trim()) return trimTrailingSlash(override)
  try {
    const ls = (globalThis as { localStorage?: Storage }).localStorage
    const stored = ls?.getItem?.(HANZOD_URL_STORAGE_KEY)?.trim() || ls?.getItem?.('HANZOD_URL')?.trim()
    if (stored) return trimTrailingSlash(stored)
  } catch {
    // ignore
  }
  try {
    const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env
    if (env?.HANZOD_URL?.trim()) return trimTrailingSlash(env.HANZOD_URL)
  } catch {
    // ignore
  }
  return DEFAULT_HANZOD_URL
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  if (bytes >= 1e9) return `${(bytes / 1e9).toFixed(1)} GB`
  if (bytes >= 1e6) return `${Math.max(1, Math.round(bytes / 1e6))} MB`
  if (bytes >= 1e3) return `${Math.max(1, Math.round(bytes / 1e3))} KB`
  return `${Math.round(bytes)} B`
}

function toNumber(v: unknown, fallback = 0): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback
}

function toStr(v: unknown): string | null {
  return typeof v === 'string' && v.trim() ? v.trim() : null
}

function normalizeStore(source: string, runtime: string): string {
  const s = source.toLowerCase()
  if (s === 'catalog' || s === 'hanzo') return 'hanzo'
  if (s === 'huggingface' || s === 'hf') return 'huggingface'
  if (s.includes('lmstudio')) return 'lmstudio'
  if (s.includes('ollama')) return 'ollama'
  if (s.includes('omlx')) return 'omlx'
  if (s.startsWith('runtime:')) return s.slice('runtime:'.length) || runtime
  return s || runtime || 'local'
}

function normalizePullState(raw: unknown): NodePull['state'] {
  const s = typeof raw === 'string' ? raw.toLowerCase().trim() : ''
  if (s === 'queued' || s === 'pending') return 'queued'
  if (s === 'pulling' || s === 'downloading' || s === 'running' || s === 'active') return 'pulling'
  if (s === 'done' || s === 'completed' || s === 'complete') return 'done'
  if (s === 'failed' || s === 'error') return 'failed'
  if (s === 'cancelled' || s === 'canceled' || s === 'aborted') return 'cancelled'
  return 'idle'
}

function normalizePull(raw: Record<string, unknown>): NodePull {
  const repo = toStr(raw.repo) || toStr(raw.model) || toStr(raw.id) || 'unknown'
  const id = toStr(raw.id) || repo
  const done = toNumber(raw.done ?? raw.downloaded_bytes ?? raw.bytes_done, 0)
  const total = toNumber(raw.total ?? raw.total_bytes ?? raw.bytes_total, 0)
  const explicitPct =
    typeof raw.percent === 'number' && Number.isFinite(raw.percent)
      ? raw.percent
      : typeof raw.progress === 'number' && Number.isFinite(raw.progress)
        ? raw.progress <= 1
          ? raw.progress * 100
          : raw.progress
        : null
  const percent =
    explicitPct !== null
      ? Math.max(0, Math.min(100, Math.round(explicitPct)))
      : total > 0
        ? Math.max(0, Math.min(100, Math.round((done / total) * 100)))
        : null
  return {
    repo,
    id,
    file: toStr(raw.file ?? raw.filename),
    state: normalizePullState(raw.state ?? raw.status ?? 'pulling'),
    done,
    total,
    percent,
    error: toStr(raw.error),
  }
}

function normalizeRuntime(raw: Record<string, unknown>): NodeRuntime {
  const id = toStr(raw.id) || 'unknown'
  const models = Array.isArray(raw.models)
    ? raw.models.filter((m): m is string => typeof m === 'string' && m.length > 0)
    : []
  const url = toStr(raw.url ?? raw.base_url) || ''
  return {
    id,
    name: toStr(raw.name) || id,
    default: Boolean(raw.default ?? raw.is_default),
    installed: Boolean(raw.installed ?? raw.running ?? raw.online),
    running: Boolean(raw.running ?? raw.online),
    url,
    openai_url: toStr(raw.openai_url) || (url ? `${trimTrailingSlash(url)}/v1` : ''),
    anthropic_url: toStr(raw.anthropic_url),
    models,
    models_count: toNumber(raw.models_count, models.length),
  }
}

function normalizeModel(raw: Record<string, unknown>): NodeModel {
  const id = toStr(raw.id) || toStr(raw.repo) || 'unknown'
  const source = toStr(raw.source ?? raw.store) || 'local'
  const runtime = toStr(raw.runtime) || 'hanzo-engine'
  return {
    id,
    repo: toStr(raw.repo),
    path: toStr(raw.path),
    format: toStr(raw.format) || 'unknown',
    model_type: toStr(raw.model_type) || 'llm',
    quantization: toStr(raw.quantization),
    size_bytes: toNumber(raw.size_bytes ?? raw.bytes, 0),
    source,
    store: normalizeStore(source, runtime),
    runtime,
    loaded: Boolean(raw.loaded),
  }
}

async function requestJson(
  path: string,
  init: RequestInit,
  opts: NodeRequestOptions = {},
  defaultTimeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<{ online: boolean; ok: boolean; status?: number; json?: unknown; error?: string }> {
  const baseUrl = getHanzodUrl(opts.baseUrl)
  const fetchFn = opts.fetchImpl ?? globalThis.fetch
  if (typeof fetchFn !== 'function') {
    return { online: false, ok: false, error: 'fetch unavailable' }
  }
  const timeoutMs = opts.timeoutMs ?? defaultTimeoutMs
  const controller = new AbortController()
  const timer = timeoutMs > 0 ? setTimeout(() => controller.abort(), timeoutMs) : null
  const onAbort = () => controller.abort()
  if (opts.signal) opts.signal.addEventListener('abort', onAbort, { once: true })

  try {
    const res = await fetchFn(`${baseUrl}${path}`, {
      ...init,
      headers: {
        Accept: 'application/json',
        ...(init.body ? { 'Content-Type': 'application/json' } : {}),
        ...(opts.headers ?? {}),
      },
      signal: controller.signal,
    })
    const text = await res.text()
    let parsed: unknown
    if (text) {
      try {
        parsed = JSON.parse(text)
      } catch {
        parsed = text
      }
    }
    if (!res.ok) {
      const errMsg =
        (parsed && typeof parsed === 'object' && 'error' in parsed && typeof (parsed as { error?: unknown }).error === 'string'
          ? (parsed as { error: string }).error
          : `HTTP ${res.status}`)
      return { online: true, ok: false, status: res.status, json: parsed, error: errMsg }
    }
    return { online: true, ok: true, status: res.status, json: parsed }
  } catch (err) {
    return { online: false, ok: false, error: err instanceof Error ? err.message : 'Unable to reach hanzod' }
  } finally {
    if (timer) clearTimeout(timer)
    if (opts.signal) opts.signal.removeEventListener('abort', onAbort)
  }
}

export async function fetchNodeStatus(opts: NodeRequestOptions = {}): Promise<NodeStatus> {
  const baseUrl = getHanzodUrl(opts.baseUrl)
  const res = await requestJson('/v1/engine/status', { method: 'GET' }, opts)
  if (!res.ok || !res.json || typeof res.json !== 'object') {
    return {
      online: false,
      base_url: baseUrl,
      status: 'offline',
      engine_running: false,
      active_runtime: null,
      default_runtime: 'hanzo-engine',
      active_model: null,
      models_available: 0,
      memory_bytes: 0,
      runtimes: [],
      active_pulls: [],
      error: res.error,
    }
  }
  const body = res.json as Record<string, unknown>
  const runtimes = Array.isArray(body.runtimes)
    ? body.runtimes.filter((r): r is Record<string, unknown> => Boolean(r && typeof r === 'object')).map(normalizeRuntime)
    : []
  const rawPulls = Array.isArray(body.active_pulls) ? body.active_pulls : Array.isArray(body.pulls) ? body.pulls : []
  const active_pulls = rawPulls
    .filter((p): p is Record<string, unknown> => Boolean(p && typeof p === 'object'))
    .map(normalizePull)
  return {
    online: true,
    base_url: baseUrl,
    status: toStr(body.status) === 'running' ? 'running' : 'idle',
    engine_running: Boolean(body.engine_running),
    active_runtime: toStr(body.active_runtime),
    default_runtime: toStr(body.default_runtime) || 'hanzo-engine',
    active_model: toStr(body.active_model),
    models_available: toNumber(body.models_available, 0),
    memory_bytes: toNumber(body.memory_bytes, 0),
    runtimes,
    active_pulls,
  }
}

export async function fetchNodeRuntimes(opts: NodeRequestOptions = {}): Promise<{
  online: boolean
  default_runtime: string
  runtimes: NodeRuntime[]
}> {
  const res = await requestJson('/v1/engine/runtimes', { method: 'GET' }, opts)
  if (!res.ok || !res.json || typeof res.json !== 'object') {
    return { online: res.online, default_runtime: 'hanzo-engine', runtimes: [] }
  }
  const body = res.json as Record<string, unknown>
  const runtimes = Array.isArray(body.runtimes)
    ? body.runtimes.filter((r): r is Record<string, unknown> => Boolean(r && typeof r === 'object')).map(normalizeRuntime)
    : []
  return {
    online: true,
    default_runtime: toStr(body.default_runtime) || 'hanzo-engine',
    runtimes,
  }
}

export async function fetchNodeModels(opts: NodeRequestOptions = {}): Promise<{
  online: boolean
  models: NodeModel[]
}> {
  let res = await requestJson('/v1/engine/models', { method: 'GET' }, opts)
  if (res.online && !res.ok && (res.status === 404 || res.status === 405)) {
    res = await requestJson('/v1/models', { method: 'GET' }, opts)
  }
  if (!res.ok || !res.json || typeof res.json !== 'object') {
    return { online: res.online, models: [] }
  }
  const body = res.json as Record<string, unknown>
  const list = Array.isArray(body.data) ? body.data : Array.isArray(body.models) ? body.models : []
  return {
    online: true,
    models: list.filter((m): m is Record<string, unknown> => Boolean(m && typeof m === 'object')).map(normalizeModel),
  }
}

export async function fetchNodePulls(opts: NodeRequestOptions = {}): Promise<{
  online: boolean
  pulls: NodePull[]
}> {
  const res = await requestJson('/v1/engine/pulls', { method: 'GET' }, opts)
  if (res.ok && res.json && typeof res.json === 'object') {
    const body = res.json as Record<string, unknown>
    const rawList = Array.isArray(body)
      ? body
      : Array.isArray(body.pulls)
        ? body.pulls
        : Array.isArray(body.active_pulls)
          ? body.active_pulls
          : Array.isArray(body.data)
            ? body.data
            : []
    return {
      online: true,
      pulls: rawList.filter((p): p is Record<string, unknown> => Boolean(p && typeof p === 'object')).map(normalizePull),
    }
  }
  if (res.online && (res.status === 404 || res.status === 405)) {
    const cat = await requestJson('/v1/engine/catalog', { method: 'GET' }, opts)
    if (cat.ok && cat.json && typeof cat.json === 'object') {
      const models = (cat.json as { models?: unknown }).models
      const pulls: NodePull[] = []
      if (Array.isArray(models)) {
        for (const item of models) {
          if (!item || typeof item !== 'object') continue
          const rec = item as Record<string, unknown>
          const pull = rec.pull as Record<string, unknown> | undefined
          const state = normalizePullState(pull?.state)
          if (state === 'pulling' || state === 'queued' || state === 'failed') {
            pulls.push(normalizePull({ id: rec.id, repo: rec.repo ?? rec.id, state, done: pull?.done ?? 0, total: pull?.total ?? rec.bytes ?? 0, error: pull?.error }))
          }
        }
      }
      return { online: true, pulls }
    }
  }
  return { online: res.online, pulls: [] }
}

export async function startNodePull(
  repo: string,
  file?: string,
  opts: NodeRequestOptions = {},
): Promise<NodeActionResult<NodePull>> {
  const cleaned = repo.trim()
  if (!cleaned) return { ok: false, online: false, error: 'Repository or model id is required' }
  const payload: Record<string, unknown> = { repo: cleaned, id: cleaned, ...(file?.trim() ? { file: file.trim() } : {}) }
  let res = await requestJson('/v1/engine/pulls', { method: 'POST', body: JSON.stringify(payload) }, opts)
  if (res.online && !res.ok && (res.status === 404 || res.status === 405)) {
    res = await requestJson('/v1/engine/catalog/pull', { method: 'POST', body: JSON.stringify(payload) }, opts)
  }
  if (!res.ok) return { ok: false, online: res.online, status: res.status, error: res.error }
  const data =
    res.json && typeof res.json === 'object'
      ? normalizePull({ repo: cleaned, id: cleaned, ...(res.json as Record<string, unknown>) })
      : normalizePull({ repo: cleaned, id: cleaned, state: 'pulling' })
  return { ok: true, online: true, status: res.status, data }
}

export async function cancelNodePull(repo: string, opts: NodeRequestOptions = {}): Promise<NodeActionResult> {
  const cleaned = repo.trim()
  if (!cleaned) return { ok: false, online: false, error: 'Repository or model id is required' }
  let res = await requestJson(`/v1/engine/pulls/${encodeURIComponent(cleaned)}`, { method: 'DELETE' }, opts)
  if (res.online && !res.ok && (res.status === 404 || res.status === 405)) {
    res = await requestJson('/v1/engine/pulls/cancel', { method: 'POST', body: JSON.stringify({ repo: cleaned, id: cleaned }) }, opts)
  }
  return { ok: res.ok, online: res.online, status: res.status, data: res.json, error: res.error }
}

export async function loadNodeModel(
  repo: string,
  opts: NodeRequestOptions & { runtime?: string } = {},
): Promise<NodeActionResult> {
  const cleaned = repo.trim()
  if (!cleaned) return { ok: false, online: false, error: 'Model id is required' }
  const payload: Record<string, unknown> = { model: cleaned, repo: cleaned, id: cleaned, ...(opts.runtime ? { runtime: opts.runtime } : {}) }
  const res = await requestJson('/v1/engine/load', { method: 'POST', body: JSON.stringify(payload) }, opts, LOAD_TIMEOUT_MS)
  return { ok: res.ok, online: res.online, status: res.status, data: res.json, error: res.error }
}

export async function unloadNodeModel(repo?: string, opts: NodeRequestOptions = {}): Promise<NodeActionResult> {
  const cleaned = repo?.trim()
  const payload = cleaned ? { model: cleaned, repo: cleaned, id: cleaned } : {}
  const res = await requestJson('/v1/engine/unload', { method: 'POST', body: JSON.stringify(payload) }, opts, LOAD_TIMEOUT_MS)
  return { ok: res.ok, online: res.online, status: res.status, data: res.json, error: res.error }
}
