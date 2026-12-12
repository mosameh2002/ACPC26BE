import express from 'express'
import cors from 'cors'
import fs from 'node:fs'
import path from 'node:path'
import { createHash, randomBytes, randomInt, randomUUID } from 'node:crypto'
import { projectDirectory } from './config.js'
import { createLoginThrottle } from './login-throttle.js'
import { openStore } from './storage.js'
import { openSharedStore } from './shared-store.js'
import { createMemorySessions } from './sessions.js'
import { createInitialState } from './bootstrap.js'
import { addNotifications, validateSubscription, ensurePushKeys, createDeliveryWorker } from './notifications.js'

const app = express()
const port = Number(process.env.PORT ?? 3001)
if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('PORT must be an integer between 0 and 65535')
const host = process.env.HOST || '0.0.0.0'
// Vercel runs several short-lived instances, so nothing may live only in this process.
const vercel = process.env.VERCEL === '1'
const shared = vercel || process.env.SHARED_STORE === '1'
const { waitUntil, attachDatabasePool } = vercel ? await import('@vercel/functions') : {}
const inBackground = (promise) => { const safe = promise.catch(() => {}); waitUntil?.(safe) }
// Vercel overwrites X-Forwarded-For with the visitor's address.
const trustProxy = process.env.TRUST_PROXY ?? (vercel ? '1' : '0')
if (!['0', '1'].includes(trustProxy)) throw new Error('TRUST_PROXY must be 0 (direct access) or 1 (one trusted reverse proxy)')
const store = shared ? await openSharedStore(process.env, { attach: attachDatabasePool }) : await openStore()
try { if (!store.read()) await store.serial(async () => { if (!store.read()) await store.save(createInitialState()) }) }
catch (error) { await store.close(); throw error }
let mutationActor
const delivery = createDeliveryWorker(store, { poll: !shared })
// Without a background timer, requests trigger delivery and later retries.
const deliverDue = () => {
  if (shared && viewDb().outbox?.some((job) => job.nextAttempt <= Date.now())) return delivery.tick()
}
const loginThrottle = vercel || process.env.NODE_ENV === 'production' ? store.loginThrottle || createLoginThrottle() : undefined
const sessions = store.sessions || createMemorySessions()
// Devices stay signed in until logout, removal of the person, or 30 days.
const sessionDuration = 30 * 24 * 60 * 60 * 1000
const roles = ['admin', 'usher', 'volunteer']
const genders = ['Male', 'Female']
const needs = ['Smoking', 'Bathroom', 'Prayer']
// One request moves one to three participants of a team; the usher may add a short note for the volunteer.
const maxParticipants = 3
const maxNoteLength = 200
const activeStatuses = ['pending', 'assigned', 'picked_up']
const stamp = () => new Date().toISOString()
const fail = (status, message) => { throw Object.assign(new Error(message), { status }) }
const cleanText = (value, field, maxLength = 100) => {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > maxLength) {
    fail(400, `${field} is required and must be at most ${maxLength} characters`)
  }
  return value.trim()
}
// How many active requests a volunteer takes automatically. Only an admin raises it.
const maxCapacity = 10
const capacityOf = (person) => Number.isInteger(person.capacity) && person.capacity >= 1 && person.capacity <= maxCapacity ? person.capacity : 1
const personView = ({ id, name, gender, role, available, capacity }) => ({ id, name, gender, role, available: Boolean(available), ...(role === 'volunteer' ? { capacity: capacityOf({ capacity }) } : {}) })
const readDb = () => {
  const db = store.read()
  if (!Array.isArray(db.people) || !Array.isArray(db.requests)) throw new Error('Invalid data file')
  // Normalize legacy requests in memory; reads never rewrite the data file.
  for (const item of db.requests) {
    if (item.need === 'Wudhu') {
      item.need = 'Prayer'
      item.needsWudhu = true
    } else {
      item.needsWudhu = item.need === 'Prayer' && item.needsWudhu === true
    }
  }
  db.events ??= []
  return db
}
// Shared between requests: never mutate it. Writers must use readDb(), which returns a private copy.
let snapshot
const viewDb = () => {
  if (!store.revision) return readDb()
  const revision = store.revision()
  if (snapshot?.revision !== revision) snapshot = { revision, db: readDb() }
  return snapshot.db
}
const writeDb = async (db) => {
  addNotifications(viewDb(), db, mutationActor)
  await store.save(db)
}
const addEvent = (item, type, by, at = stamp()) => {
  item.events ??= []
  item.events.push({ type, at, by })
}
// Active requests a volunteer is handling now.
const workload = (db, person) => db.requests.filter((entry) => entry.volunteerId === person.id && activeStatuses.includes(entry.status)).length
const autoAssign = (db, item) => {
  const candidates = db.people.filter((person) => person.role === 'volunteer' && person.available && person.gender === item.gender && workload(db, person) < capacityOf(person))
  candidates.sort((a, b) => workload(db, a) - workload(db, b))
  if (!candidates.length) return
  item.volunteerId = candidates[0].id
  item.status = 'assigned'
  item.assignedAt = stamp()
  addEvent(item, 'Assigned automatically', 'System', item.assignedAt)
}
const assignPending = (db) => {
  for (const item of db.requests) if (item.status === 'pending') autoAssign(db, item)
}
const clearAssignment = (item) => {
  delete item.volunteerId
  delete item.assignedAt
  delete item.pickedAt
  item.status = 'pending'
}
const removePeople = async (db, personIds, actor, bulk = false) => {
  const selected = new Set(personIds)
  const people = personIds.map((id) => db.people.find((person) => person.id === id))
  if (people.some((person) => !person)) fail(404, 'A selected team member no longer exists. Refresh the list and try again.')
  if (people.some((person) => person.role === 'admin')) fail(409, 'Admin accounts cannot be deleted from team management')
  // Validate the complete selection before removing anyone or releasing work.
  db.people = db.people.filter((person) => !selected.has(person.id))
  for (const item of db.requests) {
    if (selected.has(item.volunteerId) && activeStatuses.includes(item.status)) {
      clearAssignment(item)
      addEvent(item, 'Assignment released: volunteer removed', actor.name)
    }
  }
  assignPending(db)
  const at = stamp()
  for (const id of personIds) db.events.push({ type: 'person_deleted', at, personId: id, by: actor.name })
  if (bulk) db.events.push({ type: 'people_bulk_deleted', at, count: personIds.length, personIds, by: actor.name })
  await writeDb(db)
  await sessions.deletePeople(personIds)
}
const generatePasscode = (db) => {
  const used = new Set(db.people.map((person) => String(person.passcode)))
  const available = []
  for (let code = 1000; code <= 9999; code += 1) {
    if (!used.has(String(code))) available.push(String(code))
  }
  if (!available.length) fail(409, 'No four-digit passcodes remain available')
  return available[randomInt(available.length)]
}
const validatePerson = (body, db, defaultRole) => {
  const name = cleanText(body.name, 'Name')
  const gender = body.gender
  const role = body.role === undefined ? defaultRole : body.role
  if (!genders.includes(gender)) fail(400, 'Gender must be Male or Female')
  if (!['usher', 'volunteer'].includes(role)) fail(400, 'New team members must be an usher or volunteer')
  // Codes are generated only after validation; caller-supplied codes are ignored.
  return { id: randomUUID(), name, passcode: generatePasscode(db), gender, role, available: true }
}

app.disable('x-powered-by')
// Forwarding is opt-in and safe only when direct access bypassing the proxy is blocked.
app.set('trust proxy', trustProxy === '1' ? 1 : false)
// Let browsers on another origin remember the permission check instead of repeating it.
app.use(cors({ maxAge: 7200 }))
app.use(express.json({ limit: '100kb' }))
app.use('/api', (_request, response, next) => {
  response.setHeader('Cache-Control', 'no-store')
  next()
})
app.get('/api/health', async (_request, response) => {
  await store.health()
  viewDb()
  response.json({ status: 'ok', service: 'acpc-movement-backend', timestamp: stamp() })
})
app.post('/api/login', async (request, response, next) => {
  if (loginThrottle) {
    // A venue Wi-Fi can put everyone behind one address: staff typos must not lock the whole venue
    // out, while the single admin passcode keeps a strict limit.
    const ip = request.ip || request.socket.remoteAddress || 'unknown'
    const group = request.body?.role === 'admin' ? 'admin' : 'staff'
    const key = `${group}:${ip}`
    const retryAfter = await loginThrottle.retryAfter(key, group === 'admin' ? 10 : 100)
    if (retryAfter) {
      response.setHeader('Retry-After', String(retryAfter))
      return response.status(429).json({ error: 'Too many failed sign-in attempts. Please wait and try again.' })
    }
    request.recordLoginFailure = () => loginThrottle.recordFailure(key)
  }
  next()
}, async (request, response) => {
  const body = request.body ?? {}
  if (!roles.includes(body.role) || typeof body.passcode !== 'string') {
    await request.recordLoginFailure?.()
    fail(400, 'Role and passcode are required')
  }
  await store.refresh?.()
  const person = viewDb().people.find((item) => item.role === body.role && String(item.passcode) === body.passcode.trim())
  if (!person) {
    await request.recordLoginFailure?.()
    fail(401, 'Invalid passcode')
  }
  const token = randomBytes(32).toString('hex')
  await sessions.create(token, { personId: person.id, expiresAt: Date.now() + sessionDuration })
  response.json({ person: personView(person), token })
})

app.use('/api', async (request, _response, next) => {
  const token = request.get('Authorization')?.match(/^Bearer ([a-f0-9]{64})$/)?.[1]
  const session = token && await sessions.get(token)
  if (!session) fail(401, 'Please sign in again')
  const db = viewDb()
  const person = db.people.find((item) => item.id === session.personId)
  if (!person) { await sessions.delete(token); fail(401, 'Please sign in again') }
  request.db = db
  request.person = person
  request.token = token
  next()
})
const allow = (...allowedRoles) => (request, _response, next) => {
  if (!allowedRoles.includes(request.person.role)) fail(403, 'You do not have permission for this action')
  next()
}
function writeRoute(method, url, ...handlers) {
  const handler = handlers.pop()
  app[method](url, ...handlers, (request, response, next) => {
    const work = store.serial(async () => {
      request.db = readDb()
      request.person = request.db.people.find((p) => p.id === request.person.id)
      if (!request.person) fail(401, 'Please sign in again')
      mutationActor = request.person.id
      try { await handler(request, response) } finally { mutationActor = undefined }
    }).then(deliverDue).catch(next)
    // Keep the instance alive until the database lock is released, even after responding.
    inBackground(work)
  })
}
writeRoute('post', '/api/logout', async (request, response) => {
  const endpoint = request.body?.pushEndpoint
  if (endpoint) {
    const db = request.db
    db.subscriptions = (db.subscriptions || []).filter((s) => !(s.personId === request.person.id && s.subscription.endpoint === endpoint))
    const ids = new Set(db.subscriptions.map((s) => s.id))
    db.outbox = (db.outbox || []).filter((j) => ids.has(j.subscriptionId))
    await store.save(db)
  }
  await sessions.delete(request.token)
  response.json({ ok: true })
})
app.get('/api/state', async (request, response) => {
  inBackground(Promise.resolve(deliverDue()))
  const { db, person } = request
  const requests = db.requests.filter((item) => person.role === 'admin'
    || (person.role === 'volunteer' && item.volunteerId === person.id)
    || (person.role === 'usher' && (!item.createdById || item.createdById === person.id)))
  const people = person.role === 'admin' ? db.people : db.people.filter((item) => item.id === person.id || requests.some((entry) => entry.volunteerId === item.id))
  const own = (db.notifications || []).filter((n) => n.personId === person.id)
  const notifications = own.slice(-50).reverse().map(({ personId: _personId, ...n }) => n)
  const state = { people: people.map(personView), requests, emergency: Boolean(db.emergency), notifications, unreadNotificationCount: own.filter((n) => !n.readAt).length }
  // Every open screen checks every few seconds. When this person's view has not changed, answer in a few
  // bytes instead of resending it: that keeps a full contest day inside free hosting's transfer allowance.
  const version = createHash('sha1').update(JSON.stringify(state)).digest('base64url')
  if (request.query.since === version) return response.json({ unchanged: true, version })
  response.json({ ...state, version })
})
app.get('/api/notifications/config', async (_request, response) => {
  response.json({ enabled: true, publicKey: await ensurePushKeys(store) })
})
writeRoute('post', '/api/notifications/subscribe', async (request, response) => {
  const subscription = validateSubscription(request.body?.subscription)
  const db = request.db
  db.subscriptions ||= []
  const existing = db.subscriptions.find((s) => s.subscription.endpoint === subscription.endpoint)
  if (existing?.personId !== request.person.id && db.subscriptions.filter((s) => s.personId === request.person.id).length >= 10) fail(409, 'Too many devices are enabled. Turn notifications off on an unused device first.')
  db.subscriptions = db.subscriptions.filter((s) => s.subscription.endpoint !== subscription.endpoint)
  db.subscriptions.push({ id: existing?.personId === request.person.id ? existing.id : randomUUID(), personId: request.person.id, subscription, updatedAt: stamp() })
  if (existing && existing.personId !== request.person.id) db.outbox = (db.outbox || []).filter((j) => j.subscriptionId !== existing.id)
  await store.save(db)
  response.json({ subscribed: true })
})
writeRoute('delete', '/api/notifications/subscribe', async (request, response) => {
  const endpoint = request.body?.endpoint
  if (typeof endpoint !== 'string') fail(400, 'A notification endpoint is required')
  const db = request.db
  db.subscriptions = (db.subscriptions || []).filter((s) => !(s.personId === request.person.id && s.subscription.endpoint === endpoint))
  const ids = new Set(db.subscriptions.map((s) => s.id))
  db.outbox = (db.outbox || []).filter((j) => ids.has(j.subscriptionId))
  await store.save(db)
  response.json({ subscribed: false })
})
writeRoute('post', '/api/notifications/read', async (request, response) => {
  const { ids, all } = request.body || {}
  if (all !== true && (!Array.isArray(ids) || ids.length > 200 || ids.some((id) => typeof id !== 'string'))) fail(400, 'Choose which notifications to mark as read')
  let updated = 0
  for (const n of request.db.notifications || []) if (n.personId === request.person.id && !n.readAt && (all === true || ids.includes(n.id))) { n.readAt = stamp(); updated += 1 }
  await store.save(request.db)
  response.json({ updated })
})
writeRoute('post', '/api/people', allow('admin'), async (request, response) => {
  const { db } = request
  const person = validatePerson(request.body ?? {}, db)
  db.people.push(person)
  db.events.push({ type: 'person_added', at: stamp(), personId: person.id, by: request.person.name })
  assignPending(db)
  await writeDb(db)
  response.status(201).json({ ...personView(person), passcode: person.passcode })
})
writeRoute('post', '/api/people/bulk', allow('admin'), async (request, response) => {
  const { db } = request
  const rows = request.body?.people
  if (!Array.isArray(rows) || rows.length === 0 || rows.length > 500) fail(400, 'Provide between 1 and 500 people')
  const added = []
  const rejected = []
  let exhausted = false
  rows.forEach((row, index) => {
    try {
      const person = validatePerson(row ?? {}, db, 'volunteer')
      db.people.push(person)
      added.push({ ...personView(person), passcode: person.passcode })
    } catch (error) {
      if (!error.status) throw error
      if (error.status === 409) exhausted = true
      rejected.push({ row: index + 1, reason: error.message })
    }
  })
  if (exhausted && added.length === 0) {
    return response.status(409).json({ error: 'No four-digit passcodes remain available', added, rejected })
  }
  db.events.push({ type: 'people_bulk_added', at: stamp(), count: added.length, by: request.person.name })
  assignPending(db)
  await writeDb(db)
  response.status(201).json({ added, rejected })
})
writeRoute('post', '/api/people/bulk-delete', allow('admin'), async (request, response) => {
  const personIds = request.body?.personIds
  if (!Array.isArray(personIds) || personIds.length === 0 || personIds.length > 500
    || personIds.some((id) => typeof id !== 'string' || !id.trim())
    || new Set(personIds).size !== personIds.length) {
    fail(400, 'Select between 1 and 500 different team members')
  }
  await removePeople(request.db, personIds, request.person, true)
  response.json({ deleted: personIds.length, personIds })
})
app.get('/api/people/:personId/passcode', allow('admin'), (request, response) => {
  const person = request.db.people.find((item) => item.id === request.params.personId)
  if (!person) fail(404, 'Person not found')
  response.json({ id: person.id, passcode: String(person.passcode) })
})
writeRoute('patch', '/api/people/:personId', async (request, response) => {
  const { db, person: actor } = request
  const person = db.people.find((item) => item.id === request.params.personId)
  if (!person) fail(404, 'Person not found')
  if (request.body && Object.hasOwn(request.body, 'capacity')) {
    if (actor.role !== 'admin') fail(403, 'Only an admin can change capacity')
    if (person.role !== 'volunteer') fail(400, 'Capacity applies to volunteers only')
    const capacity = request.body.capacity
    if (!Number.isInteger(capacity) || capacity < 1 || capacity > maxCapacity) fail(400, `Capacity must be a whole number from 1 to ${maxCapacity}`)
    person.capacity = capacity
    db.events.push({ type: 'capacity_changed', at: stamp(), personId: person.id, capacity, by: actor.name })
    assignPending(db)
    await writeDb(db)
    return response.json(personView(person))
  }
  if (actor.role !== 'admin' && !(actor.role === 'volunteer' && actor.id === person.id)) fail(403, 'You do not have permission for this action')
  if (person.role !== 'volunteer') fail(400, 'Availability applies to volunteers only')
  if (typeof request.body?.available !== 'boolean') fail(400, 'Availability must be true or false')
  person.available = request.body.available
  db.events.push({ type: 'availability_changed', at: stamp(), personId: person.id, available: person.available, by: actor.name })
  if (person.available) assignPending(db)
  await writeDb(db)
  response.json(personView(person))
})
writeRoute('delete', '/api/people/:personId', allow('admin'), async (request, response) => {
  await removePeople(request.db, [request.params.personId], request.person)
  response.json({ ok: true })
})
writeRoute('post', '/api/requests', allow('admin', 'usher'), async (request, response) => {
  const { db, person } = request
  const body = request.body ?? {}
  const team = cleanText(body.team, 'Team', 50)
  if (!genders.includes(body.gender)) fail(400, 'Gender must be Male or Female')
  if (!needs.includes(body.need)) fail(400, 'Invalid request type')
  if (body.needsWudhu !== undefined && typeof body.needsWudhu !== 'boolean') fail(400, 'Wudhu must be true or false')
  if (body.needsWudhu === true && body.need !== 'Prayer') fail(400, 'Wudhu is available only with Prayer')
  // Screens opened before this choice existed send no count: they mean one participant.
  const personCount = body.personCount === undefined ? 1 : body.personCount
  if (!Number.isInteger(personCount) || personCount < 1 || personCount > maxParticipants) fail(400, 'Choose 1, 2 or 3 participants')
  if (body.note != null && typeof body.note !== 'string') fail(400, 'Note must be text')
  const note = (body.note ?? '').replace(/\r\n?/g, '\n').trim()
  if (note.length > maxNoteLength) fail(400, `Note must be at most ${maxNoteLength} characters`)
  // The screen sends its own id, so a retry after a lost response returns the request instead of a duplicate.
  const id = body.id ?? randomUUID()
  if (typeof id !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) fail(400, 'Invalid request id')
  const existing = db.requests.find((entry) => entry.id === id)
  if (existing) {
    if (existing.createdById !== person.id) fail(409, 'This request id is already in use')
    return response.json(existing)
  }
  const at = stamp()
  const item = {
    id, team, gender: body.gender, need: body.need, needsWudhu: body.needsWudhu ?? false, personCount, ...(note ? { note } : {}),
    status: 'pending', createdAt: at, createdById: person.id,
    events: [{ type: 'Request created', at, by: person.name }],
  }
  db.requests.push(item)
  autoAssign(db, item)
  db.events.push({ type: 'request_created', at, requestId: item.id, by: person.name })
  await writeDb(db)
  response.status(201).json(item)
})
writeRoute('patch', '/api/requests/:requestId', async (request, response) => {
  const { db, person } = request
  const item = db.requests.find((entry) => entry.id === request.params.requestId)
  if (!item) fail(404, 'Request not found')
  const body = request.body ?? {}
  const assignmentChange = Object.hasOwn(body, 'volunteerId')
  const statusChange = Object.hasOwn(body, 'status')
  if (assignmentChange === statusChange) fail(400, 'Provide either volunteerId or status')
  if (!activeStatuses.includes(item.status)) fail(409, 'This request is already closed')
  const at = stamp()
  if (assignmentChange) {
    if (person.role !== 'admin') fail(403, 'Only an admin can change assignments')
    if (item.status === 'picked_up') fail(409, 'Finish or cancel the picked-up request before changing its assignment')
    if (body.volunteerId !== null && typeof body.volunteerId !== 'string') fail(400, 'Invalid volunteer')
    const volunteerId = body.volunteerId || undefined
    if (volunteerId) {
      const volunteer = db.people.find((entry) => entry.id === volunteerId && entry.role === 'volunteer')
      if (!volunteer) fail(400, 'Volunteer not found')
      if (volunteer.gender !== item.gender) fail(400, 'Volunteer gender must match the request')
      if (!volunteer.available) fail(409, 'Volunteer is currently unavailable')
      // Like automatic assignment, a manual one never goes past the capacity the admin set.
      if (volunteer.id !== item.volunteerId && workload(db, volunteer) >= capacityOf(volunteer)) fail(409, `${volunteer.name} is already busy. Choose another volunteer or raise their capacity.`)
      item.volunteerId = volunteerId
      item.status = 'assigned'
      item.assignedAt = at
      addEvent(item, 'Reassigned manually', person.name, at)
    } else {
      clearAssignment(item)
      addEvent(item, 'Assignment removed', person.name, at)
    }
  } else {
    const nextStatus = body.status
    if (!['picked_up', 'done', 'cancelled'].includes(nextStatus)) fail(400, 'Invalid request status')
    if (nextStatus === 'cancelled') {
      if (person.role !== 'admin') fail(403, 'Only an admin can cancel requests')
      item.status = 'cancelled'
      item.cancelledAt = at
      addEvent(item, 'Request cancelled', person.name, at)
    } else {
      if (person.role !== 'admin' && !(person.role === 'volunteer' && item.volunteerId === person.id)) fail(403, 'Only the assigned volunteer or an admin can update this request')
      if (nextStatus === 'picked_up' && item.status !== 'assigned') fail(409, 'Only an assigned request can be picked up')
      if (nextStatus === 'done' && item.status !== 'picked_up') fail(409, 'Pick up the person before completing the request')
      item.status = nextStatus
      if (nextStatus === 'picked_up') item.pickedAt = at
      else item.doneAt = at
      addEvent(item, nextStatus === 'picked_up' ? 'Person picked up' : 'Request completed', person.name, at)
    }
    // A finished or cancelled request frees capacity; waiting requests are offered oldest first.
    if (['done', 'cancelled'].includes(item.status)) assignPending(db)
  }
  await writeDb(db)
  response.json(item)
})
writeRoute('post', '/api/emergency', allow('admin'), async (request, response) => {
  if (typeof request.body?.active !== 'boolean') fail(400, 'Emergency state must be true or false')
  const { db } = request
  db.emergency = request.body.active
  db.events.push({ type: db.emergency ? 'emergency_started' : 'emergency_stopped', at: stamp(), by: request.person.name })
  await writeDb(db)
  response.json({ active: db.emergency })
})
app.use('/api', (_request, response) => response.status(404).json({ error: 'Endpoint not found' }))
const frontendDirectory = process.env.FRONTEND_DIR ? path.resolve(process.env.FRONTEND_DIR) : path.resolve(projectDirectory, '../acpc-movement-frontend/dist')
if (fs.existsSync(path.join(frontendDirectory, 'index.html'))) {
  app.use(express.static(frontendDirectory))
  app.use((request, response, next) => {
    if (request.method === 'GET' && request.accepts('html')) response.sendFile(path.join(frontendDirectory, 'index.html'))
    else next()
  })
}
app.use((_request, response) => response.status(404).json({ error: 'Endpoint not found' }))
app.use((error, _request, response, _next) => {
  const status = error.status >= 400 && error.status < 500 ? error.status : 500
  response.status(status).json({ error: status === 500 ? 'Unable to read or save application data' : (error.type === 'entity.parse.failed' ? 'Invalid JSON body' : error.message) })
})

// Fail at startup if the configured data file cannot be read.
readDb()
if (!vercel) listen()
export default app

function listen() {
  const server = app.listen(port, host, () => {
    console.log(`Backend listening on http://localhost:${server.address().port}`)
  })
  let shuttingDown = false
  const shutdown = (exitCode = 0) => {
    if (shuttingDown) return
    shuttingDown = true
    delivery.stop()
    const deadline = setTimeout(() => { server.closeAllConnections(); process.exit(1) }, 10_000)
    deadline.unref()
    server.close(async (error) => {
      await store.close().catch(() => {})
      clearTimeout(deadline)
      process.exit(error ? 1 : exitCode)
    })
  }
  process.on('SIGTERM', () => shutdown())
  process.on('SIGINT', () => shutdown())
  if (store.kind === 'postgres') {
    const monitor = setInterval(() => {
      if (shuttingDown) return
      void store.health().catch(() => { console.error('PostgreSQL connection unavailable; shutting down so the service can restart.'); shutdown(1) })
    }, 10000)
    monitor.unref()
  }
}
