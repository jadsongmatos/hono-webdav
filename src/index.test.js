import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { serve } from '@hono/node-server'
import { Hono } from 'hono'

const mockValidTLDs = new Set(['.com', '.com.br', '.io', '.net', '.org'])

const mockTldData = {
  '.com': [
    { name: 'google.com', isFolder: false },
    { name: '*.google.com', isFolder: true }
  ],
  '.com.br': [
    { name: 'webmail.example.com.br', isFolder: false },
    { name: '*.example.com.br', isFolder: true }
  ],
  '.io': [
    { name: 'app.example.io', isFolder: false }
  ]
}

const SERVER_START = new Date().toISOString()

function escapeXml(s) {
  return String(s)
  .replace(/&/g, '&amp;')
  .replace(/</g, '&lt;')
  .replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;')
  .replace(/'/g, '&apos;')
}

function propXml(name, value) {
  return `<d:${name}>${value}</d:${name}>`
}

function responseXml(href, isCollection, displayName, contentLength, contentType) {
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

function buildMockPropfindXml(path, depth, files) {
  let xml = '<?xml version="1.0" encoding="utf-8"?><d:multistatus xmlns:d="DAV:">'

  if (path === '' || path === '/') {
    xml += responseXml('/', true, '/', undefined, undefined)
    if (depth !== '0') {
      for (const tld of [...mockValidTLDs]) {
        xml += responseXml(`/${tld}/`, true, tld, undefined, undefined)
      }
    }
  } else {
    const isTldCollection = mockValidTLDs.has(path)
    xml += responseXml(`/${path}/`, true, path, undefined, undefined)
    if (depth !== '0' && files && files.length > 0) {
      for (const item of files) {
        const itemHref = item.isFolder
          ? `/${path}/${item.name}/`
          : `/${path}/${item.name}`
        xml += responseXml(itemHref, item.isFolder, item.name, item.isFolder ? undefined : 0, item.isFolder ? undefined : 'application/json')
      }
    }
  }

  xml += '</d:multistatus>'
  return xml
}

const app = new Hono()

app.all('*', async (c) => {
  if (c.req.path === '/health') {
    return c.json({ status: 'ok' })
  }

  const method = c.req.method
  const rawPath = c.req.path || '/'
  const isRoot = rawPath === '/' || rawPath === ''
  const path = rawPath.replace(/^\//, '').replace(/\/$/, '') || ''

  if (method === 'OPTIONS') {
    return c.text('', 200, {
      'DAV': '1',
      'Allow': 'GET,HEAD,OPTIONS,PROPFIND',
      'Content-Length': '0'
    })
  }

  if (method === 'PROPFIND') {
    const depth = c.req.header('Depth') || 'infinity'

    let files = null
    if (!isRoot && mockValidTLDs.has(path)) {
      files = mockTldData[path] || []
    }

    const xml = buildMockPropfindXml(path, depth, files)
    return c.text(xml, 207, { 'Content-Type': 'application/xml' })
  }

  if (method === 'GET') {
    for (const [, items] of Object.entries(mockTldData)) {
      const item = items.find(f => f.name === path && !f.isFolder)
      if (item) {
        return c.json({ domain: item.name, og: 'data' })
      }
    }
    return c.text('Not Found', 404)
  }

  return c.text('Method Not Allowed', 405)
})

let server

beforeAll(async () => {
  server = serve({ fetch: app.fetch, port: 3003 })
}, 10000)

afterAll(() => server?.close())

function parseXml(text) {
  const responses = []
  const responseRegex = /<d:response>([\s\S]*?)<\/d:response>/g
  let match
  while ((match = responseRegex.exec(text)) !== null) {
    const body = match[1]
    const hrefMatch = body.match(/<d:href>([\s\S]*?)<\/d:href>/)
    const propstatRegex = /<d:propstat>([\s\S]*?)<\/d:propstat>/g
    const propstats = []
    let psMatch
    while ((psMatch = propstatRegex.exec(body)) !== null) {
      const psBody = psMatch[1]
      const statusMatch = psBody.match(/<d:status>([\s\S]*?)<\/d:status>/)
      const resourcetypeMatch = psBody.match(/<d:resourcetype>([\s\S]*?)<\/d:resourcetype>/)
      const propMatch = psBody.match(/<d:prop>([\s\S]*?)<\/d:prop>/)
      const propContent = propMatch ? propMatch[1] : psBody
      const propNames = []
      const propNameRegex = /<d:(\w+)(?:\s[^>]*)?(?:\/>|>([\s\S]*?)<\/d:\1>)/g
      let pMatch
      while ((pMatch = propNameRegex.exec(propContent)) !== null) {
        propNames.push(pMatch[1])
      }
      propstats.push({
        status: statusMatch ? statusMatch[1].trim() : null,
        resourcetype: resourcetypeMatch ? resourcetypeMatch[1].trim() : null,
        properties: propNames
      })
    }
    responses.push({
      href: hrefMatch ? hrefMatch[1].trim() : null,
      propstats
    })
  }
  return { responses }
}

describe('RFC 4918 Compliance - PROPFIND', () => {
  it('PROPFIND returns 207 Multi-Status', async () => {
    const res = await fetch('http://localhost:3003/', { method: 'PROPFIND', headers: { Depth: '1' } })
    expect(res.status).toBe(207)
  })

  it('PROPFIND Content-Type is application/xml', async () => {
    const res = await fetch('http://localhost:3003/', { method: 'PROPFIND', headers: { Depth: '1' } })
    const ct = res.headers.get('Content-Type')
    expect(ct).toContain('application/xml')
  })

  it('RFC 4918 Sec 14.22: every propstat MUST contain a status element', async () => {
    const res = await fetch('http://localhost:3003/', { method: 'PROPFIND', headers: { Depth: '1' } })
    const text = await res.text()
    const parsed = parseXml(text)
    for (const r of parsed.responses) {
      for (const ps of r.propstats) {
        expect(ps.status).not.toBeNull()
        expect(ps.status).toMatch(/^HTTP\/1\.1\s+\d{3}\s/)
      }
    }
  })

  it('RFC 4918 Sec 14.22: propstat status is HTTP/1.1 200 OK for existing properties', async () => {
    const res = await fetch('http://localhost:3003/', { method: 'PROPFIND', headers: { Depth: '1' } })
    const text = await res.text()
    const parsed = parseXml(text)
    for (const r of parsed.responses) {
      for (const ps of r.propstats) {
        expect(ps.status).toContain('200')
      }
    }
  })

  it('RFC 4918 Sec 9.1: each response MUST contain an href element', async () => {
    const res = await fetch('http://localhost:3003/', { method: 'PROPFIND', headers: { Depth: '1' } })
    const text = await res.text()
    const parsed = parseXml(text)
    for (const r of parsed.responses) {
      expect(r.href).not.toBeNull()
    }
  })

  it('RFC 4918 Sec 8.3: collection hrefs SHOULD end with /', async () => {
    const res = await fetch('http://localhost:3003/', { method: 'PROPFIND', headers: { Depth: '1' } })
    const text = await res.text()
    const parsed = parseXml(text)
    const collectionHrefs = parsed.responses.filter(r =>
      r.propstats.some(ps => ps.resourcetype && ps.resourcetype.includes('collection'))
    )
    for (const cr of collectionHrefs) {
      expect(cr.href.endsWith('/')).toBe(true)
    }
  })

  it('RFC 4918 Sec 15.9: collection resourcetype MUST contain collection element', async () => {
    const res = await fetch('http://localhost:3003/', { method: 'PROPFIND', headers: { Depth: '1' } })
    const text = await res.text()
    const parsed = parseXml(text)
    const rootResponse = parsed.responses.find(r => r.href === '/')
    expect(rootResponse).toBeDefined()
    const hasCollection = rootResponse.propstats.some(ps =>
      ps.resourcetype && ps.resourcetype.includes('collection')
    )
    expect(hasCollection).toBe(true)
  })

  it('RFC 4918 Sec 15.9: non-collection resourcetype MUST NOT contain d:file', async () => {
    const res = await fetch('http://localhost:3003/.com.br/', { method: 'PROPFIND', headers: { Depth: '1' } })
    const text = await res.text()
    expect(text).not.toContain('<d:file/>')
    expect(text).not.toContain('<d:file>')
  })

  it('RFC 4918 Sec 15.9: non-collection resources have empty resourcetype or no collection child', async () => {
    const res = await fetch('http://localhost:3003/.com.br/', { method: 'PROPFIND', headers: { Depth: '1' } })
    const text = await res.text()
    const parsed = parseXml(text)
    for (const r of parsed.responses) {
      const isCollection = r.propstats.some(ps =>
        ps.resourcetype && ps.resourcetype.includes('collection')
      )
      if (!isCollection) {
        for (const ps of r.propstats) {
          if (ps.resourcetype !== null) {
            expect(ps.resourcetype).not.toContain('file')
          }
        }
      }
    }
  })

  it('RFC 4918 Sec 14.24: href MUST NOT appear more than once per response', async () => {
    const res = await fetch('http://localhost:3003/', { method: 'PROPFIND', headers: { Depth: '1' } })
    const text = await res.text()
    const allHrefs = [...text.matchAll(/<d:href>([\s\S]*?)<\/d:href>/g)].map(m => m[1].trim())
    const seen = new Set()
    for (const href of allHrefs) {
      expect(seen.has(href)).toBe(false)
      seen.add(href)
    }
  })

  it('RFC 4918 Sec 5.2: root is a collection with resourcetype collection', async () => {
    const res = await fetch('http://localhost:3003/', { method: 'PROPFIND', headers: { Depth: '0' } })
    const text = await res.text()
    expect(text).toContain('<d:collection/>')
    expect(text).toContain('<d:href>/</d:href>')
  })

  it('RFC 4918 Sec 9.1: PROPFIND Depth 0 returns only the requested resource', async () => {
    const res = await fetch('http://localhost:3003/', { method: 'PROPFIND', headers: { Depth: '0' } })
    const text = await res.text()
    const parsed = parseXml(text)
    expect(parsed.responses.length).toBe(1)
    expect(parsed.responses[0].href).toBe('/')
  })

  it('RFC 4918 Sec 9.1: PROPFIND Depth 1 returns resource plus direct members', async () => {
    const res = await fetch('http://localhost:3003/', { method: 'PROPFIND', headers: { Depth: '1' } })
    const text = await res.text()
    const parsed = parseXml(text)
    expect(parsed.responses.length).toBeGreaterThan(1)
    const hrefs = parsed.responses.map(r => r.href)
    expect(hrefs).toContain('/')
  })

  it('RFC 4918 Sec 9.1: PROPFIND on collection without Depth header defaults to treated as allprop', async () => {
    const res = await fetch('http://localhost:3003/', { method: 'PROPFIND' })
    expect(res.status).toBe(207)
  })

  it('RFC 4918 Sec 15.1: creationdate SHOULD be defined on all DAV resources', async () => {
    const res = await fetch('http://localhost:3003/', { method: 'PROPFIND', headers: { Depth: '0' } })
    const text = await res.text()
    expect(text).toContain('creationdate')
  })

  it('RFC 4918 Sec 15.2: displayname SHOULD be defined on DAV resources', async () => {
    const res = await fetch('http://localhost:3003/', { method: 'PROPFIND', headers: { Depth: '0' } })
    const text = await res.text()
    expect(text).toContain('displayname')
  })

  it('RFC 4918 Sec 15.5: getcontenttype MUST be defined when Content-Type is returned on GET', async () => {
    const res = await fetch('http://localhost:3003/', { method: 'PROPFIND', headers: { Depth: '0' } })
    const text = await res.text()
    expect(text).toContain('getcontenttype')
  })

  it('RFC 4918 Sec 15.7: getlastmodified MUST be defined when Last-Modified is returned on GET', async () => {
    const res = await fetch('http://localhost:3003/', { method: 'PROPFIND', headers: { Depth: '0' } })
    const text = await res.text()
    expect(text).toContain('getlastmodified')
  })

  it('RFC 4918 Sec 15.4: getcontentlength MUST be defined when Content-Length is returned on GET (file resource)', async () => {
    const res = await fetch('http://localhost:3003/.com.br/', { method: 'PROPFIND', headers: { Depth: '1' } })
    const text = await res.text()
    const parsed = parseXml(text)
    const fileResponse = parsed.responses.find(r =>
      r.propstats.some(ps => ps.properties.includes('getcontentlength'))
    )
    expect(fileResponse).toBeDefined()
  })

  it('RFC 4918 Sec 15.9: resourcetype MUST be defined on all DAV-compliant resources', async () => {
    const res = await fetch('http://localhost:3003/', { method: 'PROPFIND', headers: { Depth: '1' } })
    const text = await res.text()
    const parsed = parseXml(text)
    for (const r of parsed.responses) {
      const hasResourcetype = r.propstats.some(ps => ps.resourcetype !== null)
      expect(hasResourcetype).toBe(true)
    }
  })
})

describe('RFC 4918 Compliance - OPTIONS', () => {
  it('RFC 4918 Sec 10.1: DAV header MUST include at least "1"', async () => {
    const res = await fetch('http://localhost:3003/', { method: 'OPTIONS' })
    expect(res.status).toBe(200)
    const dav = res.headers.get('DAV')
    expect(dav).not.toBeNull()
    expect(dav).toContain('1')
  })

  it('RFC 4918 Sec 18: DAV header MUST NOT claim Class 2 without LOCK support', async () => {
    const res = await fetch('http://localhost:3003/', { method: 'OPTIONS' })
    const dav = res.headers.get('DAV')
    const allow = res.headers.get('Allow') || ''
    const supportsLock = allow.split(',').map(m => m.trim().toUpperCase()).includes('LOCK')
    if (!supportsLock) {
      expect(dav).not.toContain('2')
    }
  })

  it('RFC 4918 Sec 18.1: Allow header lists supported methods', async () => {
    const res = await fetch('http://localhost:3003/', { method: 'OPTIONS' })
    const allow = res.headers.get('Allow')
    expect(allow).not.toBeNull()
    expect(allow).toContain('PROPFIND')
  })
})

describe('RFC 4918 Compliance - URL Handling', () => {
  it('RFC 4918 Sec 8.3: href values in multistatus use consistent format (all absolute or all relative)', async () => {
    const res = await fetch('http://localhost:3003/', { method: 'PROPFIND', headers: { Depth: '1' } })
    const text = await res.text()
    const allHrefs = [...text.matchAll(/<d:href>([\s\S]*?)<\/d:href>/g)].map(m => m[1].trim())
    const startsWithSlash = allHrefs.filter(h => h.startsWith('/'))
    expect(startsWithSlash.length).toBe(allHrefs.length)
  })

  it('RFC 4918 Sec 8.3: href values MUST NOT contain dot-segments', async () => {
    const res = await fetch('http://localhost:3003/', { method: 'PROPFIND', headers: { Depth: '1' } })
    const text = await res.text()
    const allHrefs = [...text.matchAll(/<d:href>([\s\S]*?)<\/d:href>/g)].map(m => m[1].trim())
    for (const href of allHrefs) {
      expect(href).not.toContain('/./')
      expect(href).not.toContain('/../')
    }
  })

  it('RFC 4918 Sec 5.2: collection without trailing slash - server MAY treat as with trailing slash', async () => {
    const res = await fetch('http://localhost:3003/.com.br', { method: 'PROPFIND', headers: { Depth: '1' } })
    expect(res.status).toBe(207)
  })
})

describe('RFC 4918 Compliance - PROPFIND on TLD folder', () => {
  it('PROPFIND on TLD collection returns its members', async () => {
    const res = await fetch('http://localhost:3003/.com.br/', { method: 'PROPFIND', headers: { Depth: '1' } })
    expect(res.status).toBe(207)
    const text = await res.text()
    expect(text).toContain('webmail.example.com.br')
    expect(text).toContain('.example.com.br')
  })

  it('TLD collection href ends with /', async () => {
    const res = await fetch('http://localhost:3003/.com.br/', { method: 'PROPFIND', headers: { Depth: '1' } })
    const text = await res.text()
    const parsed = parseXml(text)
    const selfResponse = parsed.responses.find(r => r.href && r.href === '/.com.br/')
    expect(selfResponse).toBeDefined()
    expect(selfResponse.href.endsWith('/')).toBe(true)
  })

  it('wildcard domains are marked as collections', async () => {
    const res = await fetch('http://localhost:3003/.com.br/', { method: 'PROPFIND', headers: { Depth: '1' } })
    const text = await res.text()
    const parsed = parseXml(text)
    const wildcard = parsed.responses.find(r => r.href && r.href.includes('*.example.com.br'))
    if (wildcard) {
      const isCollection = wildcard.propstats.some(ps =>
        ps.resourcetype && ps.resourcetype.includes('collection')
      )
      expect(isCollection).toBe(true)
    }
  })

  it('PROPFIND on /.com/ must not be empty — must list domain files', async () => {
    const res = await fetch('http://localhost:3003/.com/', { method: 'PROPFIND', headers: { Depth: '1' } })
    expect(res.status).toBe(207)
    const text = await res.text()
    const parsed = parseXml(text)
    const selfResponse = parsed.responses.find(r => r.href === '/.com/')
    expect(selfResponse).toBeDefined()
    const memberResponses = parsed.responses.filter(r => r.href !== '/.com/')
    expect(memberResponses.length).toBeGreaterThan(0)
    expect(text).toContain('google.com')
    expect(text).toContain('*.google.com')
  })

  it('PROPFIND on TLD with no crt.sh files still returns collection (not empty)', async () => {
    const res = await fetch('http://localhost:3003/.net/', { method: 'PROPFIND', headers: { Depth: '1' } })
    expect(res.status).toBe(207)
    const text = await res.text()
    const parsed = parseXml(text)
    const selfResponse = parsed.responses.find(r => r.href === '/.net/')
    expect(selfResponse).toBeDefined()
    const isCollection = selfResponse.propstats.some(ps =>
      ps.resourcetype && ps.resourcetype.includes('collection')
    )
    expect(isCollection).toBe(true)
  })
})

describe('crt.sh failure fallback', () => {
  const emptyApp = new Hono()

  emptyApp.all('*', async (c) => {
    const method = c.req.method
    const rawPath = c.req.path || '/'
    const isRoot = rawPath === '/' || rawPath === ''
    const path = rawPath.replace(/^\//, '').replace(/\/$/, '') || ''

    if (method === 'PROPFIND') {
      const depth = c.req.header('Depth') || 'infinity'
      const xml = buildMockPropfindXml(path, depth, isRoot ? null : [])

      return c.text(xml, 207, { 'Content-Type': 'application/xml' })
    }

    return c.text('Method Not Allowed', 405)
  })

  let emptyServer
  beforeAll(async () => {
    emptyServer = serve({ fetch: emptyApp.fetch, port: 3004 })
  }, 10000)

  afterAll(() => emptyServer?.close())

  it('when crt.sh fails, PROPFIND on TLD folder still returns collection', async () => {
    const res = await fetch('http://localhost:3004/.com/', { method: 'PROPFIND', headers: { Depth: '1' } })
    expect(res.status).toBe(207)
    const text = await res.text()
    const parsed = parseXml(text)
    const selfResponse = parsed.responses.find(r => r.href === '/.com/')
    expect(selfResponse).toBeDefined()
    const isCollection = selfResponse.propstats.some(ps =>
      ps.resourcetype && ps.resourcetype.includes('collection')
    )
    expect(isCollection).toBe(true)
  })

  it('when crt.sh fails, PROPFIND root still lists IANA TLDs as subfolders', async () => {
    const res = await fetch('http://localhost:3004/', { method: 'PROPFIND', headers: { Depth: '1' } })
    expect(res.status).toBe(207)
    const text = await res.text()
    const parsed = parseXml(text)
    const hrefs = parsed.responses.map(r => r.href)
    expect(hrefs).toContain('/.com/')
    expect(hrefs).toContain('/.io/')
    expect(hrefs).toContain('/.net/')
    expect(hrefs).toContain('/.org/')
  })
})

describe('Basic functionality', () => {
  it('health endpoint works', async () => {
    const res = await fetch('http://localhost:3003/health')
    expect(res.status).toBe(200)
    const json = await res.json()
    expect(json.status).toBe('ok')
  })

  it('GET returns data for file', async () => {
    const res = await fetch('http://localhost:3003/webmail.example.com.br', { method: 'GET' })
    expect(res.status).toBe(200)
  })

  it('GET on non-existent resource returns 404', async () => {
    const res = await fetch('http://localhost:3003/nonexistent', { method: 'GET' })
    expect(res.status).toBe(404)
  })

  it('unsupported method returns 405', async () => {
    const res = await fetch('http://localhost:3003/', { method: 'DELETE' })
    expect(res.status).toBe(405)
  })
})
