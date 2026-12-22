/**
 * gzip for the phone's HTTPS port (wraps the Vite middlewares there; the laptop's own port is untouched).
 *
 * The dev server sends modules uncompressed with inline source maps (three-stdlib alone ~14 MB) and the
 * plant diagram JSON is ~13 MB: ~50 MB per phone page load. Phones on the self-signed https link also
 * get no HTTP cache (Chrome does not cache pages with a certificate error), so every QR scan downloaded
 * all of it again. Text-like responses are gzipped here (~10× smaller) and the compressed bytes are
 * kept in memory by content hash, so repeat loads cost no compression time either.
 */
import crypto from 'node:crypto'
import zlib from 'node:zlib'

const COMPRESSIBLE = /javascript|json|css|html|text|xml|svg|wasm|gltf/i
const CACHE_MAX_BYTES = 120 * 1024 * 1024

export function gzipLayer(handler) {
  /** md5(body) → gzip bytes (insertion order = LRU order) */
  const cache = new Map()
  let cached = 0
  const remember = (k, gz) => {
    cache.set(k, gz); cached += gz.length
    for (const [key, v] of cache) { if (cached <= CACHE_MAX_BYTES) break; cache.delete(key); cached -= v.length }
  }

  return (req, res, next) => {
    if (req.method !== 'GET' || !/\bgzip\b/.test(String(req.headers['accept-encoding'] ?? ''))) return handler(req, res, next)
    const orig = { writeHead: res.writeHead.bind(res), write: res.write.bind(res), end: res.end.bind(res) }
    const chunks = []
    let status = null
    res.writeHead = (code, a, b) => {
      status = code
      const h = typeof a === 'object' && a ? a : b
      if (h) for (const [k, v] of Object.entries(h)) res.setHeader(k, v)
      return res
    }
    res.write = (chunk, enc, cb) => {
      if (typeof enc === 'function') cb = enc
      if (chunk != null) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, typeof enc === 'string' ? enc : undefined))
      cb?.()
      return true
    }
    res.end = (chunk, enc, cb) => {
      if (typeof chunk === 'function') { cb = chunk; chunk = null }
      if (typeof enc === 'function') { cb = enc; enc = undefined }
      if (chunk != null) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, typeof enc === 'string' ? enc : undefined))
      const body = Buffer.concat(chunks)
      const code = status ?? res.statusCode
      const type = String(res.getHeader('content-type') ?? '')
      const plain = () => { res.setHeader('Content-Length', body.length); orig.writeHead(code); orig.end(body, cb) }
      if (code !== 200 || body.length < 1024 || res.getHeader('content-encoding') || !COMPRESSIBLE.test(type)) { plain(); return res }
      const key = crypto.createHash('md5').update(body).digest('hex')
      const send = (gz) => {
        res.setHeader('Content-Encoding', 'gzip')
        res.setHeader('Vary', 'Accept-Encoding')
        res.setHeader('Content-Length', gz.length)
        orig.writeHead(code)
        orig.end(gz, cb)
      }
      const hit = cache.get(key)
      if (hit) { cache.delete(key); cache.set(key, hit); send(hit); return res }
      zlib.gzip(body, { level: 6 }, (err, gz) => {
        if (err) { plain(); return }
        remember(key, gz)
        send(gz)
      })
      return res
    }
    return handler(req, res, next)
  }
}

/**
 * Plant diagram JSON for the phone without its embedded raster images (the PDF trace image is stored
 * twice, ~12 of its 13 MB). The app never uses them: parseDiagram drops the trace image unless asked
 * (keepTraceImage, which nothing sets). Only these keys are removed; everything else is unchanged.
 */
const HEAVY_KEYS = new Set(['image', 'pdfRasterContentLayer', 'imageHistory'])
export function diagramLite(root) {
  const cache = new Map() // file → { mtimeMs, body }
  return async (req, res, next) => {
    const path = decodeURIComponent((req.url ?? '').split('?')[0])
    if (req.method !== 'GET' || !/^\/src\/assets\/Diagram_json\/[^/]+\.json$/.test(path) || /[?&](import|raw|url)\b/.test(req.url ?? '')) return next()
    const { promises: fs } = await import('node:fs')
    const { join, normalize } = await import('node:path')
    const file = normalize(join(root, path))
    if (!file.startsWith(normalize(root))) return next()
    try {
      const st = await fs.stat(file)
      let c = cache.get(file)
      if (!c || c.mtimeMs !== st.mtimeMs) {
        const strip = (v) => {
          if (Array.isArray(v)) return v.map(strip)
          if (v && typeof v === 'object') { const o = {}; for (const [k, x] of Object.entries(v)) if (!HEAVY_KEYS.has(k)) o[k] = strip(x); return o }
          return v
        }
        c = { mtimeMs: st.mtimeMs, body: JSON.stringify(strip(JSON.parse(await fs.readFile(file, 'utf8')))) }
        cache.set(file, c)
      }
      res.statusCode = 200
      res.setHeader('Content-Type', 'application/json')
      res.setHeader('Cache-Control', 'no-cache')
      res.end(c.body)
    } catch { next() }
  }
}
