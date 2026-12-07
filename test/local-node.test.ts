import test from 'node:test'
import assert from 'node:assert/strict'

import {
  CANONICAL_NODE_RUNTIMES,
  DEFAULT_HANZOD_URL,
  cancelNodePull,
  fetchNodeModels,
  fetchNodePulls,
  fetchNodeRuntimes,
  fetchNodeStatus,
  formatBytes,
  getHanzodUrl,
  loadNodeModel,
  startNodePull,
  unloadNodeModel,
} from '../src/hanzo/local-node.ts'

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

test('Hanzo IDE local-node client targets single OS-wide hanzod :3690 by default', () => {
  assert.equal(DEFAULT_HANZOD_URL, 'http://127.0.0.1:3690')
  assert.equal(getHanzodUrl(), 'http://127.0.0.1:3690')
  assert.equal(getHanzodUrl('http://127.0.0.1:4690/'), 'http://127.0.0.1:4690')
  assert.deepEqual(
    CANONICAL_NODE_RUNTIMES.map((r) => r.id),
    ['hanzo-engine', 'omlx', 'lmstudio', 'ollama', 'llamacpp'],
  )
})

test('fetchNodeStatus, runtimes, models, pulls, start/cancel pull, and load/unload work against hanzod :3690', async () => {
  const calls: Array<{ url: string; method: string; body?: string }> = []
  const mockFetch = (async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET'
    const body = typeof init?.body === 'string' ? init.body : undefined
    calls.push({ url, method, body })

    if (url.endsWith('/v1/engine/status')) {
      return jsonResponse({
        status: 'running',
        engine_running: true,
        active_runtime: 'hanzo-engine',
        default_runtime: 'hanzo-engine',
        active_model: 'zen-eco-3b-agent',
        models_available: 2,
        memory_bytes: 68_719_476_736,
        runtimes: [
          { id: 'hanzo-engine', name: 'Hanzo Engine', default: true, running: true, url: 'http://127.0.0.1:3690/v1/engine', models: ['zen-eco-3b-agent'], models_count: 2 },
          { id: 'omlx', name: 'oMLX', running: true, url: 'http://127.0.0.1:8000', models: ['qwen3-8b'], models_count: 1 },
        ],
      })
    }
    if (url.endsWith('/v1/engine/runtimes')) {
      return jsonResponse({
        default_runtime: 'hanzo-engine',
        runtimes: [
          { id: 'hanzo-engine', name: 'Hanzo Engine', default: true, running: true, url: 'http://127.0.0.1:3690/v1/engine', models: ['zen-eco-3b-agent'], models_count: 2 },
        ],
      })
    }
    if (url.endsWith('/v1/engine/models')) {
      return jsonResponse({
        object: 'list',
        data: [
          { id: 'zen-eco-3b-agent', format: 'gguf', quantization: 'Q4_K_M', size_bytes: 1_929_902_464, source: 'catalog', runtime: 'hanzo-engine', loaded: true },
          { id: 'mlx-community/Qwen3-8B-4bit', format: 'mlx', size_bytes: 4_800_000_000, source: 'huggingface', runtime: 'omlx', loaded: false },
        ],
      })
    }
    if (url.endsWith('/v1/engine/pulls') && method === 'GET') {
      return jsonResponse({
        pulls: [{ repo: 'mlx-community/Qwen3-8B-4bit', state: 'pulling', done: 1_200_000_000, total: 4_800_000_000 }],
      })
    }
    if (url.endsWith('/v1/engine/pulls') && method === 'POST') {
      return jsonResponse({ repo: 'mlx-community/Qwen3-4B-4bit', state: 'pulling', done: 0, total: 2_400_000_000 })
    }
    if (url.includes('/v1/engine/pulls/') && method === 'DELETE') {
      return jsonResponse({ ok: true })
    }
    if (url.endsWith('/v1/engine/load')) {
      return jsonResponse({ status: 'loaded', model: 'mlx-community/Qwen3-8B-4bit' })
    }
    if (url.endsWith('/v1/engine/unload')) {
      return jsonResponse({ status: 'unloaded', unloaded: true })
    }
    return jsonResponse({}, 404)
  }) as unknown as typeof fetch

  const status = await fetchNodeStatus({ fetchImpl: mockFetch })
  assert.equal(status.online, true)
  assert.equal(status.active_model, 'zen-eco-3b-agent')

  const rts = await fetchNodeRuntimes({ fetchImpl: mockFetch })
  assert.equal(rts.online, true)
  assert.equal(rts.runtimes.length, 1)

  const models = await fetchNodeModels({ fetchImpl: mockFetch })
  assert.equal(models.models.length, 2)
  assert.equal(models.models[0].store, 'hanzo')
  assert.equal(models.models[1].store, 'huggingface')

  const pulls = await fetchNodePulls({ fetchImpl: mockFetch })
  assert.equal(pulls.pulls[0].percent, 25)

  const started = await startNodePull('mlx-community/Qwen3-4B-4bit', undefined, { fetchImpl: mockFetch })
  assert.equal(started.ok, true)

  const cancelled = await cancelNodePull('mlx-community/Qwen3-8B-4bit', { fetchImpl: mockFetch })
  assert.equal(cancelled.ok, true)

  const loaded = await loadNodeModel('mlx-community/Qwen3-8B-4bit', { fetchImpl: mockFetch })
  assert.equal(loaded.ok, true)

  const unloaded = await unloadNodeModel('mlx-community/Qwen3-8B-4bit', { fetchImpl: mockFetch })
  assert.equal(unloaded.ok, true)

  assert.equal(formatBytes(4_800_000_000), '4.8 GB')
  assert.ok(calls.some((c) => c.method === 'DELETE' && c.url.includes('Qwen3-8B-4bit')))
})

test('graceful offline fallback never throws when hanzod is unreachable', async () => {
  const failFetch = (async () => {
    throw new Error('ECONNREFUSED')
  }) as unknown as typeof fetch

  const st = await fetchNodeStatus({ fetchImpl: failFetch, timeoutMs: 200 })
  assert.equal(st.online, false)
  assert.equal(st.status, 'offline')
  assert.deepEqual(st.runtimes, [])
})
