import { readFile } from "node:fs/promises"
import { pathToFileURL } from "node:url"
import { report } from "./inventory.mjs"
import { level } from "./usage.mjs"

// Inputs are other usage plus a representative month's forecast. Use decimal bytes.
export function budget(inventory, usage) {
  const gb = 1e9
  const checks = {}
  const value = (key) => {
    if (!Number.isSafeInteger(usage[key]) || usage[key] < 0)
      throw Error("Missing or invalid " + key)
    return usage[key]
  }
  function check(key, estimated, allowance) {
    checks[key] = { estimated, allowance, withinMargin: estimated <= allowance * 0.8 }
  }
  check(
    "database",
    inventory.databaseBytes + inventory.estimatedMetadataBytes + value("otherDatabaseBytes"),
    500e6,
  )
  check(
    "remainingStorage",
    inventory.buckets
      .filter((b) => b.bucket_id !== "uploaded_files")
      .reduce((s, b) => s + Number(b.bytes), 0) +
      (inventory.retained?.bytes ?? 0) +
      value("otherProjectStorageBytes"),
    gb,
  )
  const passes = value("copyPasses")
  if (passes < 1) throw Error("At least one copy pass required")
  const preDowngradeEgressBytes = passes * inventory.bytes
  check("proEgress", value("proOtherEgressBytes") + preDowngradeEgressBytes, 250 * gb)
  check("egress", value("egressBytes"), 5 * gb)
  check("cachedEgress", value("cachedEgressBytes"), 5 * gb)
  check("functions", value("functionInvocations"), 500000)
  check(
    "r2Storage",
    inventory.bytes + value("otherR2Bytes") + value("growthAndStagingBytes"),
    10 * gb,
  )
  check("r2ClassA", inventory.initialCopy.classA + value("otherA"), 1e6)
  check("r2ClassB", inventory.initialCopy.classB * passes + value("otherB"), 10e6)
  const alerts = Object.entries(checks)
    .map(([metric, { estimated, allowance }]) => ({ metric, status: level(estimated, allowance) }))
    .filter(({ status }) => status !== "ok")
  return {
    checks,
    alerts,
    preDowngradeEgressBytes,
    withinMargin:
      inventory.problems.length === 0 && Object.values(checks).every((c) => c.withinMargin),
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const read = async (path) => JSON.parse(await readFile(path, "utf8"))
  const result = budget(await read(process.argv[2]), await read(process.argv[3]))
  await report(process.argv[4], result)
  for (const { metric, status } of result.alerts)
    console.warn("Projected allowance", metric, status)
  if (!result.withinMargin || result.alerts.some(({ status }) => status === "action"))
    process.exitCode = 2
}
