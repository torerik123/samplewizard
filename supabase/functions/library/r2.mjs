import { AwsClient, AwsV4Signer } from "aws4fetch"

export const mime = { wav: "audio/wav", webm: "audio/webm" }

// Edge secrets are shared by the project's functions. Never pick up a legacy signer's keys.
export function libraryBucket(env) {
  const config = {
    R2_ACCOUNT_ID: env.LIBRARY_R2_ACCOUNT_ID,
    R2_BUCKET: env.LIBRARY_R2_BUCKET,
    R2_ACCESS_KEY_ID: env.LIBRARY_R2_ACCESS_KEY_ID,
    R2_SECRET_ACCESS_KEY: env.LIBRARY_R2_SECRET_ACCESS_KEY,
  }
  if (!config.R2_ACCESS_KEY_ID || !config.R2_SECRET_ACCESS_KEY)
    throw Error("Missing Library credentials")
  return bucket(config)
}

export function bucket(env) {
  const { R2_ACCOUNT_ID: account, R2_BUCKET: name } = env
  if (!/^[a-f0-9]{32}$/.test(account ?? "") || !/^[a-z0-9-]{3,63}$/.test(name ?? ""))
    throw Error("Invalid R2 configuration")
  const config = {
    service: "s3",
    region: "auto",
    accessKeyId: env.R2_ACCESS_KEY_ID,
    secretAccessKey: env.R2_SECRET_ACCESS_KEY,
  }
  const client = new AwsClient({ ...config, retries: 2 })
  const object = (key) => {
    if (!/^[a-z0-9/-]+$/i.test(key)) throw Error("Invalid object key")
    return `https://${account}.r2.cloudflarestorage.com/${name}/${key}`
  }
  return {
    name,
    request: (key, init) => client.fetch(object(key), init),
    async sign(key, upload, datetime) {
      const headers = upload
        ? {
            "content-type": mime[upload.format],
            "if-none-match": "*",
            // Chrome supplies this header for a Blob. Include it in the signature.
            "content-length": String(upload.bytes),
          }
        : {}
      const signer = new AwsV4Signer({
        ...config,
        url: object(key) + "?X-Amz-Expires=60",
        datetime,
        method: upload ? "PUT" : "GET",
        headers,
        signQuery: true,
        allHeaders: true,
      })
      return (await signer.sign()).url.href
    },
    async verify(row) {
      const result = await client.fetch(object(row.object_key), {
        headers: { Range: "bytes=0-43" },
      })
      if (
        result.status !== 206 ||
        result.headers.get("content-range") !== `bytes 0-43/${row.bytes}` ||
        result.headers.get("content-type") !== mime[row.format]
      )
        return false
      const bytes = new Uint8Array(await result.arrayBuffer())
      const id = String.fromCharCode(...bytes.slice(0, 4))
      return row.format === "wav"
        ? id === "RIFF" && String.fromCharCode(...bytes.slice(8, 12)) === "WAVE"
        : id === "\x1a\x45\xdf\xa3" && new TextDecoder().decode(bytes).includes("webm")
    },
  }
}
