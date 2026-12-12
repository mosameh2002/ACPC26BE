// One bounded, process-local failure counter per key (the caller combines a role group and the peer IP).
export function createLoginThrottle({ maxFailures = 10, windowMs = 15 * 60_000, maxEntries = 10_000, now = Date.now } = {}) {
  const failures = new Map()
  const secondsLeft = (expiresAt, current) => Math.max(1, Math.ceil((expiresAt - current) / 1000))
  const currentEntry = (ip, current) => {
    const entry = failures.get(ip)
    if (entry && entry.expiresAt <= current) { failures.delete(ip); return undefined }
    return entry
  }
  return {
    retryAfter(ip, limit = maxFailures) {
      const current = now()
      const entry = currentEntry(ip, current)
      if (entry) return entry.count >= limit ? secondsLeft(entry.expiresAt, current) : 0
      if (failures.size >= maxEntries) {
        let earliestExpiry = Infinity
        for (const [key, value] of failures) {
          if (value.expiresAt <= current) failures.delete(key)
          else earliestExpiry = Math.min(earliestExpiry, value.expiresAt)
        }
        // Do not evict an active block to make room for a new address.
        if (failures.size >= maxEntries) return secondsLeft(earliestExpiry, current)
      }
      return 0
    },
    recordFailure(ip) {
      const current = now()
      const entry = currentEntry(ip, current)
      if (entry) entry.count += 1
      else if (failures.size < maxEntries) failures.set(ip, { count: 1, expiresAt: current + windowMs })
    },
  }
}
