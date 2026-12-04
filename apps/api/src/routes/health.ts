import { Router } from "express";
import { ListTablesCommand } from "@aws-sdk/client-dynamodb";
import { PutObjectCommand } from "@aws-sdk/client-s3";
import { makeS3Client } from "../s3client.js";
import { rawDb } from "../db.js";

const router = Router();

const s3 = makeS3Client();
const QUEUE_BUCKET = process.env.QUEUE_BUCKET || "vorp-file-queue";

interface CheckResult { name: string; ok: boolean; ms: number; error?: string }

async function timed(name: string, fn: () => Promise<unknown>): Promise<CheckResult> {
  const start = Date.now();
  try {
    await fn();
    return { name, ok: true, ms: Date.now() - start };
  } catch (e: any) {
    // This endpoint is public. AWS error messages carry the account id,
    // IAM user ARN and bucket/table names ("User: arn:aws:iam::1234…:user/
    // vorp-api is not authorized…"), so log the detail and only return the
    // error's short name.
    console.error(`[health] ${name} check failed:`, e);
    return { name, ok: false, ms: Date.now() - start, error: String(e?.name || e?.Code || "error").slice(0, 60) };
  }
}

/**
 * Deep health check — pings every external dependency. Used for
 * uptime monitors / status pages so an outage on DynamoDB or S3
 * surfaces here before users report it.
 */
/** /deep is for the owner's monitor only: it hits DynamoDB, writes to S3 and
 *  calls Cloudflare on every request, so an open endpoint was a free way to
 *  run up cost/noise. Callers must send `x-admin-secret: <ADMIN_SECRET>`;
 *  anyone else gets 404 (the cheap "/" check stays public). */
function adminSecretOk(given: unknown): boolean {
  const expected = process.env.ADMIN_SECRET || "";
  if (expected.length < 16 || typeof given !== "string") return false;
  let diff = given.length ^ expected.length;
  for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ (given.charCodeAt(i) || 0);
  return diff === 0;
}

router.get("/deep", async (req, res) => {
  if (!adminSecretOk(req.headers["x-admin-secret"])) {
    res.status(404).json({ error: "Not found" });
    return;
  }
  const checks = await Promise.all([
    timed("dynamodb", () => rawDb.send(new ListTablesCommand({ Limit: 1 }))),
    // Write a tiny sentinel to the bucket the API actually uses. The old
    // ListBucketsCommand probe needed the account-wide s3:ListAllMyBuckets
    // grant the vorp-api user (correctly) doesn't have, so this endpoint
    // 503'd even when S3 was fine; HeadBucket is out for the same reason
    // (needs bucket-level s3:ListBucket, policy is object-level only).
    // PutObject is a permission we hold AND the capability every queue
    // send depends on — if this write fails, transfers really are down.
    // Fixed key, overwritten per probe: no growth, ~$0.02/mo at 1/min.
    timed("s3",       () => s3.send(new PutObjectCommand({
      Bucket: QUEUE_BUCKET,
      Key: "health/s3-probe",
      Body: new Date().toISOString(),
      ContentType: "text/plain",
    }))),
    timed("turn",     async () => {
      const cfId  = process.env.CF_TURN_KEY_ID;
      if (!cfId) return; // not configured = nothing to check
      // Cheap probe: a HEAD against the CF rtc.live host. We don't
      // generate real creds here to keep this idempotent + free.
      const r = await fetch("https://rtc.live.cloudflare.com/", { method: "HEAD" });
      if (!r.ok && r.status !== 404 && r.status !== 405) throw new Error(`turn host ${r.status}`);
    }),
  ]);
  const ok = checks.every(c => c.ok);
  res.status(ok ? 200 : 503).json({ ok, checks, ts: new Date().toISOString() });
});

router.get("/", (_req, res) => res.json({ ok: true, service: "vorp-api" }));

export default router;
