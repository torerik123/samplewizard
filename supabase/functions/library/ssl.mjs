// Supabase's managed PostgreSQL pooler can use a private certificate authority.
// Keep certificate and hostname verification enabled with either trust store.
export function databaseSsl(ca) {
  if (!ca) return "verify-full"
  return { ca: ca.replaceAll("\\n", "\n"), rejectUnauthorized: true }
}
