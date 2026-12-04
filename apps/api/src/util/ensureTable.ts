import {
  CreateTableCommand,
  DescribeTableCommand,
  ResourceNotFoundException,
  UpdateTimeToLiveCommand,
  type CreateTableCommandInput,
} from "@aws-sdk/client-dynamodb";
import { rawDb } from "../db.js";

/**
 * Self-heal a DynamoDB table on first use. Idempotent + cached: once
 * a table is confirmed alive, every subsequent call returns instantly.
 *
 * Pattern collected here so routes don't keep duplicating the
 * describe / create / poll dance. Pass the full CreateTable input so
 * the caller controls schema (key + GSIs + billing). Optionally enable
 * TTL on a named attribute via `ttlAttribute`.
 *
 * Why module-scoped cache: even if a single Netlify function instance
 * handles many requests, the first one absorbs the cold-start cost
 * and the rest see the in-memory `Set` and skip the round-trip.
 */
const _ensured = new Set<string>();

export async function ensureTable(
  input: CreateTableCommandInput,
  opts: { ttlAttribute?: string } = {},
): Promise<void> {
  const name = input.TableName!;
  if (_ensured.has(name)) return;

  // Fast path: table already exists.
  try {
    await rawDb.send(new DescribeTableCommand({ TableName: name }));
    _ensured.add(name);
    return;
  } catch (err: any) {
    if (!(err instanceof ResourceNotFoundException) && err?.name !== "ResourceNotFoundException") throw err;
  }

  console.log("[ensureTable] creating", name);
  await rawDb.send(new CreateTableCommand(input));

  // Poll for ACTIVE — pay-per-request tables typically come up in
  // 2-10s. Cap at 30 attempts (30s) so we never block forever.
  for (let i = 0; i < 30; i++) {
    await new Promise(r => setTimeout(r, 1000));
    try {
      const desc = await rawDb.send(new DescribeTableCommand({ TableName: name }));
      if (desc.Table?.TableStatus === "ACTIVE") break;
    } catch {}
  }

  if (opts.ttlAttribute) {
    try {
      await rawDb.send(new UpdateTimeToLiveCommand({
        TableName: name,
        TimeToLiveSpecification: { AttributeName: opts.ttlAttribute, Enabled: true },
      }));
    } catch (e) {
      console.warn(`[ensureTable] TTL enable failed for ${name} (non-fatal):`, e);
    }
  }

  _ensured.add(name);
  console.log("[ensureTable] ready", name);
}
