export class LibraryError extends Error {
  constructor(status, message) {
    super(message)
    this.status = status
  }
}

export async function subject(token, env, request = fetch) {
  if (!token?.startsWith("Bearer ")) throw new LibraryError(401, "Sign in again")
  const response = await request(env.SUPABASE_URL + "/rest/v1/rpc/library_identity", {
    method: "GET",
    headers: { Authorization: token, apikey: env.SUPABASE_ANON_KEY },
    redirect: "error",
    signal: AbortSignal.timeout(8000),
  })
  if (!response.ok)
    throw new LibraryError(response.status >= 500 ? 503 : 401, "Unable to verify session")
  const email = await response.json()
  if (typeof email !== "string" || !email.trim())
    throw new LibraryError(401, "Library session required")
  return email
}

// Use the same email mapping as the current Library. Never accept an owner from the request body.
export async function access(query, email, limit) {
  const owners = await query(
    "select user_id::text as id from public.emails where user_email=$1 limit 2",
    [email],
  )
  if (owners.length !== 1) throw new LibraryError(403, "Library access unavailable")
  const [account] = await query(
    `insert into library_private.request_windows as w(owner_id) values($1)
    on conflict(owner_id) do update set
    requests=case when w.window_start<=now()-interval '1 minute' then 1 else w.requests+1 end,
    window_start=case when w.window_start<=now()-interval '1 minute' then now() else w.window_start end
    returning owner_id,requests`,
    [owners[0].id],
  )
  if (account.requests > limit) throw new LibraryError(429, "Try again in a minute")
  return account.owner_id
}
