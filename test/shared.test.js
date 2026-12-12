import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { randomBytes } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import pg from 'pg'
import { openSharedStore } from '../src/shared-store.js'

const skip = !process.env.TEST_DATABASE_URL
async function database(t) {
  const admin = new pg.Client({ connectionString: process.env.TEST_DATABASE_URL }); await admin.connect()
  const name = `acpc_test_${randomBytes(8).toString('hex')}`
  await admin.query(`CREATE DATABASE ${name}`)
  t.after(async () => { await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`); await admin.end() })
  const url = new URL(process.env.TEST_DATABASE_URL); url.pathname = `/${name}`
  return url.href
}
async function instance(t, url) {
  const child = spawn(process.execPath, [fileURLToPath(new URL('../src/server.js', import.meta.url))], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, NODE_ENV: 'production', SHARED_STORE: '1', DATABASE_URL: url, PGHOST: '', PORT: '0', TRUST_PROXY: '1', INITIAL_ADMIN_NAME: 'Admin', INITIAL_ADMIN_PASSCODE: '9357' } })
  const stop = async () => { if (child.exitCode === null && child.signalCode === null) { const exited = once(child, 'exit'); child.kill(); await exited } }
  t.after(stop)
  const base = await new Promise((resolve, reject) => {
    let errors = ''; child.stderr.on('data', (chunk) => { errors += chunk })
    child.stdout.on('data', (chunk) => { const found = chunk.toString().match(/localhost:(\d+)/); if (found) resolve(`http://127.0.0.1:${found[1]}`) })
    child.once('exit', () => reject(new Error(errors)))
  })
  const api = async (path, { method = 'GET', token, body, ip = '10.0.0.1' } = {}) => {
    const response = await fetch(`${base}/api${path}`, { method, headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': ip, ...(token ? { Authorization: `Bearer ${token}` } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) })
    return { status: response.status, body: await response.json() }
  }
  return { api, stop }
}

test('several instances share one database without losing writes, sessions or login limits', { skip }, async (t) => {
  const url = await database(t)
  const [a, b] = await Promise.all([instance(t, url), instance(t, url)])
  const login = (target, role, passcode, ip) => target.api('/login', { method: 'POST', body: { role, passcode }, ip })
  const token = (await login(a, 'admin', '9357')).body.token
  assert.equal((await b.api('/state', { token })).body.people.length, 1, 'Simultaneous first starts create one admin')

  const added = await Promise.all(Array.from({ length: 40 }, (_, i) => (i % 2 ? a : b).api('/people', { method: 'POST', token, body: { name: `Person ${i}`, role: i < 4 ? 'usher' : 'volunteer', gender: i % 2 ? 'Male' : 'Female' } })))
  assert.ok(added.every((result) => result.status === 201))
  assert.equal(new Set(added.map((result) => result.body.passcode)).size, 40)
  for (const target of [a, b]) assert.equal((await target.api('/state', { token })).body.people.length, 41)

  const usher = (await login(b, 'usher', added[0].body.passcode)).body.token
  const created = await Promise.all(Array.from({ length: 20 }, (_, i) => (i % 2 ? a : b).api('/requests', { method: 'POST', token: usher, body: { team: String(i), gender: 'Male', need: 'Bathroom' } })))
  const assigned = created.filter((result) => result.body.volunteerId)
  assert.equal(assigned.length, 18); assert.equal(new Set(assigned.map((result) => result.body.volunteerId)).size, 18, 'One request per volunteer, from the latest data on every instance')
  const request = assigned[0].body, volunteer = added.find((result) => result.body.id === request.volunteerId).body
  const mc = (await login(a, 'volunteer', volunteer.passcode)).body.token
  assert.equal((await b.api('/state', { token: mc })).body.notifications.filter((n) => n.requestId === request.id).length, 1)
  const picked = await Promise.all([a, b].map((target) => target.api(`/requests/${request.id}`, { method: 'PATCH', token: mc, body: { status: 'picked_up' } })))
  assert.deepEqual(picked.map((result) => result.status).sort(), [200, 409], 'A double tap is applied once')
  assert.equal((await b.api(`/requests/${request.id}`, { method: 'PATCH', token: mc, body: { status: 'done' } })).status, 200)
  assert.equal((await a.api('/state', { token: usher })).body.requests.find((r) => r.id === request.id).status, 'done')

  assert.equal((await a.api(`/people/${volunteer.id}`, { method: 'DELETE', token })).status, 200)
  assert.equal((await b.api('/state', { token: mc })).status, 401)
  assert.equal((await b.api('/logout', { method: 'POST', token: usher, body: {} })).status, 200)
  assert.equal((await a.api('/state', { token: usher })).status, 401)

  for (let i = 0; i < 10; i += 1) assert.equal((await login(i % 2 ? a : b, 'admin', '0000', '10.0.0.9')).status, 401)
  for (const target of [a, b]) assert.equal((await login(target, 'admin', '9357', '10.0.0.9')).status, 429)
  assert.equal((await login(a, 'admin', '9357')).status, 200)

  await Promise.all([a.stop(), b.stop()])
  const c = await instance(t, url)
  const state = (await c.api('/state', { token })).body
  assert.equal(state.people.length, 40); assert.equal(state.requests.length, 20)
})

test('shared store applies remote deletions, keeps order and rolls back failed writes', { skip }, async (t) => {
  const url = await database(t)
  const a = await openSharedStore({ DATABASE_URL: url }), b = await openSharedStore({ DATABASE_URL: url })
  t.after(() => Promise.all([a.close(), b.close()]))
  const change = (store, action) => store.serial(async () => { const db = store.read() || { people: [], requests: [], notifications: [] }; action(db); await store.save(db) })
  const ids = async (store) => { await store.refresh(); return store.read().notifications.map((n) => n.id) }
  await change(a, (db) => { db.notifications = ['1', '2', '3', '4'].map((id) => ({ id })) })
  assert.deepEqual(await ids(b), ['1', '2', '3', '4'])
  // Same number of rows afterwards, so the deletion is only visible in the merged set.
  await change(b, (db) => { db.notifications = [...db.notifications.slice(1), { id: '5' }] })
  assert.deepEqual(await ids(a), ['2', '3', '4', '5'])
  await change(a, (db) => { db.notifications.reverse() })
  assert.deepEqual(await ids(b), ['5', '4', '3', '2'])
  await assert.rejects(change(b, (db) => { db.notifications.push({ id: '6' }, { id: '6' }) }), /Duplicate/)
  await assert.rejects(a.save(a.read()), /inside serial/)
  await change(a, (db) => { db.emergency = true })
  assert.deepEqual(await ids(b), ['5', '4', '3', '2']); assert.equal(b.read().emergency, true)
})

test('a connection that breaks before any work is retried, and other errors are not', { skip }, async (t) => {
  const url = await database(t)
  const store = await openSharedStore({ DATABASE_URL: url })
  t.after(() => store.close())
  await store.serial(async () => store.save({ people: [], requests: [], emergency: false, events: [] }))
  const { connect, query } = pg.Pool.prototype
  const connectFailures = [], queryFailures = []
  let connects = 0
  pg.Pool.prototype.connect = function (callback) {
    if (callback) return connect.call(this, callback)
    connects += 1
    return connectFailures.length ? Promise.reject(connectFailures.shift()) : connect.call(this)
  }
  pg.Pool.prototype.query = function (...args) { return queryFailures.length ? Promise.reject(queryFailures.shift()) : query.apply(this, args) }
  try {
    connectFailures.push(new Error('Connection terminated unexpectedly'))
    await store.serial(async () => { const db = store.read(); db.emergency = true; await store.save(db) })
    assert.equal(connects, 2); assert.equal(store.read().emergency, true)
    connectFailures.push(Object.assign(new Error('permission denied'), { code: '42501' }))
    await assert.rejects(store.serial(async () => {}), { code: '42501' })
    assert.equal(connects, 3, 'Only a broken connection is retried')
    queryFailures.push(Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }))
    await store.refresh()
    assert.equal(queryFailures.length, 0)
  } finally { Object.assign(pg.Pool.prototype, { connect, query }) }
})
