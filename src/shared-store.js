import pg from 'pg'
import { createHash } from 'node:crypto'
import { collections, validateState } from './storage.js'

// PostgreSQL storage for serverless hosting, where several short-lived instances share one database.
// Every write holds a transaction lock and starts from the latest committed data. Reads reuse an
// in-memory copy and fetch only rows changed since then. Works through a transaction-mode pooler.
const LOCK = 'SELECT pg_advisory_xact_lock(2026, 442)'
const BEGIN = `BEGIN; SET LOCAL statement_timeout = '15s'; SET LOCAL idle_in_transaction_session_timeout = '20s'; ${LOCK}`
const fields = Object.entries(collections)
const LOAD = `SELECT (SELECT value FROM mc_revision WHERE id = 1) AS revision, (SELECT data FROM mc_metadata WHERE id = 1 AND rev > $1) AS metadata, ${fields.map(([field, table]) => `(SELECT json_build_object('count', count(*), 'rows', coalesce(json_agg(json_build_array(id, position, data)) FILTER (WHERE rev > $1), '[]'::json)) FROM ${table}) AS "${field}"`).join(', ')}`
const hash = (token) => createHash('sha256').update(token).digest('hex')
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
// A connection that broke before doing any work: Neon waking a sleeping compute, restarting it, or a network blip.
const connectionErrors = new Set(['ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EPIPE', 'EAI_AGAIN', 'ENOTFOUND', '08000', '08001', '08003', '08004', '08006', '57P01', '57P02', '57P03'])
const brokenConnection = (error) => connectionErrors.has(error?.code) || /connection terminated|timeout exceeded when trying to connect|connection error|couldn't connect to compute/i.test(error?.message || '')

export async function openSharedStore(env = process.env, { attach } = {}) {
  if (!env.DATABASE_URL) throw new Error('DATABASE_URL is required. Connect a PostgreSQL database to this project, then redeploy.')
  const pool = new pg.Pool({ connectionString: env.DATABASE_URL, max: 5, idleTimeoutMillis: 5000, connectionTimeoutMillis: 10000, query_timeout: 20000 })
  pool.on('error', () => { /* A broken idle connection is replaced on the next query. */ })
  attach?.(pool)

  // Only a broken connection is retried: a transaction before it does any work, and plain queries,
  // which are reads or writes that are safe to repeat. A change is never applied twice.
  const retrying = async (attempt) => {
    for (let tries = 1; ; tries += 1) {
      try { return await attempt() } catch (error) {
        if (tries >= 3 || !brokenConnection(error)) throw error
        await delay(300 * tries)
      }
    }
  }
  const query = (text, values) => retrying(() => pool.query(text, values))
  const begin = () => retrying(async () => {
    const client = await pool.connect()
    try { await client.query(BEGIN) } catch (error) { client.release(error); throw error }
    return client
  })
  const commit = async (client) => { await client.query('COMMIT'); client.committed = true }
  const inTransaction = async (action) => {
    const client = await begin()
    let broken
    client.committed = false
    try { return await action(client) }
    catch (error) { broken = error; throw error }
    finally {
      if (!client.committed) await client.query('ROLLBACK').catch((error) => { broken = error })
      client.release(broken)
    }
  }

  const exists = await query("SELECT to_regclass('mc_login_failures') IS NOT NULL AS ready")
  if (!exists.rows[0].ready) await inTransaction(async (client) => {
    await client.query('CREATE TABLE IF NOT EXISTS mc_metadata (id integer PRIMARY KEY CHECK (id = 1), data jsonb NOT NULL)')
    await client.query('ALTER TABLE mc_metadata ADD COLUMN IF NOT EXISTS rev bigint NOT NULL DEFAULT 0')
    for (const table of Object.values(collections)) {
      await client.query(`CREATE TABLE IF NOT EXISTS ${table} (id text PRIMARY KEY, position integer NOT NULL, data jsonb NOT NULL)`)
      await client.query(`ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS rev bigint NOT NULL DEFAULT 0`)
    }
    await client.query('CREATE TABLE IF NOT EXISTS mc_revision (id integer PRIMARY KEY CHECK (id = 1), value bigint NOT NULL)')
    await client.query('INSERT INTO mc_revision VALUES (1, 0) ON CONFLICT DO NOTHING')
    await client.query('CREATE TABLE IF NOT EXISTS mc_sessions (id text PRIMARY KEY, person_id text NOT NULL, expires_at timestamptz NOT NULL)')
    await client.query('CREATE TABLE IF NOT EXISTS mc_login_failures (ip text PRIMARY KEY, count integer NOT NULL, expires_at timestamptz NOT NULL)')
    await commit(client)
  })

  // rows: collection -> Map(id -> { position, data }). Replaced, never mutated, after each change.
  let cache = { revision: -1, rows: Object.fromEntries(fields.map(([field]) => [field, new Map()])), metadata: null, state: null }
  const adopt = (next) => { if (next.revision > cache.revision) cache = next }
  const load = async (queryable) => {
    const base = cache
    let result = (await queryable.query(LOAD, [base.revision])).rows[0]
    if (Number(result.revision) === base.revision) return
    let rows
    const merge = (from) => Object.fromEntries(fields.map(([field]) => {
      const merged = new Map(from?.[field])
      for (const [id, position, data] of result[field].rows) merged.set(id, { position, data })
      return [field, merged]
    }))
    rows = merge(base.rows)
    // The merged set can only be too large, which means rows were deleted elsewhere.
    if (fields.some(([field]) => rows[field].size !== Number(result[field].count))) {
      result = (await queryable.query(LOAD, [-1])).rows[0]
      rows = merge()
    }
    const metadata = result.metadata || base.metadata
    const state = metadata && { ...metadata, ...Object.fromEntries(fields.map(([field]) => [field, [...rows[field].values()].sort((a, b) => a.position - b.position).map((row) => row.data)])) }
    if (state) validateState(state)
    adopt({ revision: Number(result.revision), rows, metadata, state })
  }
  let loading
  const ensure = async (revision) => {
    while (cache.revision < revision) {
      loading ||= load({ query }).finally(() => { loading = undefined })
      await loading
    }
  }
  await load({ query })

  let transaction
  const save = async (state) => {
    validateState(state)
    if (!transaction) throw new Error('Data can be saved only inside serial()')
    const client = transaction, base = cache, revision = base.revision + 1
    const metadata = { ...state }, rows = {}
    for (const [field, table] of fields) {
      const previous = base.rows[field], next = new Map(), changed = []
      let last = 0
      for (const entry of state[field] || []) {
        // Keep stored positions while the order is unchanged, so trimming old rows rewrites nothing.
        const old = previous.get(entry.id), position = old && old.position > last ? old.position : last + 1
        last = position
        if (next.has(entry.id)) throw new Error(`Duplicate ${field} ID`)
        next.set(entry.id, { position, data: entry })
        if (!old || old.position !== position || JSON.stringify(old.data) !== JSON.stringify(entry)) changed.push({ id: entry.id, position, data: entry })
      }
      const removed = [...previous.keys()].filter((id) => !next.has(id))
      if (removed.length) await client.query(`DELETE FROM ${table} WHERE id = ANY($1::text[])`, [removed])
      if (changed.length) await client.query(`INSERT INTO ${table} (id, position, data, rev) SELECT id, position, data, $2 FROM jsonb_to_recordset($1::jsonb) AS rows(id text, position integer, data jsonb) ON CONFLICT (id) DO UPDATE SET position = EXCLUDED.position, data = EXCLUDED.data, rev = EXCLUDED.rev`, [JSON.stringify(changed), revision])
      rows[field] = next
      delete metadata[field]
    }
    if (JSON.stringify(metadata) !== JSON.stringify(base.metadata)) await client.query('INSERT INTO mc_metadata (id, data, rev) VALUES (1, $1::jsonb, $2) ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data, rev = EXCLUDED.rev', [JSON.stringify(metadata), revision])
    await client.query('UPDATE mc_revision SET value = $1 WHERE id = 1', [revision])
    await commit(client)
    transaction = undefined
    const saved = structuredClone(state)
    for (const [field] of fields) for (const entry of saved[field] || []) rows[field].get(entry.id).data = entry
    adopt({ revision, rows, metadata: structuredClone(metadata), state: saved })
  }
  let queue = Promise.resolve()
  return {
    kind: 'shared',
    serial(action) {
      const result = queue.then(() => inTransaction(async (client) => {
        await load(client)
        transaction = client
        try { return await action() } finally { transaction = undefined }
      }))
      queue = result.catch(() => {})
      return result
    },
    read: () => structuredClone(cache.state),
    revision: () => cache.revision,
    save,
    async refresh() { await ensure(Number((await query('SELECT value FROM mc_revision WHERE id = 1')).rows[0].value)) },
    async health() { await this.refresh() },
    async close() { await queue; await pool.end() },
    sessions: {
      async get(token) {
        const row = (await query('SELECT r.value, s.person_id, s.expires_at FROM mc_revision r LEFT JOIN mc_sessions s ON s.id = $1 AND s.expires_at > now() WHERE r.id = 1', [hash(token)])).rows[0]
        await ensure(Number(row.value))
        return row.person_id ? { personId: row.person_id, expiresAt: row.expires_at.getTime() } : undefined
      },
      async create(token, { personId, expiresAt }) {
        // A retried insert of the same random token is harmless.
        await query('WITH expired AS (DELETE FROM mc_sessions WHERE expires_at <= now()) INSERT INTO mc_sessions VALUES ($1, $2, $3) ON CONFLICT (id) DO NOTHING', [hash(token), personId, new Date(expiresAt)])
      },
      async delete(token) { await query('DELETE FROM mc_sessions WHERE id = $1', [hash(token)]) },
      async deletePeople(ids) { await query('DELETE FROM mc_sessions WHERE person_id = ANY($1::text[])', [ids]) },
    },
    loginThrottle: {
      async retryAfter(ip, limit = 10) {
        const row = (await query('SELECT ceil(extract(epoch FROM expires_at - now()))::integer AS seconds FROM mc_login_failures WHERE ip = $1 AND expires_at > now() AND count >= $2', [ip, limit])).rows[0]
        return row ? Math.max(1, row.seconds) : 0
      },
      async recordFailure(ip) {
        await query(`INSERT INTO mc_login_failures AS f VALUES ($1, 1, now() + interval '15 minutes') ON CONFLICT (ip) DO UPDATE SET count = CASE WHEN f.expires_at > now() THEN f.count + 1 ELSE 1 END, expires_at = CASE WHEN f.expires_at > now() THEN f.expires_at ELSE EXCLUDED.expires_at END`, [ip])
      },
    },
  }
}
