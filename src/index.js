import { Hono } from 'hono'
import { serve } from '@hono/node-server'
import { S3Client, GetObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3'
import axios from 'axios'

const app = new Hono()

const PORT = process.env.PORT || 3000
const IANA_TLD_URL = 'https://data.iana.org/TLD/tlds-alpha-by-domain.txt'
const CRT_SH_URL = 'https://crt.sh/?q=%25.{tld}&output=json'
const CACHE_TTL_MS = 24 * 60 * 60 * 1000

const S3_ENDPOINT = process.env.S3_ENDPOINT || ''
const S3_ACCESS_KEY = process.env.S3_ACCESS_KEY || ''
const S3_SECRET_KEY = process.env.S3_SECRET_KEY || ''
const S3_BUCKET = process.env.S3_BUCKET || 'tld-cache'

const s3Enabled = !!(S3_ENDPOINT && S3_ACCESS_KEY && S3_SECRET_KEY)

let s3Client = null
if (s3Enabled) {
  s3Client = new S3Client({
    endpoint: S3_ENDPOINT,
    region: process.env.S3_REGION || 'garage',
    credentials: { accessKeyId: S3_ACCESS_KEY, secretAccessKey: S3_SECRET_KEY },
    forcePathStyle: true,
  })
}

let validTLDs = new Set()
const tldCache = {}
const tldFetchPromises = {}

const SERVER_START = new Date().toISOString()

async function getOGData(url) {
  try {
    const { result } = await (await import('open-graph-scraper')).default({ url: `https://${url}`, timeout: 3000 })
    return result
  } catch (e) {
    return { error: 'OG Fetch failed', url, detail: e.message }
  }
}

function domainToKey(domain) {
  const parts = domain.split('.').reverse()
  const last = parts[parts.length - 1]
  const dir = parts.slice(0, -1).join('/')
  return dir ? `${dir}/${last}.json` : `${last}.json`
}

function keyToDomain(key) {
  const noExt = key.replace(/\.json$/, '')
  const parts = noExt.split('/')
  return [...parts].reverse().join('.')
}

async function getOgCache(domain) {
  if (!s3Enabled) return null
  try {
    const cmd = new GetObjectCommand({ Bucket: S3_BUCKET, Key: domainToKey(domain) })
    const resp = await s3Client.send(cmd)
    const body = await resp.Body.transformToString()
    const entry = JSON.parse(body)
    if (!entry.openGraph || !entry.ts) return null
    return entry
  } catch {
    return null
  }
}

async function setOgCache(domain, tld, ogData) {
  if (!s3Enabled) return
  try {
    const body = JSON.stringify({ domain, tld, ts: Date.now(), openGraph: ogData })
    const cmd = new PutObjectCommand({
      Bucket: S3_BUCKET,
      Key: domainToKey(domain),
      Body: body,
      ContentType: 'application/octet-stream',
    })
    await s3Client.send(cmd)
    console.log(`OG cache written for ${domain}`)
  } catch (e) {
    console.error(`OG cache write failed for ${domain}:`, e.message)
  }
}

async function fetchTLDList() {
  try {
    const { data } = await axios.get(IANA_TLD_URL, { timeout: 30000 })
    const tlds = new Set()
    for (const line of data.split('\n')) {
      const tld = line.trim().toLowerCase()
      if (tld && !tld.startsWith('#')) {
        tlds.add('.' + tld)
      }
    }
    console.log(`Loaded ${tlds.size} TLDs from IANA`)
    return tlds
  } catch (e) {
    console.error('IANA fetch failed:', e.message)
    return new Set(['.com', '.net', '.org', '.io', '.br'])
  }
}

function cachePath(tld) {
  return `${tld.replace(/^\./, '')}/index.json`
}

async function getCache(tld) {
  if (!s3Enabled) return null
  try {
    const cmd = new GetObjectCommand({ Bucket: S3_BUCKET, Key: cachePath(tld) })
    const resp = await s3Client.send(cmd)
    const body = await resp.Body.transformToString()
    const entry = JSON.parse(body)
    if (!entry.files || !entry.ts) return null
    return entry
  } catch {
    return null
  }
}

async function setCache(tld, files) {
  if (!s3Enabled) return
  try {
    const body = JSON.stringify({ files, ts: Date.now() })
    const cmd = new PutObjectCommand({
      Bucket: S3_BUCKET,
      Key: cachePath(tld),
      Body: body,
      ContentType: 'application/octet-stream',
    })
    await s3Client.send(cmd)
    console.log(`Cache written for ${tld} (${files.length} domains)`)
  } catch (e) {
    console.error(`Cache write failed for ${tld}:`, e.message, e.code || '')
  }
}

async function fetchTldData(tld) {
  const bareTld = tld.replace(/^\./, '')
  const url = CRT_SH_URL.replace('{tld}', bareTld)
  console.log(`Fetching certificates from crt.sh for ${tld}...`)
  try {
    const { data } = await axios.get(url, { timeout: 60000 })
    console.log(`Received ${data.length} certificates for ${tld}`)

    const allNames = new Set()
    for (const cert of data) {
      if (cert.common_name) allNames.add(cert.common_name)
      if (cert.name_value) {
        for (const name of cert.name_value.split('\n')) {
          if (name) allNames.add(name)
        }
      }
    }

    const names = [...allNames].sort()
    const files = names
      .filter(name => /^[a-zA-Z0-9._\-*]+$/.test(name))
      .map(name => ({
        name,
        isFolder: name.includes('*')
      }))
    await setCache(tld, files)
    return files
  } catch (e) {
    console.error(`crt.sh fetch failed for ${tld}:`, e.message)
    return []
  }
}

async function getTldData(tld) {
  if (tldCache[tld]) return tldCache[tld]
  if (tldFetchPromises[tld]) return tldFetchPromises[tld]
  tldFetchPromises[tld] = (async () => {
    const cached = await getCache(tld)
    if (cached && cached.files.length > 0 && (Date.now() - cached.ts) < CACHE_TTL_MS) {
      console.log(`Cache hit for ${tld} (${cached.files.length} domains)`)
      tldCache[tld] = cached.files
      delete tldFetchPromises[tld]
      return cached.files
    }
    const data = await fetchTldData(tld)
    tldCache[tld] = data
    delete tldFetchPromises[tld]
    console.log(`Loaded ${data.length} domains for ${tld}`)
    return data
  })()
  return tldFetchPromises[tld]
}

function propXml(name, value) {
  return `<d:${name}>${value}</d:${name}>`
}

function responseXml(href, isCollection, displayName, contentLength, contentType, lastModified) {
  const rt = isCollection ? '<d:collection/>' : ''
  let props = `<d:resourcetype>${rt}</d:resourcetype>`
  if (displayName !== undefined) props += propXml('displayname', escapeXml(displayName))
  if (isCollection) {
    props += propXml('getcontenttype', 'httpd/unix-directory')
  } else {
    if (contentType !== undefined) props += propXml('getcontenttype', escapeXml(contentType))
    if (contentLength !== undefined) props += propXml('getcontentlength', String(contentLength))
  }
  props += propXml('creationdate', SERVER_START)
  props += propXml('getlastmodified', new Date().toUTCString())

  return `<d:response><d:href>${escapeXml(href)}</d:href><d:propstat><d:prop>${props}</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`
}

function escapeXml(s) {
  return String(s)
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

function buildPropfindXml(path, depth, files) {
  let xml = '<?xml version="1.0" encoding="utf-8"?><d:multistatus xmlns:d="DAV:">'

  if (path === '' || path === '/') {
    xml += responseXml('/', true, '/', undefined, undefined, undefined)
    if (depth !== '0') {
      for (const tld of [...validTLDs]) {
        xml += responseXml(`/${tld}/`, true, tld, undefined, undefined, undefined)
      }
    }
  } else {
      const isTldCollection = validTLDs.has(path)
      if (isTldCollection) {
        xml += responseXml(`/${path}/`, true, path, undefined, undefined, undefined)
      } else {
        xml += responseXml(`/${path}`, false, path, 0, 'application/json', undefined)
      }
    if (depth !== '0' && files && files.length > 0) {
      for (const item of files) {
        const itemHref = item.isFolder
          ? `/${path}/${item.name}/`
          : `/${path}/${item.name}`
        xml += responseXml(itemHref, item.isFolder, item.name, item.isFolder ? undefined : 0, item.isFolder ? undefined : 'application/json', undefined)
      }
    }
  }

  xml += '</d:multistatus>'
  return xml
}

app.use('*', async (c, next) => {
  const method = c.req.method

  if (c.req.path === '/health') {
    await next()
    return
  }

  if (method === 'OPTIONS') {
    c.res = c.text('', 200, {
      'DAV': '1',
      'Allow': 'GET,HEAD,OPTIONS,PROPFIND',
      'Content-Length': '0'
    })
    return
  }

  if (method === 'PROPFIND') {
    const rawPath = c.req.path || '/'
    const isRoot = rawPath === '/' || rawPath === ''
    const path = rawPath.replace(/^\//, '').replace(/\/$/, '') || ''
    const depth = c.req.header('Depth') || 'infinity'

    let files = null
    if (!isRoot && validTLDs.has(path)) {
      files = await getTldData(path)
    }

    const xml = buildPropfindXml(path, depth, files)
    c.res = c.text(xml, 207, { 'Content-Type': 'application/xml' })
    return
  }

  if (method === 'GET' || method === 'HEAD') {
    const path = (c.req.path || '/').replace(/^\//, '')

    const tld = extractTldFromPath(path)
    if (tld) {
      const files = await getTldData(tld)
      const domain = path.slice(tld.length + 1).replace(/\/$/, '')
        const item = files.find(f => f.name === domain && !f.isFolder)
        if (item) {
          const cached = await getOgCache(item.name)
          if (cached && cached.openGraph && (Date.now() - cached.ts) < CACHE_TTL_MS) {
            c.res = c.text(JSON.stringify(cached.openGraph, null, 2), 200, { 'Content-Type': 'application/json' })
            return
          }
          const ogResult = await getOGData(item.name)
          await setOgCache(item.name, tld, ogResult)
          c.res = c.text(JSON.stringify(ogResult, null, 2), 200, { 'Content-Type': 'application/json' })
          return
        }
    }

    c.res = c.text('Not Found', 404)
    return
  }

  c.res = c.text('Method Not Allowed', 405)
  await next()
})

function extractTldFromPath(path) {
  for (const tld of validTLDs) {
    if (path === tld || path.startsWith(tld + '/')) return tld
  }
  return null
}

app.get('/', (c) => c.json({ status: 'ok' }))
app.get('/health', (c) => c.json({ status: 'healthy' }))

const POPULAR_TLDS = ['.com', '.net', '.org', '.io', '.br', '.dev', '.app', '.co', '.xyz', '.me', '.ai', '.cc', '.tv', '.us', '.uk', '.de', '.fr', '.es', '.it', '.nl']

function warmCache() {
  if (!s3Enabled) return
  for (const tld of POPULAR_TLDS) {
    getCache(tld).then(async (cached) => {
      if (!cached || cached.files.length === 0 || (Date.now() - cached.ts) >= CACHE_TTL_MS) {
        console.log(`Warming cache for ${tld}...`)
        await fetchTldData(tld)
      }
    }).catch(() => {})
  }
}

async function main() {
  validTLDs = await fetchTLDList()
  console.log(`Server running on http://localhost:${PORT}`)
  if (s3Enabled) {
    console.log(`S3 cache enabled: ${S3_ENDPOINT}/${S3_BUCKET}`)
    warmCache()
  }
  serve({
    fetch: app.fetch,
    port: PORT
  })
}

main()
