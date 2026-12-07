// Minimal Google Drive v3 client (plain fetch, no googleapis dependency) for the Google
// Drive story tracker: folders, Google Docs written from HTML and read back as HTML,
// and comments. Authenticates as the owner with an OAuth refresh token
// (granted once through /admin/google-drive/connect).

export const FOLDER_MIME = 'application/vnd.google-apps.folder'
export const DOC_MIME = 'application/vnd.google-apps.document'
const API = 'https://www.googleapis.com/drive/v3'
const UPLOAD = 'https://www.googleapis.com/upload/drive/v3'
export const TOKEN_URL = 'https://oauth2.googleapis.com/token'

export class DriveError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message)
  }
}

export interface DriveFile {
  id: string
  name: string
  mimeType: string
  parents?: string[]
  trashed?: boolean
  modifiedTime?: string
  webViewLink?: string
}

export interface DriveApi {
  createFolder(name: string, parentId?: string): Promise<DriveFile>
  // Creates a Google Doc from HTML (Drive converts it).
  createDoc(name: string, html: string, parentId: string): Promise<DriveFile>
  // Replaces a Google Doc's content with HTML.
  replaceDoc(fileId: string, html: string): Promise<void>
  exportHtml(fileId: string): Promise<string>
  // null if the file does not exist or we can't see it.
  getFile(fileId: string): Promise<DriveFile | null>
  rename(fileId: string, name: string): Promise<void>
  trash(fileId: string): Promise<void>
  addComment(fileId: string, text: string): Promise<void>
}

type Fetch = typeof fetch

export function createDriveApi(opts: {
  clientId: string
  clientSecret: string
  refreshToken: () => string | undefined
  fetchImpl?: Fetch
}): DriveApi {
  const f = opts.fetchImpl ?? fetch
  let cached: { token: string; until: number; for: string } | null = null

  async function accessToken(): Promise<string> {
    const refresh = opts.refreshToken()
    if (!refresh) throw new DriveError('Google Drive is not connected (open /admin/google-drive/connect as the owner)', 401)
    if (cached && cached.for === refresh && cached.until > Date.now() + 60_000) return cached.token
    const res = await f(TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: refresh, client_id: opts.clientId, client_secret: opts.clientSecret }),
    })
    const body = (await res.json().catch(() => ({}))) as { access_token?: string; expires_in?: number; error?: string }
    if (!res.ok || !body.access_token) throw new DriveError(`Google token refresh failed: ${body.error ?? res.status}`, res.status)
    cached = { token: body.access_token, until: Date.now() + (body.expires_in ?? 3600) * 1000, for: refresh }
    return cached.token
  }

  async function call<T>(url: string, init: { method?: string; json?: unknown; body?: BodyInit; contentType?: string } = {}, raw = false): Promise<T> {
    const headers: Record<string, string> = { Authorization: `Bearer ${await accessToken()}` }
    let body = init.body
    if (init.json !== undefined) {
      headers['Content-Type'] = 'application/json'
      body = JSON.stringify(init.json)
    } else if (init.contentType) headers['Content-Type'] = init.contentType
    const res = await f(url, { method: init.method ?? 'GET', headers, body })
    if (!res.ok) {
      const text = await res.text().catch(() => '')
      throw new DriveError(`Drive ${init.method ?? 'GET'} ${url.replace(/\?.*/, '')} failed: ${res.status} ${text.slice(0, 300)}`, res.status)
    }
    return (raw ? await res.text() : await res.json()) as T
  }

  const FIELDS = 'id,name,mimeType,parents,trashed,modifiedTime,webViewLink'

  function multipart(meta: Record<string, unknown>, html: string): { body: string; contentType: string } {
    const boundary = `tonka${Math.random().toString(16).slice(2)}`
    const body =
      `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(meta)}\r\n` +
      `--${boundary}\r\nContent-Type: text/html; charset=UTF-8\r\n\r\n${html}\r\n--${boundary}--`
    return { body, contentType: `multipart/related; boundary=${boundary}` }
  }

  return {
    createFolder: (name, parentId) =>
      call<DriveFile>(`${API}/files?fields=${FIELDS}`, { method: 'POST', json: { name, mimeType: FOLDER_MIME, ...(parentId ? { parents: [parentId] } : {}) } }),
    createDoc: (name, html, parentId) => {
      const m = multipart({ name, mimeType: DOC_MIME, parents: [parentId] }, html)
      return call<DriveFile>(`${UPLOAD}/files?uploadType=multipart&fields=${FIELDS}`, { method: 'POST', body: m.body, contentType: m.contentType })
    },
    async replaceDoc(fileId, html) {
      await call(`${UPLOAD}/files/${encodeURIComponent(fileId)}?uploadType=media&fields=id`, { method: 'PATCH', body: html, contentType: 'text/html; charset=UTF-8' })
    },
    exportHtml: (fileId) => call<string>(`${API}/files/${encodeURIComponent(fileId)}/export?mimeType=text%2Fhtml`, {}, true),
    async getFile(fileId) {
      try {
        return await call<DriveFile>(`${API}/files/${encodeURIComponent(fileId)}?fields=${FIELDS}`)
      } catch (e) {
        if (e instanceof DriveError && (e.status === 404 || e.status === 403)) return null
        throw e
      }
    },
    async rename(fileId, name) {
      await call(`${API}/files/${encodeURIComponent(fileId)}?fields=id`, { method: 'PATCH', json: { name } })
    },
    async trash(fileId) {
      await call(`${API}/files/${encodeURIComponent(fileId)}?fields=id`, { method: 'PATCH', json: { trashed: true } })
    },
    async addComment(fileId, text) {
      await call(`${API}/files/${encodeURIComponent(fileId)}/comments?fields=id`, { method: 'POST', json: { content: text.slice(0, 30_000) } })
    },
  }
}
