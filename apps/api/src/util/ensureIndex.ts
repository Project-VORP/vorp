/**
 * Add a global secondary index to an EXISTING table, lazily and idempotently.
 *
 * CreateTable can't add an index to a table that already exists, so this
 * describes the table and, if the index is missing, issues UpdateTable with
 * a GlobalSecondaryIndexUpdates.Create. DynamoDB then backfills it in the
 * background (minutes on a small table); while it's backfilling the index
 * status is CREATING and queries against it fail, so callers must keep their
 * old code path until this returns "ACTIVE".
 *
 * Cached per isolate: once ACTIVE we never describe again; while CREATING we
 * re-check at most every 30 s so a busy endpoint doesn't DescribeTable on
 * every request.
 *
 * Needs dynamodb:DescribeTable + dynamodb:UpdateTable on the table for the
 * API's IAM user. If that's missing (or anything else fails) this returns
 * "UNAVAILABLE" and the caller falls back — it never throws.
 */
import {
  DescribeTableCommand,
  UpdateTableCommand,
  type AttributeDefinition,
  type KeySchemaElement,
  type Projection,
} from "@aws-sdk/client-dynamodb";
import { rawDb } from "../db.js";

export type IndexState = "ACTIVE" | "CREATING" | "UNAVAILABLE";

const _state = new Map<string, { state: IndexState; checkedAt: number }>();
const RECHECK_MS = 30_000;
const FAILED_RECHECK_MS = 5 * 60_000;

export interface GsiSpec {
  table: string;
  indexName: string;
  attributes: AttributeDefinition[];
  keySchema: KeySchemaElement[];
  projection: Projection;
}

export async function ensureGsi(spec: GsiSpec): Promise<IndexState> {
  const cacheKey = `${spec.table}/${spec.indexName}`;
  const cached = _state.get(cacheKey);
  const now = Date.now();
  if (cached) {
    if (cached.state === "ACTIVE") return "ACTIVE";
    const wait = cached.state === "CREATING" ? RECHECK_MS : FAILED_RECHECK_MS;
    if (now - cached.checkedAt < wait) return cached.state;
  }
  const set = (state: IndexState) => { _state.set(cacheKey, { state, checkedAt: Date.now() }); return state; };

  try {
    const desc = await rawDb.send(new DescribeTableCommand({ TableName: spec.table }));
    const table = desc.Table;
    const gsi = table?.GlobalSecondaryIndexes?.find(g => g.IndexName === spec.indexName);
    if (gsi) {
      // Backfilling also shows as ACTIVE status with Backfilling=true on
      // some tables; only trust it once both say it's ready.
      if (gsi.IndexStatus === "ACTIVE" && !gsi.Backfilling) return set("ACTIVE");
      if (gsi.IndexStatus === "CREATING" || gsi.IndexStatus === "UPDATING" || gsi.Backfilling) return set("CREATING");
      return set("UNAVAILABLE"); // DELETING
    }

    // Missing: add it. Provisioned tables need throughput on the new index;
    // on-demand tables must not send it.
    const provisioned = table?.BillingModeSummary?.BillingMode === "PROVISIONED"
      || (!table?.BillingModeSummary && (table?.ProvisionedThroughput?.ReadCapacityUnits || 0) > 0);
    console.log(`[ensureGsi] adding ${spec.indexName} to ${spec.table}`);
    await rawDb.send(new UpdateTableCommand({
      TableName: spec.table,
      AttributeDefinitions: spec.attributes,
      GlobalSecondaryIndexUpdates: [{
        Create: {
          IndexName: spec.indexName,
          KeySchema: spec.keySchema,
          Projection: spec.projection,
          ...(provisioned ? {
            ProvisionedThroughput: {
              ReadCapacityUnits: table?.ProvisionedThroughput?.ReadCapacityUnits || 5,
              WriteCapacityUnits: table?.ProvisionedThroughput?.WriteCapacityUnits || 5,
            },
          } : {}),
        },
      }],
    }));
    return set("CREATING");
  } catch (err: any) {
    // Another isolate is already adding it (ResourceInUse / LimitExceeded
    // while the table is UPDATING) — treat as in progress.
    if (err?.name === "ResourceInUseException" || err?.name === "LimitExceededException") {
      return set("CREATING");
    }
    console.error(`[ensureGsi] ${spec.table}/${spec.indexName} failed:`, err?.name || err);
    return set("UNAVAILABLE");
  }
}
