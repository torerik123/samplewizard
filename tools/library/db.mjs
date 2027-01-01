import { PGlite } from "@electric-sql/pglite"
import { readFile } from "node:fs/promises"
export async function fixture(db = new PGlite()) {
  await db.exec(`
 create schema auth;
 create function auth.jwt() returns jsonb language sql as $$ select current_setting('request.jwt.claims',true)::jsonb $$;
 create role anon; create role authenticated;
 create table emails(user_id uuid primary key default gen_random_uuid(),user_email text unique,settings jsonb);
 create table files(file_id bigint generated always as identity primary key,filename text not null,
    file_url text not null,created_at timestamptz default now(),uploaded_by uuid references emails);
 grant truncate on files to anon,authenticated;
 insert into emails(user_email) values ('one@example.test'),('two@example.test');
 `)
  await db.exec(await readFile("supabase/migrations/202612310001_library.sql", "utf8"))
  const bind =
    (tx) =>
    async (sql, values = []) =>
      (await tx.query(sql, values)).rows
  const query = bind(db)
  const owners = (await query("select * from emails order by user_email")).map((r) => r.user_id)
  return {
    db,
    owners,
    query,
    transaction: (fn) => db.transaction((tx) => fn(bind(tx))),
    bucket: "samplewizard-test-fixture",
    limits: { total: 50000, file: 2048, owner: 20000, save: true },
    storage: {
      sign: async (key) => "https://example.test/" + key,
      verify: async () => true,
      request: async () => new Response(),
    },
  }
}
