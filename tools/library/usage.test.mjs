// @vitest-environment node
import { it, expect } from "vitest"
import { level, reconcileUsage } from "./usage.mjs"

it("alerts on the exact warning and action boundaries and rejects missing readings", () => {
  expect([69, 70, 79, 80, 101].map(n => level(n, 100))).toEqual([
    "ok", "warning", "warning", "action", "action",
  ])
  expect(() => level(undefined, 100)).toThrow()
  expect(() => level(0, 0)).toThrow()
})

it("includes outstanding reservations and untracked bytes without exposing private keys", () => {
  const rows = ["ready", "pending", "deleting", "stale", "deleted"].map((state) => ({
    uploaded_by: "owner", file_url: "r2://bucket/owner/" + state, r2_bytes: "100", r2_state: state,
  }))
  const object = (key, size = 100) => ({ key: "owner/" + key, size })
  const check = (objects) => reconcileUsage(rows, objects, "bucket", 1000)
  expect(check([object("ready"), object("stale")])).toMatchObject({
    physicalBytes: 200, accounted: 400, status: "ok", missing: 0,
  })
  const alerts = check([object("ready", 150), object("deleted"), object("unknown", 44)])
  expect(alerts).toMatchObject({
    reserved: 400, physicalBytes: 294, accounted: 594, extraBytes: 144,
    missing: 1, extra: 2, changed: 1, status: "action",
  })
  expect(JSON.stringify(alerts)).not.toContain("owner/")
  expect(() => check([object("ready"), object("ready")])).toThrow()
  expect(() => reconcileUsage(rows, [], "another", 1000)).toThrow()
})
