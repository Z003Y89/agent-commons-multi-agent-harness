#!/usr/bin/env node
import { exits } from './failure.ts'
import { run } from './run.ts'

let lost = false
let result:Awaited<ReturnType<typeof run>>|undefined
function settle() {
  if (!result) return
  process.exitCode = lost ? result.unwritten : result.code
  if (lost) process.stderr.write('error: standard output could not be written.' +
    (process.exitCode === exits.unknown ? ' Replay the write unchanged to obtain its result again.' : '') + '\n')
}
process.stdout.on('error', (error:NodeJS.ErrnoException) => {
  // A reader which closed the pipe chose to stop. Any other error lost a result that the caller expects.
  if (error.code === 'EPIPE' || lost) return
  lost = true
  settle()
})
process.stderr.on('error', () => {})
result = await run(process.argv.slice(2), process.env)
settle()
