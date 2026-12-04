import { S3Client } from "@aws-sdk/client-s3";
import { FetchHttpHandler } from "@smithy/fetch-http-handler";

// Shared S3 client. On Cloudflare Workers the SDK must use the native `fetch`
// handler (not Node's https handler under nodejs_compat) or S3 network calls —
// multipart complete, copy, delete — hang for tens of seconds and time out.
// Presigning is local and unaffected, but the network ops need this. Mirrors
// db.ts. Safe on Node 18+ too (global fetch).
export function makeS3Client(): S3Client {
  return new S3Client({
    region: process.env.VORP_AWS_REGION || process.env.AWS_REGION || "us-east-1",
    ...(process.env.VORP_AWS_KEY_ID && {
      credentials: {
        accessKeyId: process.env.VORP_AWS_KEY_ID,
        secretAccessKey: process.env.VORP_AWS_SECRET || "",
      },
    }),
    maxAttempts: 3,
    requestHandler: new FetchHttpHandler({ requestTimeout: 15000 }),
  });
}
