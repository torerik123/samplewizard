import { execFileSync } from "node:child_process"
import { readFile, readdir } from "node:fs/promises"
import { join, relative, resolve } from "node:path"
import { sha } from "./backup.mjs"

// Build inputs are public. Reject a server key before it can enter a bundle.
export function releaseInputs(env) {
  const target = env.VITE_SUPABASE_URL
  const key = env.VITE_SUPABASE_ANON_KEY
  const ref = /^https:\/\/([a-z0-9]{20})\.supabase\.co$/.exec(target)?.[1]
  const endpoint = target + "/functions/v1/library"
  if (!ref || (env.VITE_LIBRARY_URL && env.VITE_LIBRARY_URL !== endpoint))
    throw Error("Expected one Supabase project for the Library release")
  let claims
  try {
    claims = JSON.parse(Buffer.from(key.split(".")[1], "base64url"))
  } catch {
    throw Error("Expected the public Supabase anon key")
  }
  if (claims?.role !== "anon" || claims.ref !== ref)
    throw Error("Expected the matching public Supabase anon key")
  return { target, endpoint, key }
}

// Compare every file with a clean build before launching it. Never extract
// archive-supplied paths or print the contents of a mismatched bundle.
export async function verifyPackage(archive, build, { endpoint, key }) {
  const zip = resolve(archive)
  const unpack = (mode, ...files) =>
    execFileSync("unzip", [mode, zip, ...files], { stdio: "pipe", maxBuffer: 16e6 })
  const digest = sha(await readFile(zip))
  const entries = unpack("-Z1").toString().replace(/\n$/, "").split("\n").sort()
  const expected = (await readdir(resolve(build), { recursive: true, withFileTypes: true }))
    .filter((entry) => !entry.isDirectory())
    .map((entry) => relative(build, join(entry.parentPath ?? entry.path, entry.name)))
    .filter((name) => name !== ".vite/manifest.json")
    .sort()
  if (!expected.includes("manifest.json") || entries.length !== expected.length ||
      expected.some((path, i) => path !== entries[i] || !/^[\w.-]+(?:\/[\w.-]+)*$/.test(path)))
    throw Error("Package files differ from the clean build")
  let bundled = ""
  for (const path of expected) {
    const original = await readFile(join(build, path))
    if (!original.equals(unpack("-p", path))) throw Error("Packaged bytes differ from the clean build")
    if (/\.(js|json|html|css)$/.test(path)) bundled += original.toString() + "\n"
  }
  if (!bundled.includes(endpoint) || !bundled.includes(key) ||
      /fixture\.test|service_role|sb_secret_|sbp_[a-z0-9]{20}|R2_SECRET_ACCESS_KEY|LIBRARY_DATABASE_URL|postgres(ql)?:\/\//i.test(bundled))
    throw Error("Review package endpoints or credentials")
  for (const [token] of bundled.matchAll(/eyJ[\w-]+\.[\w-]+\.[\w-]+/g))
    if (token !== key) throw Error("Unexpected token in package")
  if (digest !== sha(await readFile(zip))) throw Error("Package changed during review")
  return { sha256: digest, entries: expected.length }
}
