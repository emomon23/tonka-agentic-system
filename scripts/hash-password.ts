// Prints OWNER_PASSWORD_HASH for a password read from stdin (never from the command line):
//   node scripts/hash-password.ts   (type the password, then Enter)
import { hashPassword } from '../src/connector/password.ts'

let input = ''
process.stdin.setEncoding('utf8')
for await (const chunk of process.stdin) {
  input += chunk
  if (input.includes('\n')) break
}
const pw = input.split('\n')[0]!.replace(/\r$/, '')
if (pw.length < 12) {
  console.error('use at least 12 characters')
  process.exit(1)
}
console.log(`OWNER_PASSWORD_HASH=${await hashPassword(pw)}`)
