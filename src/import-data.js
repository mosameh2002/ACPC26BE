import fs from 'node:fs/promises'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { openStore, validateState } from './storage.js'

export async function importData(filename, env = process.env) {
  if (!env.DATABASE_URL && !env.PGHOST) throw new Error('Import requires a PostgreSQL connection (DATABASE_URL or PGHOST).')
  if (!filename) throw new Error('Usage: node src/import-data.js /path/to/data.json')
  const data = validateState(JSON.parse(await fs.readFile(filename, 'utf8')))
  if (!data.people.some((p) => p.role === 'admin')) throw new Error('The source must contain an admin.')
  const codes = new Set()
  for (const p of data.people) {
    if (!['admin', 'usher', 'volunteer'].includes(p.role) || typeof p.name !== 'string' || !p.name.trim() || !String(p.passcode || '').trim()) throw new Error('Every person must have a name, supported role and passcode.')
    const key = `${p.role}:${p.passcode}`
    if (codes.has(key)) throw new Error('Duplicate passcodes within a role must be resolved before import.')
    codes.add(key)
  }
  const store = await openStore(env)
  try {
    if (store.read()) throw new Error('Import refused: the target database is already initialized. Existing data was not changed. Use a new empty database.')
    await store.save(data)
    return { people: data.people.length, requests: data.requests.length }
  } finally { await store.close() }
}
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try { const result = await importData(process.argv[2]); console.log(`Imported ${result.people} people and ${result.requests} requests. Existing IDs and passcodes were preserved.`) }
  catch (error) { console.error(`Import failed: ${error.message}`); process.exitCode = 1 }
}
