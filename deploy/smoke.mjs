// CI only: this creates disposable accounts in an isolated deployment.
import assert from 'node:assert/strict'
import { readFile, writeFile, unlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

if (process.env.ACPC_DEPLOY_SMOKE !== '1') throw new Error('This test requires an isolated deployment and ACPC_DEPLOY_SMOKE=1')
const base = `http://127.0.0.1:${process.env.APP_PORT || '18080'}`
const savedFile = path.join(process.env.RUNNER_TEMP || tmpdir(), 'acpc-deployment-smoke.json')
let token
async function api(route, method = 'GET', body) {
  const response = await fetch(`${base}${route}`, {
    method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(10000),
  })
  assert.ok(response.ok, `${method} ${route}: HTTP ${response.status}`)
  return response.json()
}
assert.equal((await api('/api/health')).status, 'ok')
const html = await fetch(base).then((response) => response.text())
assert.match(html, /ACPC Movement Control/)
const asset = html.match(/(?:src|href)="([^" ]+\.js)"/)?.[1]
assert.ok(asset, 'Built frontend JavaScript must be served')
assert.equal((await fetch(new URL(asset, base))).status, 200)
const admin = await api('/api/login', 'POST', { role: 'admin', passcode: process.env.INITIAL_ADMIN_PASSCODE })
token = admin.token
if (process.argv[2] === 'create') {
  const initial = await api('/api/state')
  assert.equal(initial.people.length, 1, 'Fresh deployment must contain only its configured admin')
  assert.equal(initial.requests.length, 0)
  const volunteer = await api('/api/people', 'POST', { name: 'CI Volunteer', role: 'volunteer', gender: 'Male' })
  const batch = await api('/api/people/bulk', 'POST', { people: [{ name: 'CI Usher', role: 'usher', gender: 'Female' }, { name: 'CI Volunteer Two', role: 'volunteer', gender: 'Female' }] })
  assert.equal(batch.added.length, 2)
  const people = [volunteer, ...batch.added]
  people.forEach((person) => assert.match(person.passcode, /^\d{4}$/))
  assert.equal(new Set([process.env.INITIAL_ADMIN_PASSCODE, ...people.map((person) => person.passcode)]).size, 4)
  await writeFile(savedFile, JSON.stringify(people), { mode: 0o600 })
  console.log('PASS built frontend, fresh admin and unique generated passcodes for single/bulk creation')
} else if (process.argv[2] === 'verify') {
  const people = JSON.parse(await readFile(savedFile, 'utf8'))
  const state = await api('/api/state')
  assert.equal(state.people.length, people.length + 1)
  for (const person of people) {
    assert.ok(state.people.some((entry) => entry.id === person.id))
    const signedIn = await api('/api/login', 'POST', { role: person.role, passcode: person.passcode })
    assert.equal(signedIn.person.id, person.id)
  }
  await unlink(savedFile)
  console.log('PASS users and passcodes survive container replacement')
} else throw new Error('Use create or verify')
