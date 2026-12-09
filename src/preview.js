import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const frontend = fileURLToPath(new URL('../../acpc-movement-frontend/dist/index.html', import.meta.url))
if (!fs.existsSync(frontend)) throw new Error('Build the frontend with npm run build before starting the preview.')

// Keep local preview accounts and changes across restarts, separate from live data.
const dataFile = process.env.DATA_FILE ? path.resolve(process.env.DATA_FILE) : fileURLToPath(new URL('../preview-data.json', import.meta.url))
const passcodes = { admin: '3404', volunteer: '2613', usher: '2984' }
const people = [
  { id: 'preview-admin', name: 'Preview Admin', role: 'admin', gender: 'Male', passcode: passcodes.admin, available: true },
  { id: 'preview-usher', name: 'Preview Usher', role: 'usher', gender: 'Male', passcode: passcodes.usher, available: true },
  { id: 'preview-mc', name: 'Preview MC', role: 'volunteer', gender: 'Male', passcode: passcodes.volunteer, available: true },
  { id: 'preview-mc-female', name: 'Preview MC 2', role: 'volunteer', gender: 'Female', passcode: '5827', available: false },
]
const now = Date.now()
const at = (minutesAgo) => new Date(now - minutesAgo * 60_000).toISOString()
const movement = (id, team, gender, need, status, minutesAgo, needsWudhu = false) => {
  const item = { id, team, gender, need, needsWudhu, personCount: 1, status, createdById: 'preview-usher', createdAt: at(minutesAgo), events: [{ type: 'Request created', at: at(minutesAgo), by: 'Preview Usher' }] }
  if (status !== 'pending') {
    item.volunteerId = 'preview-mc'
    item.assignedAt = at(minutesAgo - 0.1)
    item.events.push({ type: 'Assigned automatically', at: item.assignedAt, by: 'System' })
  }
  if (status === 'picked_up' || status === 'done') {
    item.pickedAt = at(minutesAgo - 1)
    item.events.push({ type: 'Person picked up', at: item.pickedAt, by: 'Preview MC' })
  }
  if (status === 'done') {
    item.doneAt = at(minutesAgo - 5)
    item.events.push({ type: 'Request completed', at: item.doneAt, by: 'Preview MC' })
  }
  return item
}
const requests = [
  movement('preview-completed', '114', 'Male', 'Smoking', 'done', 35),
  movement('preview-picked-up', '205', 'Male', 'Prayer', 'picked_up', 3),
  movement('preview-pending', '310', 'Female', 'Prayer', 'pending', 2, true),
  movement('preview-assigned', '101', 'Male', 'Bathroom', 'assigned', 1),
]
process.env.DATA_FILE = dataFile
process.env.PORT ??= '3002'
if (!fs.existsSync(dataFile)) {
  fs.mkdirSync(path.dirname(dataFile), { recursive: true })
  fs.writeFileSync(dataFile, JSON.stringify({ people, requests, emergency: false, events: [] }, null, 2), { mode: 0o600, flag: 'wx' })
  console.log(`Initial preview passcodes: ${JSON.stringify(passcodes)}`)
}
console.log(`Local preview data: ${dataFile}`)
console.log('Team members, requests, and changes are saved across restarts. Live data.json is unchanged.')
await import('./server.js')
