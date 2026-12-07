import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import pino, { type Logger } from 'pino'

export function createLogger(logsDir: string, level: string): Logger {
  mkdirSync(logsDir, { recursive: true })
  return pino(
    { level, redact: ['req.headers["x-webhook-secret"]', 'req.headers.authorization'] },
    pino.multistream([
      { stream: process.stdout, level: level as pino.Level },
      { stream: pino.destination({ dest: join(logsDir, 'service.log'), mkdir: true, sync: false }), level: level as pino.Level },
    ]),
  )
}
