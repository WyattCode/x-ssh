import { describe, expect, it } from 'vitest'
import { hasActiveNetworkInterface } from './network'

describe('hasActiveNetworkInterface', () => {
  it('treats a live IPv4 or global IPv6 interface as online', () => {
    expect(
      hasActiveNetworkInterface({
        en0: [{ address: '192.168.1.20', family: 'IPv4', internal: false }]
      })
    ).toBe(true)
    expect(
      hasActiveNetworkInterface({
        en0: [{ address: '240e:3b0:1::1', family: 'IPv6', internal: false }]
      })
    ).toBe(true)
  })

  it('ignores loopback, APIPA and link-local addresses', () => {
    expect(
      hasActiveNetworkInterface({
        lo0: [{ address: '127.0.0.1', family: 'IPv4', internal: true }],
        lo6: [{ address: '::1', family: 'IPv6', internal: true }],
        eth0: [{ address: '169.254.12.3', family: 'IPv4', internal: false }],
        en1: [{ address: 'fe80::1', family: 'IPv6', internal: false }],
        en2: [{ address: 'fe90::1', family: 'IPv6', internal: false }],
        en3: [{ address: 'febf::1', family: 'IPv6', internal: false }]
      })
    ).toBe(false)
  })

  it('handles numeric family values and empty interface maps', () => {
    expect(
      hasActiveNetworkInterface({
        wlan0: [{ address: '10.0.0.5', family: 4, internal: false }]
      })
    ).toBe(true)
    expect(hasActiveNetworkInterface({})).toBe(false)
    expect(hasActiveNetworkInterface({ en0: undefined })).toBe(false)
  })
})
