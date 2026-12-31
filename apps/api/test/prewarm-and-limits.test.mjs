// Regression test for prewarm Content-Length signing (exact AES-GCM tag) and local API config.
// Run: node apps/api/test/prewarm-and-limits.test.mjs

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { S3Client, PutObjectCommand } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";

const dir = path.dirname(fileURLToPath(import.meta.url));
const prewarmSrc = fs.readFileSync(path.join(dir, "../src/routes/prewarm.ts"), "utf8");
const apiIdxSrc = fs.readFileSync(path.join(dir, "../src/index.ts"), "utf8");

// 1. S3 signs Content-Length on presigned PUTs, so overhead must match the 16-byte GCM tag.
const s3 = new S3Client({
  region: "us-east-1",
  credentials: { accessKeyId: "AKIAFAKE", secretAccessKey: "FAKE" },
});
const url = await getSignedUrl(
  s3,
  new PutObjectCommand({ Bucket: "b", Key: "k", ContentType: "application/octet-stream", ContentLength: 1016 }),
  { expiresIn: 60 },
);
assert(
  (new URL(url).searchParams.get("X-Amz-SignedHeaders") || "").includes("content-length"),
  "presigned PUT must cover content-length",
);
assert(
  /const\s+CIPHERTEXT_OVERHEAD\s*=\s*16\s*;/.test(prewarmSrc),
  "prewarm CIPHERTEXT_OVERHEAD must equal the 16-byte AES-GCM tag",
);

// 2. Local Express API mounts /prewarm and /admin and orders large JSON parsers before 32kb.
assert(apiIdxSrc.includes('"/prewarm"') && apiIdxSrc.includes('"/admin"'), "local API must mount /prewarm and /admin");
const defPos = apiIdxSrc.indexOf('limit: "32kb"');
assert(defPos > 0, "default 32kb JSON parser missing");
assert(apiIdxSrc.indexOf('"/workspaces"') < defPos, "/workspaces parser must precede 32kb default");
assert(apiIdxSrc.indexOf('"/storage"') < defPos, "/storage parser must precede 32kb default");

console.log("ALL API PREWARM & LIMIT TESTS PASSED");
