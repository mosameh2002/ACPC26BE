import express from 'express'
import cors from 'cors'
import fs from 'node:fs'
import path from 'node:path'

const app = express()
const port = Number(process.env.PORT ?? 3001)
const dataFile = path.resolve('data.json')

app.use(cors())
app.use(express.json())

const readDb = () => JSON.parse(fs.readFileSync(dataFile, 'utf8'))
const writeDb = (db) => fs.writeFileSync(dataFile, JSON.stringify(db, null, 2))
const stamp = () => new Date().toISOString()
const id = () => crypto.randomUUID()

app.get('/api/health', (_request, response) => {
  response.json({ status: 'ok', service: 'acpc-movement-backend', timestamp: stamp() })
})

app.post('/api/login', (request, response) => {
  const db = readDb()
  const person = db.people.find((item) => item.role === request.body.role && item.passcode === request.body.passcode)
  if (!person) return response.status(401).json({ error: 'Invalid passcode' })
  response.json({ person })
})

app.get('/api/state', (_request, response) => {
  response.json(readDb())
})

app.post('/api/people', (request, response) => {
  const db = readDb()
  const person = { id: id(), name: request.body.name, passcode: request.body.passcode, gender: request.body.gender, role: request.body.role, available: true }
  db.people.push(person)
  db.events.push({ type: 'person_added', at: stamp(), personId: person.id })
  writeDb(db)
  response.status(201).json(person)
})

app.delete('/api/people/:personId', (request, response) => {
  const db = readDb()
  db.people = db.people.filter((person) => person.id !== request.params.personId)
  db.requests.forEach((item) => { if (item.volunteerId === request.params.personId) item.volunteerId = undefined })
  db.events.push({ type: 'person_deleted', at: stamp(), personId: request.params.personId })
  writeDb(db)
  response.json({ ok: true })
})

app.post('/api/requests', (request, response) => {
  const db = readDb()
  const at = stamp()
  const item = { id: id(), team: String(request.body.team), gender: request.body.gender, need: request.body.need, personCount: 1, status: 'pending', createdAt: at, events: [{ type: 'Request created', at, by: request.body.createdBy || 'Usher' }] }
  const available = db.people.filter((person) => person.role === 'volunteer' && person.available && person.gender === item.gender)
  available.sort((a, b) => db.requests.filter((entry) => entry.volunteerId === a.id && !['done', 'cancelled'].includes(entry.status)).length - db.requests.filter((entry) => entry.volunteerId === b.id && !['done', 'cancelled'].includes(entry.status)).length)
  if (available[0]) {
    item.volunteerId = available[0].id
    item.status = 'assigned'
    item.assignedAt = at
    item.events.push({ type: 'Assigned automatically', at, by: 'System' })
  }
  db.requests.push(item)
  db.events.push({ type: 'request_created', at, requestId: item.id })
  writeDb(db)
  response.status(201).json(item)
})

app.patch('/api/requests/:requestId', (request, response) => {
  const db = readDb()
  const item = db.requests.find((entry) => entry.id === request.params.requestId)
  if (!item) return response.status(404).json({ error: 'Request not found' })
  const at = stamp()
  if (request.body.volunteerId !== undefined) {
    item.volunteerId = request.body.volunteerId || undefined
    item.status = item.volunteerId ? 'assigned' : 'pending'
    item.assignedAt = item.volunteerId ? at : undefined
    item.events.push({ type: item.volunteerId ? 'Reassigned manually' : 'Assignment removed', at, by: request.body.by || 'Admin' })
  }
  if (request.body.status === 'picked_up') {
    item.status = 'picked_up'; item.pickedAt = at
    item.events.push({ type: 'Person picked up', at, by: request.body.by || 'Volunteer' })
  }
  if (request.body.status === 'done') {
    item.status = 'done'; item.doneAt = at
    item.events.push({ type: 'Request completed', at, by: request.body.by || 'Volunteer' })
  }
  if (request.body.status === 'cancelled') {
    item.status = 'cancelled'
    item.events.push({ type: 'Request cancelled', at, by: request.body.by || 'Admin' })
  }
  writeDb(db)
  response.json(item)
})

app.post('/api/emergency', (request, response) => {
  const db = readDb()
  db.emergency = Boolean(request.body.active)
  db.events.push({ type: db.emergency ? 'emergency_started' : 'emergency_stopped', at: stamp(), by: request.body.by || 'Admin' })
  writeDb(db)
  response.json({ active: db.emergency })
})

app.post('/api/people/bulk', (request, response) => {
  const db = readDb()
  const rows = Array.isArray(request.body.people) ? request.body.people : []
  const added = []
  const rejected = []

  rows.forEach((row) => {
    const name = String(row.name || '').trim()
    const passcode = String(row.passcode || '').trim()
    const gender = row.gender === 'Female' ? 'Female' : 'Male'

    if (!name || !passcode) {
      rejected.push({ row, reason: 'Name and passcode are required' })
      return
    }

    if (db.people.some((person) => person.passcode === passcode)) {
      rejected.push({ row, reason: 'Duplicate passcode' })
      return
    }

    const person = { id: id(), name, passcode, gender, role: 'volunteer', available: true }
    db.people.push(person)
    added.push(person)
  })

  db.events.push({ type: 'people_bulk_added', at: stamp(), count: added.length })
  writeDb(db)
  response.status(201).json({ added, rejected })
})

app.listen(port, () => {
  console.log(`Backend listening on http://localhost:${port}`)
})
