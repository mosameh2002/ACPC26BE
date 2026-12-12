import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createECDH, randomBytes, randomUUID } from 'node:crypto'

const serverFile = fileURLToPath(new URL('../src/server.js', import.meta.url))
const seed = () => ({
  people: [
    { id: 'admin', name: 'Test Admin', role: 'admin', gender: 'Male', passcode: 'admin-test', available: true },
    { id: 'usher', name: 'Test Usher', role: 'usher', gender: 'Male', passcode: 'usher-test', available: true },
    { id: 'usher2', name: 'Second Usher', role: 'usher', gender: 'Female', passcode: 'usher2-test', available: true },
    { id: 'male1', name: 'First Volunteer', role: 'volunteer', gender: 'Male', passcode: 'male1-test', available: true },
    { id: 'male2', name: 'Second Volunteer', role: 'volunteer', gender: 'Male', passcode: 'male2-test', available: true },
    { id: 'female1', name: 'Third Volunteer', role: 'volunteer', gender: 'Female', passcode: 'female1-test', available: true },
  ],
  requests: [], emergency: false, events: [],
})

async function fixture(t, data = seed(), entrypoint = serverFile, environment = {}) {
  const temporaryRoot = path.resolve(os.tmpdir())
  const directory = await fs.mkdtemp(path.join(temporaryRoot, 'acpc-backend-test-'))
  const dataFile = path.join(directory, 'data.json')
  if (data) await fs.writeFile(dataFile, JSON.stringify(data))
  let child
  const stop = async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit')
      child.kill()
      await exited
    }
  }
  t.after(async () => {
    await stop()
    const target = path.resolve(directory)
    assert.equal(path.dirname(target), temporaryRoot)
    assert.ok(path.basename(target).startsWith('acpc-backend-test-'))
    await fs.rm(target, { recursive: true, force: true })
  })
  const start = () => {
    child = spawn(process.execPath, [entrypoint], {
      cwd: directory, windowsHide: true,
      env: { ...process.env, NODE_ENV: 'test', DATABASE_URL: '', PGHOST: '', PORT: '0', DATA_FILE: dataFile, TRUST_PROXY: '0', ...environment },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    return new Promise((resolve, reject) => {
      let output = ''
      let errors = ''
      const timer = setTimeout(() => reject(new Error(`Backend startup timed out: ${errors}`)), 10000)
      child.stdout.on('data', (chunk) => {
        output += chunk.toString()
        const match = output.match(/http:\/\/localhost:(\d+)/)
        if (match) { clearTimeout(timer); resolve(`http://127.0.0.1:${match[1]}`) }
      })
      child.stderr.on('data', (chunk) => { errors += chunk.toString() })
      child.once('error', (error) => { clearTimeout(timer); reject(error) })
      child.once('exit', (code) => { clearTimeout(timer); reject(new Error(`Backend exited (${code}): ${errors}`)) })
    })
  }
  let base = await start()
  const request = async (url, { method = 'GET', token, body, rawBody, headers = {} } = {}) => {
    const response = await fetch(`${base}/api${url}`, {
      method,
      headers: { ...headers, ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body !== undefined || rawBody !== undefined ? { 'Content-Type': 'application/json' } : {}) },
      body: rawBody ?? (body === undefined ? undefined : JSON.stringify(body)),
    })
    return { status: response.status, body: await response.json(), headers: response.headers }
  }
  const login = async (id) => {
    const person = data.people.find((entry) => entry.id === id)
    const result = await request('/login', { method: 'POST', body: { role: person.role, passcode: person.passcode } })
    assert.equal(result.status, 200)
    assert.equal('passcode' in result.body.person, false)
    return result.body.token
  }
  const create = async (token, overrides = {}) => {
    const result = await request('/requests', { method: 'POST', token, body: { team: 'Team 12', gender: 'Male', need: 'Bathroom', ...overrides } })
    assert.equal(result.status, 201)
    return result.body
  }
  return { base, request, login, create, restart: async () => { await stop(); base = await start() }, readData: async () => JSON.parse(await fs.readFile(dataFile, 'utf8')) }
}

test('inboxes isolate recipients, mark only owned items, persist reads and expose no push secrets', async (t) => {
  const { request, login, create, restart } = await fixture(t)
  let admin = await login('admin'), usher = await login('usher'), mc = await login('male1')
  const other = await login('usher2')
  assert.equal((await request('/notifications/config')).status, 401)
  const config = await request('/notifications/config', { token: mc }); assert.equal(config.body.enabled, true)
  assert.equal('privateKey' in config.body, false)
  assert.equal((await request('/notifications/subscribe', { method: 'POST', token: mc, body: { subscription: { endpoint: 'https://127.0.0.1/' } } })).status, 400)
  await create(usher)
  const inbox = (await request('/state', { token: mc })).body
  assert.equal(inbox.notifications.length, 1); assert.equal(inbox.unreadNotificationCount, 1)
  assert.equal(inbox.notifications[0].kind, 'assignment')
  for (const field of ['pushKeys', 'subscriptions', 'outbox']) assert.equal(field in inbox, false)
  assert.equal((await request('/state', { token: other })).body.notifications.length, 0)
  const id = inbox.notifications[0].id
  assert.equal((await request('/notifications/read', { method: 'POST', token: other, body: { ids: [id] } })).body.updated, 0)
  assert.equal((await request('/notifications/read', { method: 'POST', token: mc, body: { ids: [id] } })).body.updated, 1)
  await request('/emergency', { method: 'POST', token: admin, body: { active: true } })
  await restart(); mc = await login('male1'); usher = await login('usher'); admin = await login('admin')
  const later = (await request('/state', { token: mc })).body
  assert.equal(later.notifications.length, 2); assert.equal(later.unreadNotificationCount, 1)
  assert.equal((await request('/notifications/config', { token: mc })).body.publicKey, config.body.publicKey)
  await request('/notifications/read', { method: 'POST', token: mc, body: { all: true } })
  assert.equal((await request('/state', { token: mc })).body.unreadNotificationCount, 0)
  assert.equal((await request('/state', { token: usher })).body.unreadNotificationCount, 1)
  assert.equal((await request('/state', { token: admin })).body.notifications.filter((n) => n.kind === 'emergency').length, 0)
})

test('device subscriptions bind to one account and logout removes only that account on that device', async (t) => {
  const { request, login, readData } = await fixture(t)
  const first = await login('male1'), second = await login('male2')
  const key = createECDH('prime256v1'); key.generateKeys()
  const subscription = { endpoint: 'https://fcm.googleapis.com/fcm/send/test-device', keys: { p256dh: key.getPublicKey().toString('base64url'), auth: randomBytes(16).toString('base64url') } }
  for (const token of [first, second]) assert.equal((await request('/notifications/subscribe', { method: 'POST', token, body: { subscription } })).status, 200)
  assert.equal((await readData()).subscriptions.length, 1)
  assert.equal((await readData()).subscriptions[0].personId, 'male2')
  await request('/logout', { method: 'POST', token: first, body: { pushEndpoint: subscription.endpoint } })
  assert.equal((await readData()).subscriptions.length, 1)
  await request('/logout', { method: 'POST', token: second, body: { pushEndpoint: subscription.endpoint } })
  assert.equal((await readData()).subscriptions.length, 0)
})

test('sessions authenticate all data operations and never expose stored passcodes', async (t) => {
  const { request, login } = await fixture(t)
  assert.equal((await request('/health')).status, 200)
  assert.equal((await request('/state')).status, 401)
  assert.equal((await request('/requests', { method: 'POST', body: {} })).status, 401)
  assert.equal((await request('/login', { method: 'POST', body: { role: 'admin', passcode: 'wrong' } })).status, 401)
  assert.equal((await request('/login', { method: 'POST', body: { role: 'other', passcode: 'wrong' } })).status, 400)
  const token = await login('admin')
  const state = await request('/state', { token })
  assert.equal(state.status, 200)
  assert.equal(state.headers.get('cache-control'), 'no-store')
  assert.ok(state.body.people.every((person) => !('passcode' in person)))
  const usher = await login('usher')
  assert.equal((await request('/people', { method: 'POST', token: usher, body: {} })).status, 403)
  assert.equal((await request('/emergency', { method: 'POST', token: usher, body: { active: true } })).status, 403)
  assert.equal((await request('/logout', { method: 'POST', token })).status, 200)
  assert.equal((await request('/state', { token })).status, 401)
})

test('production rejects repeated failed logins despite forged forwarding headers and successful intervening logins', async (t) => {
  const { request, login } = await fixture(t, seed(), serverFile, { NODE_ENV: 'production' })
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const result = await request('/login', {
      method: 'POST', body: { role: 'admin', passcode: 'wrong' }, headers: { 'X-Forwarded-For': `192.0.2.${attempt + 1}` },
    })
    assert.equal(result.status, 401)
    if (attempt === 3) await login('usher')
  }
  const blocked = await request('/login', {
    method: 'POST', body: { role: 'admin', passcode: 'admin-test' }, headers: { 'X-Forwarded-For': '198.51.100.200' },
  })
  assert.equal(blocked.status, 429)
  assert.ok(Number(blocked.headers.get('retry-after')) > 0)
  assert.ok(Number(blocked.headers.get('retry-after')) <= 900)
  assert.equal((await request('/health')).status, 200)
})

test('explicit trusted proxy separates client failure limits and uses only the nearest forwarded address', async (t) => {
  const { request } = await fixture(t, seed(), serverFile, { NODE_ENV: 'production', TRUST_PROXY: '1' })
  for (let i = 0; i < 10; i += 1) {
    const attempt = await request('/login', { method: 'POST', body: { role: 'admin', passcode: 'wrong' }, headers: { 'X-Forwarded-For': `198.51.100.${i}, 192.0.2.1` } })
    assert.equal(attempt.status, 401)
  }
  const blocked = await request('/login', { method: 'POST', body: { role: 'admin', passcode: 'admin-test' }, headers: { 'X-Forwarded-For': '198.51.100.99, 192.0.2.1' } })
  assert.equal(blocked.status, 429)
  const other = await request('/login', { method: 'POST', body: { role: 'admin', passcode: 'admin-test' }, headers: { 'X-Forwarded-For': '192.0.2.2' } })
  assert.equal(other.status, 200)
})

test('production entry bootstraps fresh data and preserves accounts and passcodes across restart', async (t) => {
  const entrypoint = fileURLToPath(new URL('../src/start.js', import.meta.url))
  const { request, restart, readData } = await fixture(t, null, entrypoint, {
    NODE_ENV: 'production', INITIAL_ADMIN_NAME: 'Production Admin', INITIAL_ADMIN_PASSCODE: '0042', HOST: '127.0.0.1',
  })
  const signIn = async (role, passcode) => {
    const result = await request('/login', { method: 'POST', body: { role, passcode } })
    assert.equal(result.status, 200)
    return result.body.token
  }
  const admin = await signIn('admin', '0042')
  const initial = await request('/state', { token: admin })
  assert.equal(initial.body.people.length, 1)
  assert.deepEqual(initial.body.requests, [])
  const added = await request('/people', { method: 'POST', token: admin, body: { name: 'Contest Volunteer', role: 'volunteer', gender: 'Male' } })
  assert.equal(added.status, 201)
  const stored = await readData()
  await restart()
  assert.deepEqual(await readData(), stored)
  await signIn('admin', '0042')
  await signIn('volunteer', added.body.passcode)
  assert.equal((await request('/state', { token: admin })).status, 401)
})

test('movement lifecycle balances matching volunteers and persists authorized transitions', async (t) => {
  const { request, login, create, readData } = await fixture(t)
  const usher = await login('usher')
  const volunteer1 = await login('male1')
  const volunteer2 = await login('male2')
  const admin = await login('admin')
  const first = await create(usher, { createdBy: 'Spoofed name' })
  const second = await create(usher)
  const third = await create(usher)
  const female = await create(usher, { gender: 'Female' })
  assert.equal(first.volunteerId, 'male1')
  assert.equal(second.volunteerId, 'male2')
  assert.equal(third.status, 'pending', 'Each volunteer takes one request unless an admin raises the capacity')
  assert.equal(female.volunteerId, 'female1')
  assert.equal(first.createdById, 'usher')
  assert.equal(first.events[0].by, 'Test Usher')
  const update = (token, status) => request(`/requests/${first.id}`, { method: 'PATCH', token, body: { status } })
  assert.equal((await update(volunteer1, 'done')).status, 409)
  assert.equal((await update(volunteer2, 'picked_up')).status, 403)
  assert.equal((await update(usher, 'picked_up')).status, 403)
  const picked = await update(volunteer1, 'picked_up')
  assert.equal(picked.status, 200)
  assert.equal(picked.body.status, 'picked_up')
  assert.ok(picked.body.pickedAt)
  const completed = await update(volunteer1, 'done')
  assert.equal(completed.status, 200)
  assert.ok(completed.body.doneAt)
  assert.equal((await update(admin, 'cancelled')).status, 409)
  const db = await readData()
  assert.equal(db.requests.find((item) => item.id === first.id).status, 'done')
  assert.equal(db.requests.find((item) => item.id === third.id).volunteerId, 'male1', 'Finishing a request hands the oldest waiting one to the freed volunteer')
  const fourth = await create(usher), fifth = await create(usher)
  assert.equal(fourth.status, 'pending')
  const capacity = (token, value, id = 'male2') => request(`/people/${id}`, { method: 'PATCH', token, body: { capacity: value } })
  for (const value of [0, 11, 1.5, '2', null]) assert.equal((await capacity(admin, value)).status, 400)
  assert.equal((await capacity(volunteer2, 3)).status, 403)
  assert.equal((await capacity(admin, 2, 'usher')).status, 400)
  const raised = await capacity(admin, 2)
  assert.equal(raised.status, 200); assert.equal(raised.body.capacity, 2)
  const after = await readData()
  assert.equal(after.requests.find((item) => item.id === fourth.id).volunteerId, 'male2')
  assert.equal(after.requests.find((item) => item.id === fifth.id).status, 'pending')
  assert.equal(after.people.find((person) => person.id === 'male2').capacity, 2)
  const state = await request('/state', { token: admin })
  assert.equal(state.body.people.find((person) => person.id === 'male1').capacity, 1)
  assert.equal('capacity' in state.body.people.find((person) => person.id === 'usher'), false)
  const code = await request('/people/male1/passcode', { token: admin })
  assert.deepEqual(code.body, { id: 'male1', passcode: 'male1-test' })
  assert.equal((await request('/people/male1/passcode', { token: usher })).status, 403)
  assert.equal((await request('/people/nobody/passcode', { token: admin })).status, 404)
  assert.equal(JSON.stringify(state.body).includes('male1-test'), false)
  assert.equal(db.people.find((person) => person.id === 'admin').passcode, 'admin-test')
})

test('state isolates ushers and volunteers while preserving visibility of legacy requests', async (t) => {
  const data = seed()
  data.requests.push({ id: 'legacy', team: 'Old team', gender: 'Male', need: 'Prayer', status: 'done', createdAt: '2026-01-01T00:00:00.000Z', events: [] })
  const { request, login, create } = await fixture(t, data)
  const admin = await login('admin')
  const usher = await login('usher')
  const otherUsher = await login('usher2')
  const volunteer = await login('male1')
  const first = await create(usher)
  const second = await create(otherUsher)
  const read = async (token) => (await request('/state', { token })).body
  assert.deepEqual((await read(usher)).requests.map((item) => item.id), ['legacy', first.id])
  assert.deepEqual((await read(otherUsher)).requests.map((item) => item.id), ['legacy', second.id])
  assert.deepEqual((await read(volunteer)).requests.map((item) => item.id), [first.id])
  assert.equal((await read(admin)).requests.length, 3)
  assert.equal((await request('/emergency', { method: 'POST', token: admin, body: { active: true } })).status, 200)
  assert.equal((await read(volunteer)).emergency, true)
  assert.equal((await request('/emergency', { method: 'POST', token: admin, body: { active: 'false' } })).status, 400)
})

test('assignment validation rejects wrong gender, unavailability, and edits after pickup', async (t) => {
  const { request, login, create } = await fixture(t)
  const admin = await login('admin')
  const volunteer = await login('male1')
  const first = await create(admin)
  const assign = (volunteerId, token = admin) => request(`/requests/${first.id}`, { method: 'PATCH', token, body: { volunteerId } })
  assert.equal((await assign('female1')).status, 400)
  assert.equal((await assign('usher')).status, 400)
  assert.equal((await assign('male2', volunteer)).status, 403)
  assert.equal((await request('/people/male2', { method: 'PATCH', token: admin, body: { available: false } })).status, 200)
  assert.equal((await assign('male2')).status, 409)
  assert.equal((await assign(null)).body.status, 'pending')
  assert.equal((await request(`/requests/${first.id}`, { method: 'PATCH', token: admin, body: { status: 'picked_up' } })).status, 409)
  assert.equal((await assign('male1')).body.status, 'assigned')
  assert.equal((await request(`/requests/${first.id}`, { method: 'PATCH', token: volunteer, body: { status: 'picked_up' } })).status, 200)
  assert.equal((await assign('male2')).status, 409)
  assert.equal((await request(`/requests/${first.id}`, { method: 'PATCH', token: volunteer, body: { status: 'cancelled' } })).status, 403)
  assert.equal((await request(`/requests/${first.id}`, { method: 'PATCH', token: admin, body: { status: 'cancelled' } })).body.status, 'cancelled')
})

test('a manual assignment never goes past the capacity the admin set', async (t) => {
  const { request, login, create } = await fixture(t)
  const admin = await login('admin')
  const first = await create(admin), second = await create(admin), waiting = await create(admin)
  assert.deepEqual([first.volunteerId, second.volunteerId, waiting.status], ['male1', 'male2', 'pending'])
  const assign = (item, volunteerId) => request(`/requests/${item.id}`, { method: 'PATCH', token: admin, body: { volunteerId } })
  const busy = await assign(waiting, 'male1')
  assert.equal(busy.status, 409); assert.equal(busy.body.error, 'First Volunteer is already busy. Choose another volunteer or raise their capacity.')
  assert.equal((await assign(second, 'male1')).status, 409)
  assert.equal((await assign(first, 'male1')).status, 200, 'Keeping the same volunteer is not an extra assignment')
  const raise = (capacity) => request('/people/male1', { method: 'PATCH', token: admin, body: { capacity } })
  assert.equal((await raise(2)).status, 200)
  const state = async () => (await request('/state', { token: admin })).body.requests
  assert.equal((await state()).find((item) => item.id === waiting.id).volunteerId, 'male1', 'The raised capacity takes the waiting request first')
  assert.equal((await assign(second, 'male1')).status, 409)
  assert.equal((await raise(3)).status, 200)
  assert.equal((await assign(second, 'male1')).body.volunteerId, 'male1')
  assert.equal((await assign(second, null)).body.status, 'pending')
  assert.equal((await assign(second, 'male2')).body.volunteerId, 'male2')
})

test('a request moves one to three participants and may carry a note for the volunteer', async (t) => {
  const { request, login, create, readData } = await fixture(t)
  const admin = await login('admin'), usher = await login('usher'), volunteer = await login('male2')
  const single = await create(usher)
  assert.equal(single.personCount, 1, 'A screen that sends no count means one participant')
  assert.equal('note' in single, false)
  const group = await create(usher, { personCount: 3, note: '  Seat B12,\r\nuses crutches  ' })
  assert.equal(group.personCount, 3); assert.equal(group.note, 'Seat B12,\nuses crutches')
  assert.equal(group.volunteerId, 'male2')
  assert.equal('note' in (await create(usher, { personCount: 2, note: '   ' })), false)
  const before = await readData()
  for (const body of [{ personCount: 0 }, { personCount: 4 }, { personCount: '2' }, { personCount: 1.5 }, { personCount: null }, { note: 5 }, { note: 'x'.repeat(201) }]) {
    assert.equal((await request('/requests', { method: 'POST', token: usher, body: { team: '9', gender: 'Male', need: 'Bathroom', ...body } })).status, 400)
  }
  assert.deepEqual(await readData(), before)
  const task = (await request('/state', { token: volunteer })).body.requests.find((item) => item.id === group.id)
  assert.deepEqual([task.personCount, task.note], [3, 'Seat B12,\nuses crutches'])
  const inbox = async (token) => (await request('/state', { token })).body.notifications.find((item) => item.requestId === group.id)
  assert.equal((await inbox(admin)).body, 'Male · Bathroom · 3 participants. Note: “Seat B12,\nuses crutches”. A volunteer has been assigned.')
  assert.equal((await inbox(volunteer)).body, 'Male · Bathroom · 3 participants. Note: “Seat B12,\nuses crutches”. Meet the participants, then mark Pick up.')
})

test('Prayer optionally includes Wudhu and admin reassignment preserves the request and audit trail', async (t) => {
  const { request, login, create, readData } = await fixture(t)
  const admin = await login('admin')
  const usher = await login('usher')
  const prayer = await create(usher, { need: 'Prayer' })
  const prayerWithWudhu = await create(usher, { need: 'Prayer', needsWudhu: true })
  const prayerWithoutWudhu = await create(usher, { need: 'Prayer', needsWudhu: false })
  const bathroom = await create(usher)
  assert.equal(prayer.needsWudhu, false)
  assert.equal(prayerWithWudhu.needsWudhu, true)
  assert.equal(prayerWithoutWudhu.needsWudhu, false)
  assert.equal(bathroom.needsWudhu, false)
  const beforeInvalid = await readData()
  for (const body of [
    { need: 'Wudhu' },
    { need: 'Bathroom', needsWudhu: true },
    { need: 'Smoking', needsWudhu: true },
    ...['true', 'false', 1, null].map((needsWudhu) => ({ need: 'Prayer', needsWudhu })),
  ]) {
    assert.equal((await request('/requests', { method: 'POST', token: usher, body: { team: '15', gender: 'Male', ...body } })).status, 400)
  }
  assert.deepEqual(await readData(), beforeInvalid)
  const updateAssignment = (volunteerId) => request(`/requests/${prayerWithWudhu.id}`, { method: 'PATCH', token: admin, body: { volunteerId } })
  assert.equal((await updateAssignment('female1')).status, 400)
  // First Volunteer already has a request: the admin raises the capacity before giving them another one.
  assert.equal((await updateAssignment('male1')).status, 409)
  assert.equal((await request('/people/male1', { method: 'PATCH', token: admin, body: { capacity: 4 } })).status, 200)
  const reassigned = await updateAssignment('male1')
  assert.equal(reassigned.status, 200)
  assert.equal(reassigned.body.volunteerId, 'male1')
  assert.equal(reassigned.body.need, 'Prayer')
  assert.equal(reassigned.body.needsWudhu, true)
  assert.equal(reassigned.body.events.at(-1).type, 'Reassigned manually')
  assert.equal(reassigned.body.events.at(-1).by, 'Test Admin')
  const unassigned = await updateAssignment(null)
  assert.equal(unassigned.body.status, 'pending')
  assert.equal(unassigned.body.needsWudhu, true)
  const assignedFromPending = await updateAssignment('male2')
  assert.equal(assignedFromPending.body.status, 'assigned')
  assert.equal(assignedFromPending.body.needsWudhu, true)
  const persisted = (await readData()).requests.find((item) => item.id === prayerWithWudhu.id)
  assert.equal(persisted.need, 'Prayer')
  assert.equal(persisted.needsWudhu, true)
  assert.equal(persisted.volunteerId, 'male2')
})

test('legacy standalone Wudhu is returned as Prayer with Wudhu without rewriting data on reads', async (t) => {
  const data = seed()
  data.requests = [
    { id: 'old-wudhu', team: '30', gender: 'Male', need: 'Wudhu', status: 'assigned', volunteerId: 'male1', createdById: 'usher', createdAt: '2026-01-01T00:00:00.000Z', events: [] },
    { id: 'old-prayer', team: '31', gender: 'Male', need: 'Prayer', status: 'pending', createdAt: '2026-01-01T00:00:00.000Z', events: [] },
  ]
  const { request, login, readData } = await fixture(t, data)
  const before = await readData()
  const admin = await login('admin')
  const volunteer = await login('male1')
  const adminState = await request('/state', { token: admin })
  const legacy = adminState.body.requests.find((item) => item.id === 'old-wudhu')
  assert.equal(legacy.need, 'Prayer')
  assert.equal(legacy.needsWudhu, true)
  assert.equal(adminState.body.requests.find((item) => item.id === 'old-prayer').needsWudhu, false)
  assert.equal((await request('/state', { token: volunteer })).body.requests[0].needsWudhu, true)
  assert.deepEqual(await readData(), before)
  assert.equal((await request('/requests/old-wudhu', { method: 'PATCH', token: admin, body: { volunteerId: 'male2' } })).status, 200)
  const stored = (await readData()).requests.find((item) => item.id === 'old-wudhu')
  assert.equal(stored.need, 'Prayer')
  assert.equal(stored.needsWudhu, true)
  assert.equal(stored.volunteerId, 'male2')
})

test('staff changes release assignments, invalidate deleted sessions, and dispatch waiting work', async (t) => {
  const data = seed()
  data.people = data.people.filter((person) => person.id !== 'male2')
  const { request, login, create } = await fixture(t, data)
  const admin = await login('admin')
  const volunteer = await login('male1')
  const first = await create(admin)
  const state = async () => (await request('/state', { token: admin })).body
  assert.equal((await request('/people/male1', { method: 'DELETE', token: admin })).status, 200)
  assert.equal((await request('/state', { token: volunteer })).status, 401)
  const released = (await state()).requests.find((item) => item.id === first.id)
  assert.equal(released.status, 'pending')
  assert.equal(released.volunteerId, undefined)
  const added = await request('/people', { method: 'POST', token: admin, body: { name: 'New Volunteer', role: 'volunteer', gender: 'Male' } })
  assert.equal(added.status, 201)
  assert.match(added.body.passcode, /^[1-9]\d{3}$/)
  assert.equal((await state()).requests[0].volunteerId, added.body.id)
  assert.equal((await request('/people/admin', { method: 'DELETE', token: admin })).status, 409)
  const imported = await request('/people/bulk', { method: 'POST', token: admin, body: { people: [
    { name: 'Bulk Person', gender: 'Female', passcode: 'bulk-test' },
    { name: 'Invalid Admin', role: 'admin', gender: 'Male', passcode: 'bulk-test' },
    { name: '', gender: 'Male', passcode: 'missing-name-test' },
  ] } })
  assert.equal(imported.status, 201)
  assert.equal(imported.body.added.length, 1)
  assert.equal(imported.body.rejected.length, 2)
  assert.deepEqual(imported.body.rejected.map((row) => row.row), [2, 3])
  assert.equal(JSON.stringify(imported.body).includes('bulk-test'), false)
})

test('bulk deletion validates the entire selection and protects admin accounts without partial changes', async (t) => {
  const data = seed()
  data.people.push({ id: 'admin2', name: 'Second Admin', role: 'admin', gender: 'Female', passcode: 'admin2-test', available: true })
  const { request, login, readData } = await fixture(t, data)
  const admin = await login('admin')
  const usher = await login('usher')
  const volunteer = await login('male1')
  const remove = (personIds, token = admin) => request('/people/bulk-delete', { method: 'POST', token, body: { personIds } })
  const before = await readData()
  for (const ids of [undefined, [], ['male1', 'male1'], ['male1', ''], ['male1', 12], Array.from({ length: 501 }, (_, i) => String(i))]) {
    assert.equal((await remove(ids)).status, 400)
  }
  assert.equal((await remove(['male1', 'missing'])).status, 404)
  assert.equal((await remove(['male1', 'admin'])).status, 409)
  assert.equal((await remove(['male1', 'admin2'])).status, 409)
  assert.equal((await request('/people/admin2', { method: 'DELETE', token: admin })).status, 409)
  assert.equal((await remove(['male1'], usher)).status, 403)
  assert.equal((await remove(['usher'], volunteer)).status, 403)
  assert.equal((await request('/people/bulk-delete', { method: 'POST', body: { personIds: ['male2'] } })).status, 401)
  assert.deepEqual(await readData(), before)
})

test('bulk deletion releases all selected volunteers before redispatch, keeps history, and revokes every removed session', async (t) => {
  const data = seed()
  data.people.find((person) => person.id === 'male1').capacity = 2
  data.people.push({ id: 'male3', name: 'Remaining Volunteer', role: 'volunteer', gender: 'Male', passcode: 'male3-test', available: true, capacity: 3 })
  const { request, login, create, readData } = await fixture(t, data)
  const admin = await login('admin')
  const removedSessions = await Promise.all(['male1', 'male2', 'usher'].map(login))
  const first = await create(admin, { need: 'Prayer', needsWudhu: true })
  const second = await create(admin)
  const remaining = await create(admin)
  const completed = await create(admin)
  assert.equal(first.volunteerId, 'male1')
  assert.equal(second.volunteerId, 'male2')
  assert.equal(remaining.volunteerId, 'male3')
  assert.equal(completed.volunteerId, 'male1')
  assert.equal((await request(`/requests/${first.id}`, { method: 'PATCH', token: admin, body: { status: 'picked_up' } })).status, 200)
  for (const status of ['picked_up', 'done']) assert.equal((await request(`/requests/${completed.id}`, { method: 'PATCH', token: admin, body: { status } })).status, 200)
  const ids = ['male1', 'male2', 'usher']
  const result = await request('/people/bulk-delete', { method: 'POST', token: admin, body: { personIds: ids } })
  assert.equal(result.status, 200)
  assert.deepEqual(result.body, { deleted: 3, personIds: ids })
  const db = await readData()
  assert.ok(db.people.every((person) => !ids.includes(person.id)))
  for (const id of [first.id, second.id]) {
    const item = db.requests.find((entry) => entry.id === id)
    assert.equal(item.status, 'assigned')
    assert.equal(item.volunteerId, 'male3')
    assert.equal(item.pickedAt, undefined)
    assert.deepEqual(item.events.slice(-2).map((event) => event.type), ['Assignment released: volunteer removed', 'Assigned automatically'])
  }
  assert.equal(db.requests.find((item) => item.id === first.id).needsWudhu, true)
  const history = db.requests.find((item) => item.id === completed.id)
  assert.equal(history.status, 'done')
  assert.equal(history.volunteerId, 'male1')
  assert.ok(history.doneAt)
  assert.equal(db.events.filter((event) => event.type === 'person_deleted').length, 3)
  assert.deepEqual(db.events.at(-1).personIds, ids)
  for (const token of removedSessions) assert.equal((await request('/state', { token })).status, 401)
  assert.equal((await request('/state', { token: admin })).status, 200)
  await request('/people/bulk-delete', { method: 'POST', token: admin, body: { personIds: ['male3'] } })
  assert.ok((await readData()).requests.filter((item) => item.status !== 'done').every((item) => item.status === 'pending' && !item.volunteerId))
})

test('preview seeds once and preserves added accounts, deletions, and passcodes after restart', async (t) => {
  const previewFile = fileURLToPath(new URL('../src/preview.js', import.meta.url))
  const { request, restart, readData } = await fixture(t, null, previewFile)
  const signIn = async (role, passcode) => {
    const result = await request('/login', { method: 'POST', body: { role, passcode } })
    assert.equal(result.status, 200)
    return result.body.token
  }
  const admin = await signIn('admin', '3404')
  const added = await request('/people', { method: 'POST', token: admin, body: { name: 'Persistent Usher', gender: 'Female', role: 'usher' } })
  assert.equal(added.status, 201)
  assert.equal((await request('/people/preview-mc-female', { method: 'DELETE', token: admin })).status, 200)
  await request('/emergency', { method: 'POST', token: admin, body: { active: true } })
  const before = await readData()
  await restart()
  assert.deepEqual(await readData(), before)
  const token = await signIn('usher', added.body.passcode)
  assert.equal((await request('/state', { token })).body.people[0].id, added.body.id)
  assert.equal((await request('/state', { token })).body.emergency, true)
  const nextAdmin = await signIn('admin', '3404')
  const state = await request('/state', { token: nextAdmin })
  assert.equal(state.body.people.some((person) => person.id === 'preview-mc-female'), false)
})

test('single and mixed-role bulk staff creation generates unique four-digit codes for the selected roles', async (t) => {
  const data = seed()
  data.people.find((person) => person.id === 'admin').passcode = '1000'
  data.people.find((person) => person.id === 'usher').passcode = '123456'
  data.people.find((person) => person.id === 'male1').passcode = '9999'
  const originalCodes = new Map(data.people.map((person) => [person.id, person.passcode]))
  const { request, login, readData } = await fixture(t, data)
  const admin = await login('admin')
  const usher = await login('usher')
  const singleVolunteer = await request('/people', { method: 'POST', token: admin, body: { name: 'New MC', gender: 'Male', role: 'volunteer', passcode: 'caller-code-is-ignored' } })
  const singleUsher = await request('/people', { method: 'POST', token: admin, body: { name: 'New Usher', gender: 'Female', role: 'usher' } })
  assert.equal(singleVolunteer.status, 201)
  assert.equal(singleUsher.status, 201)
  assert.equal(singleVolunteer.body.role, 'volunteer')
  assert.equal(singleUsher.body.role, 'usher')
  const bulk = await request('/people/bulk', { method: 'POST', token: admin, body: { people: [
    { name: 'Bulk MC', gender: 'Female', role: 'volunteer' },
    { name: 'Bulk Usher', gender: 'Male', role: 'usher' },
    { name: 'Legacy Bulk MC', gender: 'Male' },
    { name: 'Not An Admin', gender: 'Male', role: 'admin' },
    { name: '', gender: 'Male', role: 'usher' },
  ] } })
  assert.equal(bulk.status, 201)
  assert.deepEqual(bulk.body.added.map((person) => person.role), ['volunteer', 'usher', 'volunteer'])
  assert.deepEqual(bulk.body.rejected.map((row) => row.row), [4, 5])
  const created = [singleVolunteer.body, singleUsher.body, ...bulk.body.added]
  const codes = created.map((person) => person.passcode)
  assert.equal(new Set(codes).size, created.length)
  for (const person of created) {
    assert.match(person.passcode, /^[1-9]\d{3}$/)
    assert.equal([...originalCodes.values()].includes(person.passcode), false)
    const signedIn = await request('/login', { method: 'POST', body: { role: person.role, passcode: person.passcode } })
    assert.equal(signedIn.status, 200)
    assert.equal(signedIn.body.person.id, person.id)
    assert.equal('passcode' in signedIn.body.person, false)
    const wrongRole = person.role === 'usher' ? 'volunteer' : 'usher'
    assert.equal((await request('/login', { method: 'POST', body: { role: wrongRole, passcode: person.passcode } })).status, 401)
    const state = await request('/state', { token: signedIn.body.token })
    assert.ok(state.body.people.every((entry) => !('passcode' in entry)))
  }
  const stored = await readData()
  for (const [id, passcode] of originalCodes) assert.equal(stored.people.find((person) => person.id === id).passcode, passcode)
  for (const person of created) assert.equal(stored.people.find((entry) => entry.id === person.id).passcode, person.passcode)
  assert.ok((await request('/state', { token: admin })).body.people.every((person) => !('passcode' in person)))
  const beforeRejected = await readData()
  assert.equal((await request('/people', { method: 'POST', token: admin, body: { name: 'Invalid Admin', gender: 'Male', role: 'admin' } })).status, 400)
  assert.equal((await request('/people', { method: 'POST', token: usher, body: { name: 'Blocked', gender: 'Male', role: 'usher' } })).status, 403)
  assert.equal((await request('/people/bulk', { method: 'POST', token: usher, body: { people: [{ name: 'Blocked', gender: 'Male', role: 'volunteer' }] } })).status, 403)
  assert.deepEqual(await readData(), beforeRejected)
})

test('passcode allocation uses the final free code and reports exhaustion without looping or changing existing accounts', async (t) => {
  const data = seed()
  for (let code = 1000; code < 9999; code += 1) {
    data.people.push({ id: `occupied-${code}`, name: 'Existing User', role: 'usher', gender: 'Male', passcode: String(code), available: true })
  }
  const { request, login, readData } = await fixture(t, data)
  const admin = await login('admin')
  const bulk = await request('/people/bulk', { method: 'POST', token: admin, body: { people: [
    { name: '', gender: 'Male', role: 'usher' },
    { name: 'Last Code', gender: 'Female', role: 'usher' },
    { name: 'No Code Left', gender: 'Male', role: 'volunteer' },
  ] } })
  assert.equal(bulk.status, 201)
  assert.equal(bulk.body.added.length, 1)
  assert.equal(bulk.body.added[0].passcode, '9999')
  assert.deepEqual(bulk.body.rejected.map((row) => row.row), [1, 3])
  assert.match(bulk.body.rejected[1].reason, /No four-digit passcodes/)
  const before = await readData()
  const single = await request('/people', { method: 'POST', token: admin, body: { name: 'Cannot Add', gender: 'Male', role: 'usher' } })
  assert.equal(single.status, 409)
  const exhaustedBulk = await request('/people/bulk', { method: 'POST', token: admin, body: { people: [{ name: 'Cannot Add', gender: 'Female' }] } })
  assert.equal(exhaustedBulk.status, 409)
  assert.deepEqual(exhaustedBulk.body.added, [])
  assert.equal(exhaustedBulk.body.rejected.length, 1)
  assert.deepEqual(await readData(), before)
})

test('availability resumes pending work and malformed inputs cannot mutate data', async (t) => {
  const data = seed()
  data.people.filter((person) => person.role === 'volunteer').forEach((person) => { person.available = false })
  const { request, login, create, readData } = await fixture(t, data)
  const admin = await login('admin')
  const volunteer = await login('male1')
  const first = await create(admin)
  assert.equal(first.status, 'pending')
  assert.equal((await request('/people/male2', { method: 'PATCH', token: volunteer, body: { available: true } })).status, 403)
  assert.equal((await request('/people/male1', { method: 'PATCH', token: volunteer, body: { available: true } })).status, 200)
  assert.equal((await readData()).requests[0].volunteerId, 'male1')
  const before = await readData()
  for (const body of [{}, { team: '12', gender: 'Other', need: 'Bathroom' }, { team: '12', gender: 'Male', need: 'Unknown' }]) {
    assert.equal((await request('/requests', { method: 'POST', token: admin, body })).status, 400)
  }
  assert.equal((await request('/requests', { method: 'POST', token: admin, rawBody: '{broken' })).status, 400)
  assert.equal((await request(`/requests/${first.id}`, { method: 'PATCH', token: admin, body: { status: 'done', volunteerId: 'male1' } })).status, 400)
  assert.equal((await request('/requests/missing', { method: 'PATCH', token: admin, body: { status: 'done' } })).status, 404)
  assert.equal((await request('/not-an-api', { token: admin })).status, 404)
  assert.deepEqual(await readData(), before)
})

test('state answers in a few bytes while a screen\'s own view is unchanged', async (t) => {
  const { request, login, create } = await fixture(t)
  const usher = await login('usher'), mc = await login('male1'), female = await login('female1')
  const since = (version) => `/state?since=${encodeURIComponent(version)}`
  const first = await request('/state', { token: mc }), quiet = await request('/state', { token: female })
  assert.ok(first.body.version)
  assert.deepEqual((await request(since(first.body.version), { token: mc })).body, { unchanged: true, version: first.body.version })
  await create(usher)
  const changed = await request(since(first.body.version), { token: mc })
  assert.equal(changed.body.unchanged, undefined)
  assert.equal(changed.body.requests.length, 1)
  assert.notEqual(changed.body.version, first.body.version)
  assert.deepEqual((await request(since(quiet.body.version), { token: female })).body, { unchanged: true, version: quiet.body.version }, 'Work for someone else leaves this view unchanged')
  assert.equal((await request(since('stale'), { token: mc })).body.requests.length, 1)
})

test('a retried request with the same id is created once', async (t) => {
  const { request, login, readData } = await fixture(t)
  const usher = await login('usher'), other = await login('usher2')
  const body = { id: randomUUID(), team: '77', gender: 'Male', need: 'Smoking' }
  const first = await request('/requests', { method: 'POST', token: usher, body })
  assert.equal(first.status, 201); assert.equal(first.body.id, body.id)
  const retry = await request('/requests', { method: 'POST', token: usher, body })
  assert.equal(retry.status, 200); assert.deepEqual(retry.body, first.body)
  assert.equal((await readData()).requests.filter((item) => item.id === body.id).length, 1)
  assert.equal((await request('/requests', { method: 'POST', token: other, body: { ...body, gender: 'Female' } })).status, 409)
  for (const id of ['not-a-uuid', 42]) assert.equal((await request('/requests', { method: 'POST', token: usher, body: { ...body, id } })).status, 400)
})

test('staff typos on one shared venue address do not lock the venue out, while admin stays strict', async (t) => {
  const { request } = await fixture(t, seed(), serverFile, { NODE_ENV: 'production' })
  const attempt = (role, passcode) => request('/login', { method: 'POST', body: { role, passcode } })
  for (let i = 0; i < 99; i += 1) assert.equal((await attempt(i % 2 ? 'usher' : 'volunteer', '0000')).status, 401)
  assert.equal((await attempt('usher', 'usher-test')).status, 200)
  assert.equal((await attempt('admin', 'admin-test')).status, 200, 'Admin attempts are counted separately')
  assert.equal((await attempt('volunteer', '0000')).status, 401)
  assert.equal((await attempt('usher', 'usher-test')).status, 429, 'A real flood is still stopped')
  for (let i = 0; i < 10; i += 1) assert.equal((await attempt('admin', '0000')).status, 401)
  assert.equal((await attempt('admin', 'admin-test')).status, 429)
})
