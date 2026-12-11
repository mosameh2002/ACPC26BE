import { readFile, writeFile } from 'node:fs/promises'
import { randomBytes, randomInt } from 'node:crypto'
const template = await readFile(new URL('../.env.example', import.meta.url), 'utf8')
const contents = template.replace(/^INITIAL_ADMIN_PASSCODE=$/m, `INITIAL_ADMIN_PASSCODE=${randomInt(1000, 10000)}`)
  .replace(/^DB_PASSWORD=$/m, `DB_PASSWORD=${randomBytes(32).toString('hex')}`)
  .replace(/^DB_ADMIN_PASSWORD=$/m, `DB_ADMIN_PASSWORD=${randomBytes(32).toString('hex')}`)
try {
  await writeFile(new URL('../.env', import.meta.url), contents, { flag: 'wx', mode: 0o600 })
  console.log('Created private .env. Set DOMAIN and check INITIAL_ADMIN_NAME. Your generated four-digit admin code is in INITIAL_ADMIN_PASSCODE. Do not share the other secrets.')
} catch (error) {
  if (error.code === 'EEXIST') console.error('.env already exists; it was not changed.')
  else console.error(`Could not create .env: ${error.code || error.message}`)
  process.exitCode = 1
}
