/**
 * Vite plugin: mobile VR bridge on the existing dev / preview server.
 *
 *  - WebSocket hub at /__vr on the app's own port (HTTP) — the Vite HMR socket is left untouched.
 *  - The same app on an extra HTTPS port (default 5443, next free if taken) with a self-signed
 *    certificate, because phones only expose gyroscope / WebXR to https pages. It serves the same Vite
 *    middlewares (no second build, no copy of the app) and forwards Vite's own HMR upgrade.
 *  - GET /__vr/info → LAN addresses (detected, never hard-coded), ports, server status.
 * Nothing else is exposed. Requires `server.host: true` (listen on all interfaces) for LAN access.
 */
import https from 'node:https'
import { lanAddresses } from './lan.js'
import { getCert } from './cert.js'
import { createVrHub } from './hub.js'
import { gzipLayer, diagramLite } from './gzip.js'

const WS_PATH = '/__vr'
const INFO_PATH = '/__vr/info'

function listenFree(server, port, tries = 10) {
  return new Promise((resolve, reject) => {
    const attempt = (p, left) => {
      const onErr = (e) => {
        server.off('listening', onOk)
        if (e.code === 'EADDRINUSE' && left > 0) attempt(p + 1, left - 1)
        else reject(e)
      }
      const onOk = () => { server.off('error', onErr); resolve(p) }
      server.once('error', onErr)
      server.once('listening', onOk)
      server.listen(p, '0.0.0.0')
    }
    attempt(port, tries)
  })
}

export function vrServerPlugin({ httpsPort = Number(process.env.VR_HTTPS_PORT) || 5443 } = {}) {
  let root = process.cwd()
  const say = (m) => console.log(`  \x1b[36m[vr]\x1b[0m ${m}`)

  function attach(server) {
    const httpServer = server.httpServer
    if (!httpServer) return
    const hub = createVrHub({ log: say })
    const state = { httpsPort: null, httpsError: null, secureMain: httpServer instanceof https.Server }

    const onUpgrade = (req, socket, head) => {
      if ((req.url ?? '').split('?')[0] === WS_PATH) hub.handleUpgrade(req, socket, head)
    }
    httpServer.on('upgrade', onUpgrade)

    server.middlewares.use(INFO_PATH, (req, res) => {
      const addr = httpServer.address()
      const port = typeof addr === 'object' && addr ? addr.port : null
      const bound = typeof addr === 'object' && addr ? addr.address : ''
      const lanListening = bound === '::' || bound === '0.0.0.0' || bound === ''
      const ips = lanAddresses()
      res.setHeader('Content-Type', 'application/json')
      res.setHeader('Cache-Control', 'no-store')
      res.end(JSON.stringify({
        ok: true,
        port,
        secureMain: state.secureMain,
        httpsPort: state.secureMain ? port : state.httpsPort,
        httpsError: state.httpsError,
        lanListening,
        ips,
        sessions: hub.sessions.size,
      }))
    })

    let tls = null
    const startHttps = async () => {
      if (state.secureMain) return
      try {
        const ips = lanAddresses().map((a) => a.address)
        const { cert, key } = getCert(root, ips)
        // gzip: the phone downloads the app over Wi-Fi without an HTTP cache (self-signed certificate)
        const lite = diagramLite(root)
        tls = https.createServer({ cert, key }, gzipLayer((req, res, next) => lite(req, res, () => server.middlewares(req, res, next))))
        tls.on('upgrade', (req, socket, head) => {
          if ((req.url ?? '').split('?')[0] === WS_PATH) hub.handleUpgrade(req, socket, head)
          else httpServer.emit('upgrade', req, socket, head) // Vite HMR on the https port
        })
        tls.on('tlsClientError', () => {})
        state.httpsPort = await listenFree(tls, httpsPort)
        say(`phone (gyroscope) access: https://<this-PC-IP>:${state.httpsPort}/vr — self-signed certificate`)
      } catch (e) {
        state.httpsError = e.message
        say(`HTTPS port not available (${e.message}); phones can use the http link (touch control only).`)
      }
    }
    if (httpServer.listening) startHttps()
    else httpServer.once('listening', startHttps)

    httpServer.once('close', () => {
      hub.close()
      tls?.close()
      httpServer.off('upgrade', onUpgrade)
    })
  }

  return {
    name: 'ship-vr-bridge',
    configResolved(c) { root = c.root },
    configureServer: attach,
    configurePreviewServer: attach,
  }
}
