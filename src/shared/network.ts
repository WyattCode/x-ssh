// Whether the machine has a live network path at all. Chromium's
// `navigator.onLine` follows the OS/NLA "internet connectivity" verdict, which
// on Windows can be false while real internet works (proxy, VPN, NCSI blocked).
// The main process therefore also checks the OS interface list and only calls
// the app offline when neither source sees a path.

export interface NetworkAddressLike {
  address: string
  family: string | number
  internal: boolean
}

/** True when at least one non-loopback interface has a usable unicast address.
 *  APIPA (169.254/16) and link-local IPv6 (fe80::/10) do not count: those mean
 *  the interface is up but DHCP/router connectivity is missing. */
export function hasActiveNetworkInterface(
  interfaces: Record<string, NetworkAddressLike[] | undefined>
): boolean {
  for (const list of Object.values(interfaces)) {
    for (const info of list ?? []) {
      if (info.internal || !info.address) continue
      const family = String(info.family)
      if (family === 'IPv4' || family === '4') {
        if (!info.address.startsWith('169.254.')) return true
      } else if (family === 'IPv6' || family === '6') {
        const addr = info.address.toLowerCase()
        if (addr !== '::1' && !addr.startsWith('fe80:')) return true
      }
    }
  }
  return false
}
