import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { randomUUID } from 'node:crypto'
import { resolveDataFile } from './config.js'

function validateExisting(dataFile) {
  let db
  try { db = JSON.parse(fs.readFileSync(dataFile, 'utf8')) }
  catch (error) {
    if (error.code === 'ENOENT') return false
    throw new Error(`Cannot read the existing database at ${dataFile}: ${error.code || 'invalid JSON'}. The file was not changed.`)
  }
  if (!db || !Array.isArray(db.people) || !Array.isArray(db.requests)) {
    throw new Error(`Invalid database at ${dataFile}: people and requests must be arrays. The file was not changed.`)
  }
  return true
}

export function initializeDatabase(env = process.env) {
  const dataFile = resolveDataFile(env)
  if (validateExisting(dataFile)) return { dataFile, created: false }
  const db = createInitialState(env)
  fs.mkdirSync(path.dirname(dataFile), { recursive: true })
  try { fs.writeFileSync(dataFile, JSON.stringify(db, null, 2), { flag: 'wx', mode: 0o600 }) }
  catch (error) {
    if (error.code === 'EEXIST' && validateExisting(dataFile)) return { dataFile, created: false }
    throw new Error(`Cannot create the database at ${dataFile}: ${error.code || 'write failed'}. Check the data volume permissions.`)
  }
  return { dataFile, created: true }
}

export function createInitialState(env = process.env) {
  const name = env.INITIAL_ADMIN_NAME?.trim()
  const passcode = env.INITIAL_ADMIN_PASSCODE
  if (!name || name.length > 100) throw new Error('INITIAL_ADMIN_NAME is required (1–100 characters) when creating a new database.')
  if (typeof passcode !== 'string' || !/^\d{4}$/.test(passcode)) {
    throw new Error('INITIAL_ADMIN_PASSCODE must contain exactly four digits when creating a new database.')
  }
  return {
    people: [{ id: randomUUID(), name, role: 'admin', gender: '', passcode, available: true }],
    requests: [],
    emergency: false,
    events: [{ type: 'database_initialized', at: new Date().toISOString(), by: 'System' }],
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    const result = initializeDatabase()
    console.log(`${result.created ? 'Created' : 'Using existing'} database: ${result.dataFile}`)
  } catch (error) {
    console.error(`Database initialization failed: ${error.message}`)
    process.exitCode = 1
  }
}
