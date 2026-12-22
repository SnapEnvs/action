import { access } from './index.mjs'

access(true).catch((error) => {
  console.error(error.message)
  process.exitCode = 1
})
