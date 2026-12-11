import test from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import pg from 'pg'
import { openStore } from '../src/storage.js'
import { importData } from '../src/import-data.js'

test('PostgreSQL import, exclusive writer, concurrent changes, transaction rollback and restart persistence', { skip: !process.env.TEST_DATABASE_URL }, async () => {
  const admin = new pg.Client({ connectionString: process.env.TEST_DATABASE_URL }); await admin.connect()
  const name = `acpc_test_${randomBytes(8).toString('hex')}`
  const url = new URL(process.env.TEST_DATABASE_URL); url.pathname = `/${name}`
  const env = { DATABASE_URL: url.href }
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'acpc-pg-test-'))
  let store
  try {
    await admin.query(`CREATE DATABASE ${name}`)
    const original = { people: [{ id: 'a', name: 'Existing Admin', role: 'admin', passcode: '3404' }, { id: 'v', name: 'Existing MC', role: 'volunteer', passcode: '2613' }], requests: [{ id: 'r', need: 'Wudhu', status: 'pending' }], emergency: false }
    const filename = path.join(directory, 'data.json'); await fs.writeFile(filename, JSON.stringify(original))
    assert.deepEqual(await importData(filename, env), { people: 2, requests: 1 })
    await assert.rejects(importData(filename, env), /already initialized/)
    store = await openStore(env); assert.equal(store.read().people[1].passcode, '2613')
    await assert.rejects(openStore(env), /already has a running/)
    await Promise.all(Array.from({ length: 8 }, (_, i) => store.serial(async () => { const db = store.read(); db.people.push({ id: `new${i}`, name: `Test ${i}` }); await store.save(db) })))
    const before = store.read(); assert.equal(before.people.length, 10)
    const invalid = structuredClone(before); invalid.people.pop(); invalid.notifications = [{ id: 'same' }, { id: 'same' }]
    const revision = store.revision(); await assert.rejects(store.save(invalid)); assert.equal(store.revision(), revision)
    assert.deepEqual(store.read(), before); await store.save(before); assert.notEqual(store.revision(), revision)
    await store.close(); store = await openStore(env)
    assert.equal(store.read().people.length, 10); assert.equal(store.read().people[0].passcode, '3404')
    assert.equal(store.read().requests[0].need, 'Wudhu'); await store.health()
    assert.equal(await fs.readFile(filename, 'utf8'), JSON.stringify(original))
  } finally {
    await store?.close(); await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`); await admin.end()
    assert.equal(path.dirname(path.resolve(directory)), path.resolve(os.tmpdir()))
    assert.ok(path.basename(directory).startsWith('acpc-pg-test-')); await fs.rm(directory, { recursive: true, force: true })
  }
})
