/**
 * Laptop: VR toolbar button + compact connection popup (LAN IP, port, link, QR code, server / phone
 * status, connected device, End VR session). The popup can be closed while the session runs; the
 * button shows the session state.
 */
import { useEffect, useMemo, useRef, useState } from 'react'
import QRCode from 'qrcode'
import { useVRHost, vrHostStore, type HostVRState } from './vrStore'
import { vrSession } from './VRSessionManager'

const STATE_LABEL: Record<HostVRState, string> = {
  idle: 'Not started', starting: 'Starting…', waiting: 'Waiting for mobile', connected: 'Mobile connected',
  active: 'VR active', lost: 'Connection lost', ended: 'Session ended', error: 'Not available',
}

export function VRButton({ disabled }: { disabled?: boolean }) {
  const state = useVRHost((s) => s.state)
  const open = useVRHost((s) => s.popupOpen)
  const live = state === 'waiting' || state === 'connected' || state === 'active' || state === 'lost'
  return (
    <div className="vr-anchor">
      <button className={`ib ib-text vr-btn ${open || live ? 'is-on' : ''} vr-${state}`} data-perf-switch="view:VR" disabled={disabled}
        title={live ? `Mobile VR — ${STATE_LABEL[state]}` : 'Mobile 360° / VR headset — connect a phone'} aria-expanded={open}
        onClick={() => (open ? vrHostStore.setState({ popupOpen: false }) : void vrSession.open())}>
        VR{live && <i className="vr-dot" />}
      </button>
      {open && <VRConnectionPopup />}
    </div>
  )
}

function VRConnectionPopup() {
  const s = useVRHost((x) => x)
  const [ipIdx, setIpIdx] = useState(0)
  const [secure, setSecure] = useState(true)
  const [copied, setCopied] = useState(false)
  const canvas = useRef<HTMLCanvasElement>(null)
  const ips = s.server?.ips ?? []
  const ip = ips[Math.min(ipIdx, ips.length - 1)]?.address ?? null
  const httpsOk = !!s.server?.httpsPort
  const useHttps = secure && httpsOk
  const port = useHttps ? s.server?.httpsPort : s.server?.port
  const link = useMemo(() => (ip && port && s.session ? `${useHttps ? 'https' : 'http'}://${ip}:${port}/vr?s=${s.session.id}&k=${s.session.token}` : null), [ip, port, s.session, useHttps])

  useEffect(() => {
    if (!canvas.current || !link) return
    QRCode.toCanvas(canvas.current, link, { width: 168, margin: 1, errorCorrectionLevel: 'M', color: { dark: '#111111', light: '#ffffff' } }).catch(() => undefined)
  }, [link])
  // close on Esc / outside click
  const box = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape') vrHostStore.setState({ popupOpen: false }) }
    const click = (e: PointerEvent) => { const t = e.target as HTMLElement; if (box.current && !box.current.contains(t) && !t.closest('.vr-btn')) vrHostStore.setState({ popupOpen: false }) }
    window.addEventListener('keydown', key)
    window.addEventListener('pointerdown', click)
    return () => { window.removeEventListener('keydown', key); window.removeEventListener('pointerdown', click) }
  }, [])

  const live = s.state === 'waiting' || s.state === 'connected' || s.state === 'active' || s.state === 'lost'
  const d = s.device
  const copy = async () => {
    if (!link) return
    try { await navigator.clipboard.writeText(link); setCopied(true); setTimeout(() => setCopied(false), 1500) } catch { /* clipboard blocked */ }
  }
  return (
    <div className="vr-pop" ref={box} role="dialog" aria-label="Mobile VR connection">
      <div className="vr-head">
        <b>Mobile VR</b>
        <span className={`vr-state vr-st-${s.state}`}>{STATE_LABEL[s.state]}</span>
        <button className="vr-x" aria-label="Close" onClick={() => vrHostStore.setState({ popupOpen: false })}>×</button>
      </div>

      {s.error && <div className="vr-err">{s.error}</div>}

      {s.server && (
        <div className="vr-grid">
          <span>Server</span>
          <b className={s.server.lanListening && s.linked ? 'ok' : 'bad'}>{s.linked ? (s.server.lanListening ? 'Running · reachable on LAN' : 'Running · localhost only') : live ? 'Reconnecting…' : 'Not connected'}</b>
          <span>IP</span>
          {ips.length > 1
            ? <select value={ipIdx} onChange={(e) => setIpIdx(Number(e.target.value))} aria-label="LAN address">{ips.map((a, i) => <option key={a.address} value={i}>{a.address} — {a.name}{a.virtual ? ' (virtual)' : ''}</option>)}</select>
            : <b>{ip ?? '—'}</b>}
          <span>Port</span>
          <b>{s.server.port}{httpsOk && !s.server.secureMain ? <em> · https {s.server.httpsPort}</em> : null}</b>
        </div>
      )}

      {live && link && (
        <div className="vr-qr">
          <canvas ref={canvas} aria-label="QR code with the mobile link" />
          <div className="vr-qr-side">
            <div className="vr-proto" role="group" aria-label="Link type">
              <button className={useHttps ? 'is-on' : ''} disabled={!httpsOk} onClick={() => setSecure(true)} title="Gyroscope / WebXR need https">HTTPS</button>
              <button className={!useHttps ? 'is-on' : ''} onClick={() => setSecure(false)} title="Head tracking usually requires HTTPS">HTTP</button>
            </div>
            <p>{useHttps
              ? <>Scan with the phone (same Wi-Fi). It shows a certificate warning once: tap <i>Advanced → Proceed</i>. HTTPS is needed for the gyroscope.</>
              : <>HTTP link: no certificate warning, but phone browsers block the motion sensors here, so VR head tracking will not start. Use HTTPS for VR.</>}</p>
            <div className="vr-sess">Session <b>{s.session?.id}</b></div>
          </div>
        </div>
      )}
      {live && link && (
        <div className="vr-url">
          <code title={link}>{link.replace(/&k=.*/, '&k=…')}</code>
          <button onClick={copy}>{copied ? 'Copied' : 'Copy'}</button>
        </div>
      )}

      {live && (
        <div className="vr-dev">
          {d ? (
            <>
              <div><i className={`dot ${s.state === 'lost' ? 'dot-bad' : 'dot-ok'}`} /> <b>{d.model || 'Phone'}</b> {d.browser && <span>· {d.browser}</span>}</div>
              <div className="vr-dev-sub">
                {d.address && <span>{d.address}</span>}
                {d.screen && <span>{d.screen}</span>}
                <span>gyro: {d.gyro ?? '—'}</span>
                <span>WebXR: {d.webxr ? 'yes' : 'no'}</span>
                {s.mode && <span>mode: {s.mode === '360' ? '360°' : s.mode === 'cardboard' ? 'headset (stereo)' : 'headset (WebXR)'}</span>}
              </div>
            </>
          ) : <div className="vr-dev-sub"><i className="dot dot-wait" /> No phone connected yet.</div>}
        </div>
      )}

      {s.state === 'active' && <div className="vr-note">The phone controls the camera direction. On this laptop: <kbd>↑</kbd><kbd>↓</kbd> move, <kbd>H</kbd><kbd>L</kbd> height.</div>}
      {s.note && <div className="vr-note">{s.note}</div>}

      {live && (
        <details className="vr-help">
          <summary>Phone cannot connect?</summary>
          <ul>
            <li>Phone and laptop must be on the same Wi-Fi (not a guest network with client isolation).</li>
            <li>Windows Firewall: allow <b>Node.js</b> on <b>Private</b> networks (Windows Security → Firewall → Allow an app), and make sure this Wi-Fi is set to Private.</li>
            <li>Several addresses? Pick the Wi-Fi one above — virtual adapters are not reachable from the phone.</li>
          </ul>
        </details>
      )}

      <div className="vr-actions">
        {s.state === 'active' && <button className="btn btn-primary" onClick={() => vrSession.recenter()}>Recenter view</button>}
        {live && <button className="btn btn-danger" onClick={() => vrSession.end()}>End VR session</button>}
        {(s.state === 'ended' || s.state === 'error' || s.state === 'idle') && <button className="btn btn-primary" onClick={() => void vrSession.restart()}>{s.state === 'error' ? 'Retry' : 'Start new session'}</button>}
      </div>
    </div>
  )
}
