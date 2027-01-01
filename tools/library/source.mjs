import { randomUUID } from "node:crypto"

export async function downloadSource(row, env, request = fetch) {
  const url = new URL(env.SUPABASE_URL)
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash)
    throw Error("HTTPS project origin required")
  if (!env.SUPABASE_SERVICE_ROLE_KEY) throw Error("Missing source credentials")
  url.pathname =
    "/storage/v1/object/authenticated/uploaded_files/" +
    row.name.split("/").map(encodeURIComponent).join("/")
  for (let i = 0; i < 3; i++) {
    // The hosted authenticated endpoint can return a HIT even for a new cacheNonce.
    // A unique suggested download name varies Content-Disposition without changing the object.
    const nonce = randomUUID()
    url.searchParams.set("cacheNonce", nonce)
    url.searchParams.set("download", nonce)
    try {
      const result = await request(url, {
        headers: {
          Authorization: "Bearer " + env.SUPABASE_SERVICE_ROLE_KEY,
          apikey: env.SUPABASE_SERVICE_ROLE_KEY,
        },
        redirect: "error",
        signal: AbortSignal.timeout(120000),
      })
      const cached = /^(HIT|STALE|UPDATING)$/i.test(result.headers.get("cf-cache-status") || "")
      if (result.ok && !cached) return new Uint8Array(await result.arrayBuffer())
      await result.body?.cancel()
      if (!cached && result.status < 500 && ![408, 429].includes(result.status)) break
    } catch (error) {
      // A timeout or a dropped body can interrupt the GET even after headers arrived.
      if (!(error instanceof TypeError) && error.name !== "TimeoutError") throw error
    }
    if (i < 2) await new Promise((resolve) => setTimeout(resolve, 500 * (i + 1)))
  }
  throw Error("Source download failed")
}
