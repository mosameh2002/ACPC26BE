import fs from 'node:fs'
import pg from 'pg'
import { resolveDataFile } from './config.js'

export const collections = {
  people: 'mc_people', requests: 'mc_requests', notifications: 'mc_notifications',
  subscriptions: 'mc_push_subscriptions', outbox: 'mc_push_outbox',
}
export function validateState(state) {
  if (!state || !Array.isArray(state.people) || !Array.isArray(state.requests)) throw new Error('Invalid database: people and requests are required')
  for (const field of ['people', 'requests']) {
    const ids = state[field].map((entry) => entry.id)
    if (ids.some((id) => typeof id !== 'string' || !id) || new Set(ids).size !== ids.length) throw new Error(`Invalid or duplicate ${field} IDs`)
  }
  return state
}
export async function openStore(env = process.env) {
  let queue = Promise.resolve()
  const serial = (action) => {
    const result = queue.then(action)
    queue = result.catch(() => {})
    return result
  }
  if (!env.DATABASE_URL && !env.PGHOST) {
    const dataFile = resolveDataFile(env)
    return {
      kind: 'json', serial,
      read: () => validateState(JSON.parse(fs.readFileSync(dataFile, 'utf8'))),
      async save(state) {
        validateState(state)
        const temporary = `${dataFile}.${process.pid}.tmp`
        try { fs.writeFileSync(temporary, JSON.stringify(state, null, 2), { mode: 0o600 }); fs.renameSync(temporary, dataFile) }
        finally { if (fs.existsSync(temporary)) fs.unlinkSync(temporary) }
      },
      async health() { fs.accessSync(dataFile, fs.constants.R_OK | fs.constants.W_OK) },
      async close() { await queue },
    }
  }
  const connection = env.DATABASE_URL ? { connectionString: env.DATABASE_URL } : { host: env.PGHOST, port: Number(env.PGPORT || 5432), database: env.PGDATABASE, user: env.PGUSER, password: env.PGPASSWORD }
  const client = new pg.Client({ ...connection, connectionTimeoutMillis: 10000, statement_timeout: 15000 })
  let disconnected = false
  let revision = 0
  client.on('error', () => { disconnected = true })
  await client.connect()
  try {
    // One application owns this database at a time; fail instead of losing concurrent writes.
    const lock = await client.query('SELECT pg_try_advisory_lock(2026, 441) AS acquired')
    if (!lock.rows[0].acquired) throw new Error('This database already has a running Movement Control instance. Stop it before starting another.')
    await client.query('CREATE TABLE IF NOT EXISTS mc_metadata (id integer PRIMARY KEY CHECK (id = 1), data jsonb NOT NULL)')
    for (const table of Object.values(collections)) await client.query(`CREATE TABLE IF NOT EXISTS ${table} (id text PRIMARY KEY, position integer NOT NULL, data jsonb NOT NULL)`)
    await client.query("CREATE INDEX IF NOT EXISTS mc_notifications_recipient ON mc_notifications ((data->>'personId'))")
    await client.query("CREATE INDEX IF NOT EXISTS mc_requests_assignee ON mc_requests ((data->>'volunteerId'))")
    const meta = await client.query('SELECT data FROM mc_metadata WHERE id = 1')
    let current = meta.rows[0]?.data || null
    if (current) {
      for (const [field, table] of Object.entries(collections)) current[field] = (await client.query(`SELECT data FROM ${table} ORDER BY position`)).rows.map((row) => row.data)
      validateState(current)
    }
    return {
      kind: 'postgres', serial,
      // Changes after each save, so readers can reuse one snapshot until then.
      revision() { if (disconnected) throw new Error('Database connection is unavailable'); return revision },
      read() { if (disconnected) throw new Error('Database connection is unavailable'); return structuredClone(current) },
      async save(state) {
        validateState(state)
        if (disconnected) throw new Error('Database connection is unavailable')
        await client.query('BEGIN')
        try {
          const metadata = { ...state }
          for (const [field, table] of Object.entries(collections)) {
            const entries = state[field] || []
            const previous = new Map((current?.[field] || []).map((entry, index) => [entry.id, { entry, position: index + 1 }]))
            const ids = new Set(entries.map((entry) => entry.id))
            const removed = [...previous.keys()].filter((id) => !ids.has(id))
            if (removed.length) await client.query(`DELETE FROM ${table} WHERE id = ANY($1::text[])`, [removed])
            const changed = entries.flatMap((entry, index) => {
              const old = previous.get(entry.id)
              return !old || old.position !== index + 1 || JSON.stringify(old.entry) !== JSON.stringify(entry) ? [{ id: entry.id, position: index + 1, data: entry }] : []
            })
            if (changed.length) await client.query(`INSERT INTO ${table} (id, position, data) SELECT id, position, data FROM jsonb_to_recordset($1::jsonb) AS rows(id text, position integer, data jsonb) ON CONFLICT (id) DO UPDATE SET position = EXCLUDED.position, data = EXCLUDED.data`, [JSON.stringify(changed)])
            delete metadata[field]
          }
          await client.query('INSERT INTO mc_metadata (id, data) VALUES (1, $1::jsonb) ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data', [JSON.stringify(metadata)])
          await client.query('COMMIT')
          current = structuredClone(state)
          revision += 1
        } catch (error) { await client.query('ROLLBACK').catch(() => {}); throw error }
      },
      async health() { if (disconnected) throw new Error('Database connection is unavailable'); await client.query('SELECT 1') },
      async close() { await queue; await client.end() },
    }
  } catch (error) { await client.end(); throw error }
}
