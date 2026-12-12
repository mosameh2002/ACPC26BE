import test from 'node:test'
import assert from 'node:assert/strict'
import { createECDH, randomBytes } from 'node:crypto'
import { addNotifications, validateSubscription, ensurePushKeys, createDeliveryWorker } from '../src/notifications.js'

const seed = () => ({ people: ['admin', 'usher', 'other', 'mc', 'mc2'].map((id) => ({ id, name: id, role: id === 'admin' ? 'admin' : id.startsWith('mc') ? 'volunteer' : 'usher' })), requests: [], emergency: false })
const movement = () => ({ id: 'r', team: '42', gender: 'Male', need: 'Prayer', needsWudhu: true, createdById: 'usher', volunteerId: 'mc', status: 'assigned' })
function memory(data) {
  let db = structuredClone(data), queue = Promise.resolve()
  return { read: () => structuredClone(db), async save(value) { db = structuredClone(value) }, serial(action) { const result = queue.then(action); queue = result.catch(() => {}); return result } }
}
test('notifications follow the request recipient, suppress the actor, and do not repeat unchanged events', () => {
  const previous = seed(), next = structuredClone(previous)
  next.requests.push(movement()); addNotifications(previous, next, 'usher')
  assert.deepEqual(next.notifications.map((n) => [n.personId, n.kind]), [['admin', 'request_created'], ['mc', 'assignment']])
  assert.equal(next.notifications[1].body, 'Male · Prayer + Wudhu · 1 participant. Meet the participant, then mark Pick up.')
  const again = structuredClone(next); addNotifications(next, again, 'admin'); assert.deepEqual(again.notifications, next.notifications)
  const reassigned = structuredClone(next); reassigned.requests[0].volunteerId = 'mc2'; addNotifications(next, reassigned, 'admin')
  assert.deepEqual(reassigned.notifications.slice(2).map((n) => [n.personId, n.kind]), [['mc', 'assignment_removed'], ['mc2', 'assignment'], ['usher', 'assignment_updated']])
  const picked = structuredClone(reassigned); picked.requests[0].status = 'picked_up'; addNotifications(reassigned, picked, 'mc2')
  assert.deepEqual(picked.notifications.slice(-2).map((n) => n.personId).sort(), ['admin', 'usher'])
  const done = structuredClone(picked); done.requests[0].status = 'done'; addNotifications(picked, done, 'mc2')
  assert.equal(done.notifications.filter((n) => n.kind === 'done').length, 2)
  assert.equal(done.notifications.some((n) => n.personId === 'other'), false)
})
test('a volunteer whose Done makes room is still told about the next task the system gives them', () => {
  const previous = seed()
  previous.requests.push(movement(), { ...movement(), id: 'r2', team: '7', volunteerId: undefined, status: 'pending' })
  const next = structuredClone(previous)
  next.requests[0].status = 'done'; Object.assign(next.requests[1], { volunteerId: 'mc', status: 'assigned' })
  addNotifications(previous, next, 'mc')
  assert.deepEqual(next.notifications.map((n) => [n.personId, n.kind, n.requestId]), [['usher', 'done', 'r'], ['admin', 'done', 'r'], ['mc', 'assignment', 'r2'], ['usher', 'assignment_updated', 'r2']])
})
test('emergency copy matches each role and deleted recipients lose notifications and queued delivery', () => {
  const previous = seed(), next = structuredClone(previous); next.emergency = true; addNotifications(previous, next, 'admin')
  assert.equal(next.notifications.length, 4)
  assert.match(next.notifications.find((n) => n.personId === 'mc').body, /pick up all old requests first.*contest floor calm/)
  assert.match(next.notifications.find((n) => n.personId === 'usher').body, /double-check details/)
  assert.match(next.notifications.find((n) => n.personId === 'admin' || n.personId === 'other').title, /Emergency alert: priority mode/)
  const removed = structuredClone(next); removed.people = removed.people.filter((p) => p.id !== 'mc')
  removed.subscriptions = [{ id: 's', personId: 'mc' }]; removed.outbox = [{ id: 'j', personId: 'mc', subscriptionId: 's' }]
  addNotifications(next, removed, 'admin')
  assert.equal(removed.notifications.some((n) => n.personId === 'mc'), false)
  assert.deepEqual(removed.subscriptions, []); assert.deepEqual(removed.outbox, [])
})
test('subscriptions accept real push key formats and reject arbitrary/internal endpoints', () => {
  const key = createECDH('prime256v1'); key.generateKeys()
  const sub = { endpoint: 'https://fcm.googleapis.com/fcm/send/fixture', keys: { p256dh: key.getPublicKey().toString('base64url'), auth: randomBytes(16).toString('base64url') } }
  assert.equal(validateSubscription(sub).endpoint, sub.endpoint)
  for (const endpoint of ['http://fcm.googleapis.com/path', 'https://127.0.0.1/', 'https://evil.example/', 'https://fcm.googleapis.com.evil.example/', 'https://user@fcm.googleapis.com/', 'https://fcm.googleapis.com:8000/']) assert.throws(() => validateSubscription({ ...sub, endpoint }), { status: 400 })
  assert.throws(() => validateSubscription({ ...sub, keys: { p256dh: 'invalid', auth: 'bad' } }), { status: 400 })
})
test('VAPID identity is stable and delivery retries survive worker replacement', async () => {
  const store = memory(seed())
  const key = await ensurePushKeys(store); assert.equal(await ensurePushKeys(store), key)
  const before = store.read(), next = structuredClone(before)
  next.subscriptions = [{ id: 's', personId: 'mc', subscription: { endpoint: 'fixture' } }]
  next.requests.push(movement()); addNotifications(before, next, 'usher'); await store.save(next)
  let failures = 0
  const failed = createDeliveryWorker(store, { send: async () => { failures++; throw { statusCode: 503 } } })
  await failed.tick(); failed.stop()
  assert.equal(failures, 1); assert.equal(store.read().outbox[0].attempts, 1)
  const retry = store.read(); retry.outbox[0].nextAttempt = 0; await store.save(retry)
  let delivered
  const healthy = createDeliveryWorker(store, { send: async (subscription, payload, options) => { delivered = { subscription, payload: JSON.parse(payload), options } } })
  await healthy.tick(); healthy.stop()
  assert.equal(delivered.payload.kind, 'assignment'); assert.equal(delivered.options.vapidDetails.publicKey, key)
  assert.deepEqual(store.read().outbox, [])
})
test('expired push subscriptions are removed and account reassignment cannot receive an old job', async () => {
  const store = memory(seed()); await ensurePushKeys(store)
  const old = store.read(), next = structuredClone(old)
  next.subscriptions = [{ id: 's', personId: 'mc', subscription: { endpoint: 'fixture' } }]
  next.requests.push(movement()); addNotifications(old, next, 'usher'); await store.save(next)
  const expired = createDeliveryWorker(store, { send: async () => { throw { statusCode: 410 } } })
  await expired.tick(); expired.stop(); assert.deepEqual(store.read().subscriptions, []); assert.deepEqual(store.read().outbox, [])
  next.subscriptions[0].personId = 'other'; await store.save(next)
  let sends = 0; const rebound = createDeliveryWorker(store, { send: async () => { sends++ } })
  await rebound.tick(); rebound.stop(); assert.equal(sends, 0); assert.deepEqual(store.read().outbox, [])
})
test('an emergency reaches many devices in batches, in order per device, with failures isolated', async () => {
  const store = memory(seed()); await ensurePushKeys(store)
  const db = store.read()
  const devices = Array.from({ length: 60 }, (_, i) => ({ id: `s${i}`, personId: 'mc', subscription: { endpoint: String(i) } }))
  db.subscriptions = devices
  db.notifications = ['first', 'second'].map((id) => ({ id, personId: 'mc', title: id, body: id, kind: 'emergency', createdAt: new Date().toISOString() }))
  db.outbox = db.notifications.flatMap((n) => devices.map((s) => ({ id: `${n.id}-${s.id}`, notificationId: n.id, subscriptionId: s.id, personId: 'mc', attempts: 0, nextAttempt: 0 })))
  await store.save(db)
  const received = new Map(); let active = 0, peak = 0
  const worker = createDeliveryWorker(store, { send: async (subscription, payload) => {
    active += 1; peak = Math.max(peak, active); await new Promise((resolve) => setTimeout(resolve, 2)); active -= 1
    if (subscription.endpoint === '7') throw { statusCode: 410 }
    if (subscription.endpoint === '8') throw { statusCode: 503 }
    received.set(subscription.endpoint, [...(received.get(subscription.endpoint) || []), JSON.parse(payload).id])
  } })
  await worker.tick(); worker.stop()
  assert.equal(received.size, 58)
  for (const ids of received.values()) assert.deepEqual(ids, ['first', 'second'])
  assert.equal(peak, 25)
  const after = store.read()
  assert.equal(after.subscriptions.some((s) => s.id === 's7'), false)
  assert.deepEqual(after.outbox.map((j) => [j.subscriptionId, j.attempts]), [['s8', 1], ['s8', 1]])
})
