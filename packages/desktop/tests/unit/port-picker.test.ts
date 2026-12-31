import { describe, expect, test } from "bun:test"
import { createServer } from "node:net"
import { isPortAvailable, pickLocalPort } from "../../src/engine/port-picker"

describe("port-picker", () => {
  test("prefers preferredPort (default 3000) when available", async () => {
    const tried: number[] = []
    const port = await pickLocalPort({
      preferredPort: 3000,
      checkPort: async (p) => {
        tried.push(p)
        return p === 3000
      },
    })
    expect(port).toBe(3000)
    expect(tried).toEqual([3000])
  })

  test("falls back deterministically through 3001..3010 when 3000 is busy", async () => {
    const tried: number[] = []
    const port = await pickLocalPort({
      preferredPort: 3000,
      checkPort: async (p) => {
        tried.push(p)
        return p === 3003
      },
    })
    expect(port).toBe(3003)
    expect(tried).toEqual([3000, 3001, 3002, 3003])
  })

  test("falls back to 0 when preferredPort and 3001..3010 are all occupied", async () => {
    const tried: number[] = []
    const port = await pickLocalPort({
      preferredPort: 3000,
      checkPort: async (p) => {
        tried.push(p)
        return false
      },
    })
    expect(port).toBe(0)
    expect(tried).toEqual([3000, 3001, 3002, 3003, 3004, 3005, 3006, 3007, 3008, 3009, 3010])
  })

  test("returns 0 immediately when preferredPort is 0", async () => {
    let called = false
    const port = await pickLocalPort({
      preferredPort: 0,
      checkPort: async () => {
        called = true
        return true
      },
    })
    expect(port).toBe(0)
    expect(called).toBe(false)
  })

  test("isPortAvailable detects occupied vs free local TCP ports", async () => {
    const server = createServer()
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()))
    const address = server.address()
    const boundPort = typeof address === "object" && address ? address.port : 0

    try {
      expect(boundPort).toBeGreaterThan(0)
      expect(await isPortAvailable(boundPort, "127.0.0.1")).toBe(false)
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }

    expect(await isPortAvailable(boundPort, "127.0.0.1")).toBe(true)
  })
})
