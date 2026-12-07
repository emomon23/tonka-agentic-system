import nodemailer from 'nodemailer'
import type { Logger } from 'pino'
import { brand } from './brand.js'

// Milestone notifications by email (Gmail SMTP with an app password). Without SMTP
// settings, notifications are only logged.

// `client` is a separate, plainer message (no costs or internal errors) for the
// project's client owner and teammates; the owner still gets the full one.
export interface ClientNote {
  to: string[]
  text: string
}

export interface Notifier {
  notify(subject: string, text: string, client?: ClientNote): Promise<void>
}

export function createNotifier(opts: { user?: string; pass?: string; to?: string; host?: string; port?: number; log: Logger }): Notifier {
  if (!opts.user || !opts.pass || !opts.to) {
    return {
      notify: async (subject, _text, client) =>
        opts.log.info({ subject, clients: client?.to.length ?? 0 }, 'notification (email not configured)'),
    }
  }
  const transport = nodemailer.createTransport({
    host: opts.host ?? 'smtp.gmail.com',
    port: opts.port ?? 465,
    secure: (opts.port ?? 465) === 465,
    auth: { user: opts.user, pass: opts.pass },
  })
  return {
    async notify(subject, text, client) {
      const from = `${brand.product} <${opts.user}>`
      try {
        await transport.sendMail({ from, to: opts.to, subject: `[${brand.short}] ${subject}`, text })
        opts.log.info({ subject }, 'notification sent')
      } catch (e) {
        opts.log.warn({ subject, err: (e as Error).message }, 'notification failed')
      }
      const to = (client?.to ?? []).filter((a) => a.toLowerCase() !== opts.to!.toLowerCase())
      if (!client || !to.length) return
      try {
        // Bcc, so clients don't see each other's addresses.
        await transport.sendMail({ from, to: opts.user, bcc: to, subject: `[${brand.operator}] ${subject}`, text: client.text })
        opts.log.info({ subject, clients: to.length }, 'client notification sent')
      } catch (e) {
        opts.log.warn({ subject, err: (e as Error).message }, 'client notification failed')
      }
    },
  }
}
