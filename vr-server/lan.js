/**
 * LAN address detection (never hard-coded): IPv4, non-internal interfaces from os.networkInterfaces(),
 * ranked so the Wi-Fi / Ethernet adapter a phone can reach comes first and virtual adapters (Hyper-V,
 * WSL, VirtualBox, VMware, Docker, VPN) come last.
 */
import os from 'node:os'

const VIRTUAL = /vethernet|virtual|vmware|vbox|hyper-?v|wsl|docker|loopback|tailscale|zerotier|vpn|tap|tun|hamachi|bluetooth/i

function score(name, address) {
  let s = 0
  if (/wi-?fi|wlan|wireless|wl/i.test(name)) s += 4
  else if (/ethernet|^eth|^en/i.test(name)) s += 3
  if (VIRTUAL.test(name)) s -= 8
  if (address.startsWith('192.168.')) s += 2
  else if (address.startsWith('10.')) s += 1
  else if (/^172\.(1[6-9]|2\d|3[01])\./.test(address)) s += 0 // often Docker / WSL
  return s
}

/** [{ address, name, virtual }] best first. */
export function lanAddresses() {
  const out = []
  for (const [name, list] of Object.entries(os.networkInterfaces())) {
    for (const a of list ?? []) {
      const v4 = a.family === 'IPv4' || a.family === 4
      if (!v4 || a.internal || a.address.startsWith('169.254.')) continue
      out.push({ address: a.address, name, virtual: VIRTUAL.test(name), score: score(name, a.address) })
    }
  }
  out.sort((x, y) => y.score - x.score)
  return out.map(({ address, name, virtual }) => ({ address, name, virtual }))
}
