import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { initializeDatabase } from '../src/bootstrap.js'
import { resolveDataFile } from '../src/config.js'
import { createLoginThrottle } from '../src/login-throttle.js'

function temporaryDatabase(t) {
  const root = path.resolve(os.tmpdir())
  const directory = fs.mkdtempSync(path.join(root, 'acpc-bootstrap-test-'))
  t.after(() => {
    const target = path.resolve(directory)
    assert.equal(path.dirname(target), root)
    assert.ok(path.basename(target).startsWith('acpc-bootstrap-test-'))
    fs.rmSync(target, { recursive: true, force: true })
  })
  return path.join(directory, 'nested', 'database.json')
}

test('fresh production initialization creates one admin with the exact four-digit code and no sample accounts', (t) => {
  const dataFile = temporaryDatabase(t)
  const env = { NODE_ENV: 'production', DATA_FILE: dataFile, INITIAL_ADMIN_NAME: '  Contest Admin  ', INITIAL_ADMIN_PASSCODE: '0042' }
  assert.deepEqual(initializeDatabase(env), { dataFile, created: true })
  const db = JSON.parse(fs.readFileSync(dataFile, 'utf8'))
  assert.equal(db.people.length, 1)
  assert.equal(db.people[0].name, 'Contest Admin')
  assert.equal(db.people[0].role, 'admin')
  assert.equal(db.people[0].passcode, '0042')
  assert.match(db.people[0].id, /^[a-f0-9-]{36}$/)
  assert.deepEqual(db.requests, [])
  assert.equal(db.emergency, false)
  const original = fs.readFileSync(dataFile)
  // Initialization settings are first-run only; neither changes nor removal reset accounts.
  assert.equal(initializeDatabase({ ...env, INITIAL_ADMIN_NAME: 'Replacement', INITIAL_ADMIN_PASSCODE: '1234' }).created, false)
  assert.equal(initializeDatabase({ NODE_ENV: 'production', DATA_FILE: dataFile }).created, false)
  assert.deepEqual(fs.readFileSync(dataFile), original)
})

test('production requires an explicit data file and valid initial credentials before any write', (t) => {
  const dataFile = temporaryDatabase(t)
  for (const DATA_FILE of [undefined, '', '   ']) {
    assert.throws(() => initializeDatabase({ NODE_ENV: 'production', DATA_FILE }), /DATA_FILE is required/)
  }
  const env = { NODE_ENV: 'production', DATA_FILE: dataFile, INITIAL_ADMIN_NAME: 'Admin', INITIAL_ADMIN_PASSCODE: '4567' }
  for (const INITIAL_ADMIN_NAME of [undefined, '', '  ', 'a'.repeat(101)]) {
    assert.throws(() => initializeDatabase({ ...env, INITIAL_ADMIN_NAME }), /INITIAL_ADMIN_NAME/)
    assert.equal(fs.existsSync(dataFile), false)
  }
  for (const INITIAL_ADMIN_PASSCODE of [undefined, '', '123', '12345', '12ab', ' 1234', '1234 ']) {
    assert.throws(() => initializeDatabase({ ...env, INITIAL_ADMIN_PASSCODE }), /exactly four digits/)
    assert.equal(fs.existsSync(dataFile), false)
  }
  assert.equal(path.basename(resolveDataFile({ NODE_ENV: 'development' })), 'data.json')
})

test('invalid existing databases are rejected without replacement', (t) => {
  const dataFile = temporaryDatabase(t)
  fs.mkdirSync(path.dirname(dataFile), { recursive: true })
  const env = { NODE_ENV: 'production', DATA_FILE: dataFile, INITIAL_ADMIN_NAME: 'Admin', INITIAL_ADMIN_PASSCODE: '4567' }
  for (const original of ['{broken', '{}', '{"people":[]}']) {
    fs.writeFileSync(dataFile, original)
    assert.throws(() => initializeDatabase(env), /file was not changed/)
    assert.equal(fs.readFileSync(dataFile, 'utf8'), original)
  }
})

test('bootstrap CLI reports missing setup without printing credentials or touching data', (t) => {
  const dataFile = temporaryDatabase(t)
  const script = fileURLToPath(new URL('../src/bootstrap.js', import.meta.url))
  const result = spawnSync(process.execPath, [script], {
    env: { ...process.env, NODE_ENV: 'production', DATA_FILE: dataFile, INITIAL_ADMIN_NAME: 'Admin', INITIAL_ADMIN_PASSCODE: 'invalid-private-value' },
    encoding: 'utf8', windowsHide: true,
  })
  assert.equal(result.status, 1)
  assert.match(result.stderr, /INITIAL_ADMIN_PASSCODE/)
  assert.equal(`${result.stdout}${result.stderr}`.includes('invalid-private-value'), false)
  assert.equal(fs.existsSync(dataFile), false)
})

test('login throttling expires per-IP failures and bounds memory without evicting blocked peers', () => {
  let time = 0
  const throttle = createLoginThrottle({ maxFailures: 2, windowMs: 10_000, maxEntries: 2, now: () => time })
  assert.equal(throttle.retryAfter('a'), 0)
  throttle.recordFailure('a')
  assert.equal(throttle.retryAfter('a'), 0)
  throttle.recordFailure('a')
  assert.equal(throttle.retryAfter('a'), 10)
  assert.equal(throttle.retryAfter('b'), 0)
  throttle.recordFailure('b')
  assert.equal(throttle.retryAfter('new-address'), 10)
  assert.equal(throttle.retryAfter('a'), 10)
  time = 9_001
  assert.equal(throttle.retryAfter('a'), 1)
  time = 10_000
  assert.equal(throttle.retryAfter('new-address'), 0)
  assert.equal(throttle.retryAfter('a'), 0)
  throttle.recordFailure('new-address')
  assert.equal(throttle.retryAfter('new-address'), 0)
})
