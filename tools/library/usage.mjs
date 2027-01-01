// Run in the private operator process. Pass a complete paginated object listing
// and all catalog states. Reports contain totals only, never object names.
import { keyFor, level } from "../../supabase/functions/library/actions.mjs"

export { level }

export function reconcileUsage(rows, objects, bucket, limit) {
  const physical = new Map()
  let physicalBytes = 0
  for (const { key, size } of objects) {
    if (!key || physical.has(key) || !Number.isSafeInteger(size) || size < 0)
      throw Error("Invalid bucket listing")
    physical.set(key, size)
    physicalBytes += size
  }
  const expected = new Set()
  let reserved = 0, missing = 0, changed = 0, excess = 0
  for (const row of rows) {
    if (row.r2_state == null || row.r2_state === "deleted") continue
    const key = keyFor(row.file_url, bucket, row.uploaded_by)
    const bytes = Number(row.r2_bytes)
    if (
      expected.has(key) || !Number.isSafeInteger(bytes) || bytes < 44 ||
      !["ready", "pending", "deleting", "stale"].includes(row.r2_state)
    ) throw Error("Invalid catalog entry")
    expected.add(key)
    reserved += bytes
    if (!physical.has(key)) {
      if (row.r2_state === "ready" || row.r2_state === "stale") missing++
      continue
    }
    if (physical.get(key) !== bytes) {
      changed++
      excess += Math.max(0, physical.get(key) - bytes)
    }
    physical.delete(key)
  }
  const extraBytes = [...physical.values()].reduce((total, bytes) => total + bytes, 0)
  const accounted = reserved + excess + extraBytes
  const usage = level(accounted, limit)
  const extra = physical.size
  return {
    physicalBytes, reserved, accounted, missing, changed, extra, extraBytes,
    status: missing || changed || extra ? "action" : usage,
  }
}
