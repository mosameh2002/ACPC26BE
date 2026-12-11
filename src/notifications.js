import { randomUUID } from 'node:crypto'
import * as webpush from 'web-push'

export const needLabel = (r) => r.need === 'Wudhu' || (r.need === 'Prayer' && r.needsWudhu) ? 'Prayer + Wudhu' : r.need
export function addNotifications(previous, next, actorId) {
  next.notifications ||= []
  next.subscriptions ||= []
  next.outbox ||= []
  const people = new Map(next.people.map((p) => [p.id, p]))
  const admins = next.people.filter((p) => p.role === 'admin').map((p) => p.id)
  const createdAt = new Date().toISOString()
  const emitted = new Set()
  const add = (ids, kind, title, body, requestId) => {
    for (const personId of new Set(ids.filter(Boolean))) {
      const key = `${personId}:${kind}:${requestId || ''}`
      if (!people.has(personId) || personId === actorId || emitted.has(key)) continue
      emitted.add(key)
      const item = { id: randomUUID(), personId, kind, title, body, createdAt, ...(requestId ? { requestId } : {}) }
      next.notifications.push(item)
      for (const subscription of next.subscriptions.filter((s) => s.personId === personId)) next.outbox.push({ id: randomUUID(), notificationId: item.id, subscriptionId: subscription.id, personId, attempts: 0, nextAttempt: Date.now() })
    }
  }
  const oldRequests = new Map(previous.requests.map((r) => [r.id, r]))
  for (const r of next.requests) {
    const old = oldRequests.get(r.id)
    const team = `Team ${r.team}`
    const details = `${r.gender} · ${needLabel(r)}`
    if (!old) add(admins, 'request_created', `${team} needs assistance`, `${details}. ${r.volunteerId ? 'A volunteer has been assigned.' : 'Waiting for an available volunteer.'}`, r.id)
    if ((!old || old.volunteerId !== r.volunteerId) && !['done', 'cancelled'].includes(r.status)) {
      if (old?.volunteerId) add([old.volunteerId], 'assignment_removed', `${team}: assignment updated`, 'This request is no longer assigned to you. Please check your current tasks.', r.id)
      if (r.volunteerId) {
        add([r.volunteerId], 'assignment', `New task: ${team}`, `${details}. Meet the participant, then mark Pick up.`, r.id)
        add([r.createdById], 'assignment_updated', `${team}: volunteer assigned`, `${people.get(r.volunteerId)?.name || 'An MC volunteer'} will handle this request. Follow its progress in My recent requests.`, r.id)
      } else if (old?.volunteerId) add([r.createdById, ...admins], 'assignment_updated', `${team}: waiting for a volunteer`, 'The previous assignment was removed. The request is waiting for an available MC volunteer.', r.id)
    }
    if (old && old.status !== r.status) {
      if (r.status === 'picked_up') add([r.createdById, ...admins], 'picked_up', `${team}: participant picked up`, 'The MC volunteer has met the participant. The request is now in progress.', r.id)
      if (r.status === 'done') add([r.createdById, ...admins], 'done', `${team}: request completed`, 'The participant is back and the MC volunteer has marked Done. Thank you for keeping things moving.', r.id)
      if (r.status === 'cancelled') add([r.createdById, r.volunteerId || old.volunteerId, ...admins], 'cancelled', `${team}: request cancelled`, 'This movement request has been cancelled. Please check your dashboard for current work.', r.id)
    }
  }
  if (Boolean(previous.emergency) !== Boolean(next.emergency)) {
    for (const p of next.people) add([p.id], next.emergency ? 'emergency' : 'emergency_cleared', next.emergency ? 'Emergency alert is active' : 'Emergency alert has ended', next.emergency
      ? p.role === 'volunteer' ? 'Be ready and stay fully focused. Check in with your coordinator and keep Pick up and Done up to date.' : p.role === 'usher' ? 'Stay alert and follow your coordinator’s instructions. Check participant details carefully before sending requests.' : 'An emergency alert is active. Monitor requests and coordinate with your team.'
      : 'The emergency alert has been cleared. Continue your assigned duties and follow your coordinator’s guidance.')
  }
  const counts = new Map()
  next.notifications = next.notifications.filter((n) => people.has(n.personId)).reverse().filter((n) => { const count = (counts.get(n.personId) || 0) + 1; counts.set(n.personId, count); return count <= 200 }).reverse()
  const kept = new Set(next.notifications.map((n) => n.id))
  next.subscriptions = next.subscriptions.filter((s) => people.has(s.personId))
  const subscriptions = new Set(next.subscriptions.map((s) => s.id))
  next.outbox = next.outbox.filter((job) => people.has(job.personId) && kept.has(job.notificationId) && subscriptions.has(job.subscriptionId)).slice(-5000)
}

export function validateSubscription(value) {
  const fail = () => { throw Object.assign(new Error('This notification subscription is not supported. Please enable notifications again in your browser.'), { status: 400 }) }
  if (!value || typeof value.endpoint !== 'string' || value.endpoint.length > 4096) fail()
  let url
  try { url = new URL(value.endpoint) } catch { fail() }
  const host = url.hostname.toLowerCase()
  const allowed = host === 'fcm.googleapis.com' || host === 'updates.push.services.mozilla.com' || host.endsWith('.push.apple.com') || host.endsWith('.notify.windows.com')
  if (!allowed || url.protocol !== 'https:' || url.username || url.password || (url.port && url.port !== '443') || url.hash) fail()
  const { p256dh, auth } = value.keys || {}
  if (typeof p256dh !== 'string' || typeof auth !== 'string' || !/^[\w-]+={0,2}$/.test(p256dh) || !/^[\w-]+={0,2}$/.test(auth)) fail()
  const publicKey = Buffer.from(p256dh, 'base64url')
  if (publicKey.length !== 65 || publicKey[0] !== 4 || Buffer.from(auth, 'base64url').length !== 16) fail()
  return { endpoint: url.href, keys: { p256dh, auth }, expirationTime: typeof value.expirationTime === 'number' ? value.expirationTime : null }
}

export async function ensurePushKeys(store) {
  return store.serial(async () => {
    const db = store.read()
    if (!db.pushKeys) { db.pushKeys = webpush.generateVAPIDKeys(); await store.save(db) }
    return db.pushKeys.publicKey
  })
}

export function createDeliveryWorker(store, { send = (subscription, payload, options) => webpush.sendNotification(subscription, payload, options), subject = process.env.VAPID_SUBJECT || 'https://github.com/mosameh2002/ACPC26BE' } = {}) {
  let running = false, stopped = false
  const tick = async () => {
    if (running || stopped) return
    running = true
    try {
      for (let count = 0; count < 10 && !stopped; count += 1) {
        const selected = await store.serial(async () => {
          const db = store.read()
          const job = db.outbox?.find((j) => j.nextAttempt <= Date.now())
          if (!job) return null
          const item = db.notifications?.find((n) => n.id === job.notificationId && n.personId === job.personId)
          const subscription = db.subscriptions?.find((s) => s.id === job.subscriptionId && s.personId === job.personId)
          if (!item || !subscription || !db.people.some((p) => p.id === job.personId) || !db.pushKeys || Date.now() - Date.parse(item.createdAt) > 3600000) {
            db.outbox = db.outbox.filter((j) => j.id !== job.id); await store.save(db); return { skipped: true }
          }
          job.attempts += 1; job.nextAttempt = Date.now() + Math.min(300000, 5000 * 2 ** job.attempts)
          await store.save(db)
          return { job, item, subscription, keys: db.pushKeys }
        })
        if (!selected) break
        if (selected.skipped) continue
        let error
        try {
          const { item, subscription, keys } = selected
          await send(subscription.subscription, JSON.stringify({ id: item.id, title: item.title, body: item.body, kind: item.kind, createdAt: item.createdAt, url: '/#notifications', tag: `acpc-${item.id}` }), { vapidDetails: { subject, publicKey: keys.publicKey, privateKey: keys.privateKey }, TTL: 300, urgency: item.kind === 'emergency' ? 'high' : 'normal', timeout: 5000 })
        } catch (caught) { error = caught }
        await store.serial(async () => {
          const db = store.read()
          const expired = error && [404, 410].includes(error.statusCode)
          if (expired) db.subscriptions = (db.subscriptions || []).filter((s) => s.id !== selected.subscription.id)
          db.outbox = (db.outbox || []).filter((job) => expired ? job.subscriptionId !== selected.subscription.id : job.id !== selected.job.id || (error && selected.job.attempts < 5))
          await store.save(db)
        })
      }
    } catch { /* A later tick retries after a temporary database or delivery failure. */ }
    finally { running = false }
  }
  const interval = setInterval(() => { void tick() }, 5000)
  interval.unref()
  return { tick, stop() { stopped = true; clearInterval(interval) } }
}
