import { initializeDatabase } from './bootstrap.js'

try {
  const result = initializeDatabase()
  console.log(`${result.created ? 'Created' : 'Using existing'} database: ${result.dataFile}`)
  await import('./server.js')
} catch (error) {
  console.error(`Startup failed: ${error.message}`)
  process.exitCode = 1
}
