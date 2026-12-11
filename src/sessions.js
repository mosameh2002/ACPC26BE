// Sign-in sessions for a single always-on process. Shared hosting keeps them in PostgreSQL instead.
export function createMemorySessions() {
  const sessions = new Map()
  return {
    async get(token) {
      const session = sessions.get(token)
      if (session && session.expiresAt <= Date.now()) { sessions.delete(token); return undefined }
      return session
    },
    async create(token, session) {
      for (const [key, { expiresAt }] of sessions) if (expiresAt <= Date.now()) sessions.delete(key)
      sessions.set(token, session)
    },
    async delete(token) { sessions.delete(token) },
    async deletePeople(ids) { for (const [token, { personId }] of sessions) if (ids.includes(personId)) sessions.delete(token) },
  }
}
