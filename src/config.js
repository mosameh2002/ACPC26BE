import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const projectDirectory = fileURLToPath(new URL('../', import.meta.url))

export function resolveDataFile(env = process.env) {
  const configured = env.DATA_FILE?.trim()
  if (env.NODE_ENV === 'production' && !configured) {
    throw new Error('DATA_FILE is required in production. Set it to a file inside the persistent data volume.')
  }
  return configured ? path.resolve(configured) : path.join(projectDirectory, 'data.json')
}
