import { describe, expect, test } from "bun:test"
import { RemoteServerAdapter } from "../../src/engine/remote-server-adapter"
import type { EngineStatusSnapshot } from "../../src/shared/engine-types"

function mockJsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  })
}

describe("RemoteServerAdapter", () => {
  test("rejects non-HTTP(S) URLs with REMOTE_URL_INVALID", async () => {
    const adapter = new RemoteServerAdapter({ heartbeatIntervalMs: 0 })
    await expect(adapter.start({ remoteUrl: "file:///etc/passwd" })).rejects.toThrow()
    expect(adapter.getStatus().state).toBe("error")
    expect(adapter.getStatus().error?.code).toBe("REMOTE_URL_INVALID")
  })

  test("probes /api/health?fast=1, retries once on transient failure, and enters ready", async () => {
    let calls = 0
    const seenUrls: string[] = []
    const adapter = new RemoteServerAdapter({
      heartbeatIntervalMs: 0,
      retryDelayMs: 5,
      fetchFn: (async (input: string | URL | Request) => {
        calls++
        seenUrls.push(String(input))
        if (calls === 1) {
          throw new Error("ECONNRESET")
        }
        return mockJsonResponse({ status: "ok", version: "0.21.0" })
      }) as unknown as typeof fetch,
    })

    const snapshots: EngineStatusSnapshot[] = []
    adapter.onEvent((ev) => {
      if (ev.type === "status") snapshots.push(ev.snapshot)
    })

    const ready = await adapter.start({ remoteUrl: "https://spark.example.com/" })
    expect(ready).toEqual({
      mode: "remote",
      url: "https://spark.example.com",
      version: "0.21.0",
      host: "spark.example.com",
      port: 443,
    })
    expect(calls).toBe(2)
    expect(seenUrls[0]).toBe("https://spark.example.com/api/health?fast=1")
    expect(snapshots[0].phase).toBe("connecting")
    expect(snapshots[snapshots.length - 1].state).toBe("ready")
    expect(await adapter.getLogLocation()).toBeNull()
  })

  test("fails with REMOTE_UNREACHABLE when target is not Fourth Spark", async () => {
    const adapter = new RemoteServerAdapter({
      heartbeatIntervalMs: 0,
      initialRetries: 0,
      fetchFn: (async () => mockJsonResponse({ hello: "world" })) as unknown as typeof fetch,
    })

    await expect(adapter.start({ remoteUrl: "http://10.0.0.5:3000" })).rejects.toThrow()
    expect(adapter.getStatus().state).toBe("error")
    expect(adapter.getStatus().error?.code).toBe("REMOTE_UNREACHABLE")
  })

  test("heartbeat transitions ready -> degraded -> ready and stop() disconnects without remote calls", async () => {
    let callCount = 0
    const adapter = new RemoteServerAdapter({
      heartbeatIntervalMs: 25,
      initialRetries: 0,
      fetchFn: (async () => {
        callCount++
        if (callCount === 2) {
          throw new Error("temporary network drop")
        }
        return mockJsonResponse({ status: "ok", version: "0.21.0" })
      }) as unknown as typeof fetch,
    })

    const states: string[] = []
    adapter.onEvent((ev) => {
      if (ev.type === "status") states.push(ev.snapshot.state)
    })

    await adapter.start({ remoteUrl: "http://127.0.0.1:4123" })
    await new Promise((r) => setTimeout(r, 95))

    const countBeforeStop = callCount
    await adapter.stop()
    await new Promise((r) => setTimeout(r, 50))

    expect(states).toContain("ready")
    expect(states).toContain("degraded")
    expect(adapter.getStatus().state).toBe("stopped")
    // No extra network calls after stop()
    expect(callCount).toBe(countBeforeStop)
  })
})
