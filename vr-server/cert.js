/**
 * Self-signed TLS certificate for the LAN HTTPS port of the VR bridge (Node crypto only, no openssl).
 *
 * Why: Android Chrome exposes the gyroscope (DeviceOrientation) and WebXR only to secure contexts, so
 * the phone must open the simulator over https://. The certificate is self-signed: the phone shows a
 * one-time "connection is not private" warning (Advanced → Proceed). It is cached in
 * node_modules/.cache/ship-vr and regenerated when it expires or the PC's LAN addresses change.
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

// ---- minimal DER (ASN.1) writer -------------------------------------------------------------------
const derLen = (n) => {
  if (n < 0x80) return Buffer.from([n])
  const b = []
  while (n > 0) { b.unshift(n & 0xff); n = Math.floor(n / 256) }
  return Buffer.from([0x80 | b.length, ...b])
}
const tlv = (tag, ...parts) => { const body = Buffer.concat(parts); return Buffer.concat([Buffer.from([tag]), derLen(body.length), body]) }
const seq = (...p) => tlv(0x30, ...p)
const set = (...p) => tlv(0x31, ...p)
const int = (buf) => tlv(0x02, buf[0] & 0x80 ? Buffer.concat([Buffer.from([0]), buf]) : buf)
const oid = (s) => {
  const a = s.split('.').map(Number)
  const out = [40 * a[0] + a[1]]
  for (const v of a.slice(2)) {
    const b = [v & 0x7f]
    let x = Math.floor(v / 128)
    while (x > 0) { b.unshift((x & 0x7f) | 0x80); x = Math.floor(x / 128) }
    out.push(...b)
  }
  return tlv(0x06, Buffer.from(out))
}
const NULL = Buffer.from([0x05, 0x00])
const utf8 = (s) => tlv(0x0c, Buffer.from(s, 'utf8'))
const utcTime = (d) => {
  const p = (n) => String(n).padStart(2, '0')
  return tlv(0x17, Buffer.from(`${p(d.getUTCFullYear() % 100)}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}Z`))
}
const explicit = (n, ...p) => tlv(0xa0 | n, ...p)

/** X.509 v3, RSA-2048 / SHA-256, SAN = localhost + the given IPv4 addresses. */
export function createSelfSignedCert(ips, days = 365) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 })
  const name = seq(set(seq(oid('2.5.4.3'), utf8('Ship Simulator VR (local network)'))))
  const sha256Rsa = seq(oid('1.2.840.113549.1.1.11'), NULL)
  const now = Date.now()
  const san = seq(
    tlv(0x82, Buffer.from('localhost')),
    ...['127.0.0.1', ...ips].map((ip) => tlv(0x87, Buffer.from(ip.split('.').map(Number)))),
  )
  const extensions = explicit(3, seq(
    seq(oid('2.5.29.17'), tlv(0x04, san)), // subjectAltName
    seq(oid('2.5.29.37'), tlv(0x04, seq(oid('1.3.6.1.5.5.7.3.1')))), // extKeyUsage serverAuth
  ))
  const serial = crypto.randomBytes(16); serial[0] &= 0x7f
  const tbs = seq(
    explicit(0, int(Buffer.from([2]))),
    int(serial),
    sha256Rsa,
    name,
    seq(utcTime(new Date(now - 86400e3)), utcTime(new Date(now + days * 86400e3))),
    name,
    publicKey.export({ type: 'spki', format: 'der' }),
    extensions,
  )
  const sig = crypto.sign('sha256', tbs, privateKey)
  const der = seq(tbs, sha256Rsa, tlv(0x03, Buffer.concat([Buffer.from([0]), sig])))
  const b64 = der.toString('base64').match(/.{1,64}/g).join('\n')
  return {
    cert: `-----BEGIN CERTIFICATE-----\n${b64}\n-----END CERTIFICATE-----\n`,
    key: privateKey.export({ type: 'pkcs8', format: 'pem' }),
    ips: [...ips],
    expires: now + days * 86400e3,
  }
}

/** Cached certificate covering `ips` (regenerated when missing, expiring within 7 days, or IPs changed). */
export function getCert(root, ips) {
  const dir = path.join(root, 'node_modules', '.cache', 'ship-vr')
  const file = path.join(dir, 'cert.json')
  try {
    const c = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (c.expires - Date.now() > 7 * 86400e3 && ips.every((ip) => c.ips.includes(ip))) return c
  } catch { /* none yet */ }
  const c = createSelfSignedCert(ips)
  try { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(file, JSON.stringify(c)) } catch { /* cache is optional */ }
  return c
}
