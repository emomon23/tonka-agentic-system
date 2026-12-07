// Text helpers shared by trackers that keep the description and the acceptance criteria
// in one body (Jira, GitHub Issues): an "Acceptance criteria" heading (HTML <h1-6>, a
// markdown "## ...", or Jira's "h2. ...") starts the criteria and runs to the next heading.

const AC = /acceptance\s+criteria/i
const plain = (s: string) => s.replace(/<[^>]+>/g, '').trim()

export function splitAcceptance(body: string): { description: string; acceptance: string } {
  // HTML headings
  const heading = /<(h[1-6])[^>]*>((?:(?!<\/h[1-6]>)[\s\S])*)<\/\1>/gi
  for (let m = heading.exec(body); m; m = heading.exec(body)) {
    if (!AC.test(plain(m[2]!))) continue
    const after = body.slice(m.index + m[0].length)
    const next = /<h[1-6][^>]*>/i.exec(after)
    return {
      description: (body.slice(0, m.index) + (next ? after.slice(next.index) : '')).trim(),
      acceptance: (next ? after.slice(0, next.index) : after).trim(),
    }
  }
  // Markdown / Jira wiki headings, one per line
  // A Jira heading ("h2. ...") ends at the next Jira heading only: in Jira wiki markup a
  // line starting with "# " is a numbered list item, not a heading.
  const lines = body.split('\n')
  const md = (l: string) => /^\s{0,3}#{1,6}\s/.test(l)
  const jira = (l: string) => /^\s{0,3}h[1-6]\.\s/.test(l)
  const at = lines.findIndex((l) => (md(l) || jira(l)) && AC.test(l))
  if (at >= 0) {
    const isHeading = jira(lines[at]!) ? jira : md
    let end = lines.findIndex((l, i) => i > at && isHeading(l))
    if (end < 0) end = lines.length
    return {
      description: [...lines.slice(0, at), ...lines.slice(end)].join('\n').trim(),
      acceptance: lines.slice(at + 1, end).join('\n').trim(),
    }
  }
  return { description: body.trim(), acceptance: '' }
}

export function joinAcceptance(description: string, acceptance?: string): string {
  return acceptance?.trim() ? `${description}<h2>Acceptance criteria</h2>${acceptance}` : description
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'", apos: "'", nbsp: ' ' }
const decode = (s: string) => s.replace(/&(amp|lt|gt|quot|#39|apos|nbsp);/g, (_, e: string) => ENTITIES[e]!)

// HTML (what the engine writes) to Jira wiki markup (what Jira's v2 API stores). Covers
// what the engine produces: paragraphs, line breaks, bold/italic/code, links, headings,
// lists, pre blocks and rules. Anything else is reduced to its text.
export function htmlToJiraWiki(html: string): string {
  let s = html.replace(/\r/g, '')
  s = s.replace(/<pre[^>]*>([\s\S]*?)<\/pre>/gi, (_, t: string) => `\n{noformat}\n${decode(t.replace(/<[^>]+>/g, ''))}\n{noformat}\n`)
  s = s.replace(/<h([1-6])[^>]*>([\s\S]*?)<\/h\1>/gi, (_, n: string, t: string) => `\nh${n}. ${plain(t)}\n`)
  s = s.replace(/<(ol|ul)[^>]*>([\s\S]*?)<\/\1>/gi, (_, kind: string, items: string) => {
    const mark = kind.toLowerCase() === 'ol' ? '#' : '*'
    const lis = [...items.matchAll(/<li[^>]*>([\s\S]*?)<\/li>/gi)].map((m) => `${mark} ${m[1]!.trim()}`)
    return `\n${lis.join('\n')}\n`
  })
  s = s.replace(/<a [^>]*href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/gi, (_, href: string, t: string) => `[${plain(t) || href}|${decode(href)}]`)
  s = s.replace(/<(b|strong)>([\s\S]*?)<\/\1>/gi, '*$2*')
  s = s.replace(/<(i|em)>([\s\S]*?)<\/\1>/gi, '_$2_')
  s = s.replace(/<code>([\s\S]*?)<\/code>/gi, '{{$1}}')
  s = s.replace(/<hr\s*\/?>/gi, '\n----\n')
  s = s.replace(/<br\s*\/?>/gi, '\n')
  s = s.replace(/<\/p>\s*/gi, '\n\n').replace(/<p[^>]*>/gi, '')
  s = s.replace(/<[^>]+>/g, '')
  return decode(s)
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}
