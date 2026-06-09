import { Hono } from 'jsr:@hono/hono'

const FUNCTION_NAME = 'webdav'
const app = new Hono().basePath(`/${FUNCTION_NAME}`)

const CRT_SH_URL = 'https://crt.sh/?q=%25.{tld}&output=json'
const CRT_TIMEOUT = 40000
const OG_TIMEOUT = 8000
const BUCKET = 'tld-cache'

const supabaseUrl = Deno.env.get('SUPABASE_URL')!
const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!

const storageHeaders: Record<string, string> = {
  'apikey': serviceRoleKey,
  'Authorization': `Bearer ${serviceRoleKey}`,
}

const POPULAR_TLDS = [
  '.com', '.net', '.org', '.io', '.br', '.dev', '.app', '.co',
  '.xyz', '.me', '.ai', '.cc', '.tv', '.us', '.uk', '.de',
  '.fr', '.es', '.it', '.nl',
]

function tldIndexKey(tld: string): string {
  return `${tld.replace(/^\./, '')}/index.json`
}

function domainToKey(domain: string): string {
  const parts = domain.split('.').reverse()
  const last = parts[parts.length - 1]
  const dir = parts.slice(0, -1).join('/')
  return dir ? `${dir}/${last}.json` : `${last}.json`
}

function keyToDomain(key: string): string {
  const noExt = key.replace(/\.json$/, '')
  const parts = noExt.split('/')
  return [...parts].reverse().join('.')
}

function storagePublicUrl(key: string): string {
  return `${supabaseUrl}/storage/v1/object/public/${BUCKET}/${key}`
}

async function existsInStorage(url: string): Promise<boolean> {
  try {
    const res = await fetch(url, { method: 'HEAD', signal: AbortSignal.timeout(3000) })
    return res.ok
  } catch {
    return false
  }
}

type TldFile = { name: string; isFolder: boolean }

async function uploadJson(key: string, body: string): Promise<boolean> {
  const url = `${supabaseUrl}/storage/v1/object/${BUCKET}/${key}`
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      ...storageHeaders,
      'Content-Type': 'application/octet-stream',
      'x-upsert': 'true',
      'cache-control': 'no-cache',
    },
    body: new TextEncoder().encode(body),
    signal: AbortSignal.timeout(15000),
  })
  if (!res.ok) {
    const text = await res.text()
    console.error(`Upload failed for ${key}: ${res.status} ${text}`)
    return false
  }
  return true
}

async function uploadTldCache(tld: string, files: TldFile[]): Promise<void> {
  const key = tldIndexKey(tld)
  const body = JSON.stringify({ files, ts: Date.now() })
  const ok = await uploadJson(key, body)
  if (ok) console.log(`Uploaded ${files.length} domains for ${tld}`)
}

function parseOgMeta(html: string): Record<string, string> {
  const og: Record<string, string> = {}
  const re1 = /<meta[^>]*property=["']og:([^"']+)["'][^>]*content=["']([^"']*?)["']/gi
  const re2 = /<meta[^>]*content=["']([^"']*?)["'][^>]*property=["']og:([^"']+)["']/gi
  let m
  while ((m = re1.exec(html)) !== null) og[m[1]] = m[2]
  while ((m = re2.exec(html)) !== null) og[m[2]] = m[1]
  if (!og['title']) {
    const tm = html.match(/<title[^>]*>([^<]+)<\/title>/i)
    if (tm) og['title'] = tm[1].trim()
  }
  return og
}

async function fetchOgData(domain: string): Promise<Record<string, string> | null> {
  try {
    const res = await fetch(`https://${domain}`, {
      signal: AbortSignal.timeout(OG_TIMEOUT),
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; dndav/1.0)' },
      redirect: 'follow',
    })
    if (!res.ok) return null
    const html = await res.text()
    return parseOgMeta(html)
  } catch (e) {
    console.error(`OG fetch failed for ${domain}:`, (e as Error).message)
    return null
  }
}

async function fetchAndCacheTld(tld: string): Promise<boolean> {
  const bareTld = tld.replace(/^\./, '')
  const url = CRT_SH_URL.replace('{tld}', bareTld)
  console.log(`Fetching crt.sh for ${tld}...`)
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(CRT_TIMEOUT) })
    if (!res.ok) {
      console.error(`crt.sh returned ${res.status} for ${tld}`)
      return false
    }
    const data = await res.json() as Array<{ common_name?: string; name_value?: string }>
    console.log(`Got ${data.length} certs for ${tld}`)

    const allNames = new Set<string>()
    for (const cert of data) {
      if (cert.common_name) allNames.add(cert.common_name)
      if (cert.name_value) {
        for (const name of cert.name_value.split('\n')) {
          if (name) allNames.add(name)
        }
      }
    }

    const files = [...allNames].sort()
      .filter(name => /^[a-zA-Z0-9._\-*]+$/.test(name))
      .map(name => ({ name, isFolder: name.includes('*') }))

    await uploadTldCache(tld, files)
    return true
  } catch (e) {
    console.error(`crt.sh fetch failed for ${tld}:`, (e as Error).message)
    return false
  }
}

let warmingStarted = false
function warmCache() {
  if (warmingStarted) return
  warmingStarted = true
  for (const tld of POPULAR_TLDS) {
    const key = tldIndexKey(tld)
    existsInStorage(storagePublicUrl(key)).then(async (exists) => {
      if (!exists) {
        console.log(`Warm: ${tld}`)
        await fetchAndCacheTld(tld)
      }
    }).catch(() => {})
  }
}

function parseIndexPath(urlPath: string): string | null {
  const prefix = `/${FUNCTION_NAME}/`
  if (!urlPath.startsWith(prefix)) return null
  const rest = urlPath.slice(prefix.length)
  const match = rest.match(/^([a-z0-9]+)\/index\.json$/)
  if (!match) return null
  return '.' + match[1]
}

function parseOgPath(urlPath: string): { key: string; domain: string } | null {
  const prefix = `/${FUNCTION_NAME}/`
  if (!urlPath.startsWith(prefix)) return null
  const rest = urlPath.slice(prefix.length)
  const match = rest.match(/^(.+\/[a-z0-9]+)\.json$/)
  if (!match) return null
  const key = match[1] + '.json'
  if (key.endsWith('/index.json')) return null
  const domain = keyToDomain(key)
  if (!/^[a-z0-9._\-]+$/.test(domain)) return null
  return { key, domain }
}

app.all('/*', async (c) => {
  const urlPath = new URL(c.req.url).pathname
  const method = c.req.method

  const ogInfo = parseOgPath(urlPath)
  if (ogInfo) {
    const { key, domain } = ogInfo
    const pubUrl = storagePublicUrl(key)

    if (await existsInStorage(pubUrl)) {
      console.log(`OG cache hit: ${key}`)
      return c.redirect(pubUrl, 302)
    }

    if (method === 'HEAD') {
      return c.notFound()
    }

    console.log(`OG cache miss: ${key} (${domain})`)
    const og = await fetchOgData(domain)
    if (og) {
      const tld = '.' + key.split('/')[0]
      const body = JSON.stringify({ domain, tld, ts: Date.now(), openGraph: og })
      const ok = await uploadJson(key, body)
      if (ok) {
        return c.redirect(pubUrl, 302)
      }
    }

    return c.json({ error: 'Failed to fetch OG data', key, domain }, 502)
  }

  const tld = parseIndexPath(urlPath)

  if (tld === null) {
    if (urlPath === `/${FUNCTION_NAME}` || urlPath === `/${FUNCTION_NAME}/`) {
      warmCache()
      return c.json({ status: 'ok', mode: 's3-proxy', bucket: BUCKET })
    }
    if (urlPath === `/${FUNCTION_NAME}/health`) {
      return c.json({ status: 'healthy' })
    }
    return c.json({ error: 'Not found. Use /{tld}/index.json or /{tld}/.../name.json' }, 404)
  }

  const key = tldIndexKey(tld)
  const pubUrl = storagePublicUrl(key)

  if (await existsInStorage(pubUrl)) {
    console.log(`Cache hit: ${tld}`)
    return c.redirect(pubUrl, 302)
  }

  if (method === 'HEAD') {
    return c.notFound()
  }

  console.log(`Cache miss: ${tld}`)
  const ok = await fetchAndCacheTld(tld)
  if (ok) {
    return c.redirect(pubUrl, 302)
  }

  return c.json({ error: 'Failed to fetch data', tld }, 502)
})

Deno.serve(app.fetch)
