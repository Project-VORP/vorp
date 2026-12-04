/**
 * One-off admin script: clear the `disabled` flag on every user in vorp-users.
 *
 * New signups default to disabled=undefined (i.e. allowed), but some accounts
 * were manually flagged disabled=true at some point. This script flips them
 * back to enabled.
 *
 * Usage (from apps/api):
 *   VORP_AWS_KEY_ID=... VORP_AWS_SECRET=... VORP_AWS_REGION=us-east-1 \
 *     npx tsx src/scripts/enable-all-accounts.ts
 */

import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, ScanCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";

const region =
  process.env.VORP_AWS_REGION || process.env.AWS_REGION || "us-east-1";
const accessKeyId =
  process.env.VORP_AWS_KEY_ID || process.env.AWS_ACCESS_KEY_ID;
const secretAccessKey =
  process.env.VORP_AWS_SECRET || process.env.AWS_SECRET_ACCESS_KEY;

if (!accessKeyId || !secretAccessKey) {
  console.error(
    "Set VORP_AWS_KEY_ID and VORP_AWS_SECRET (or standard AWS_* equivalents) before running."
  );
  process.exit(1);
}

const USERS_TABLE = process.env.USERS_TABLE || "vorp-users";

const db = DynamoDBDocumentClient.from(
  new DynamoDBClient({
    region,
    credentials: { accessKeyId, secretAccessKey },
  })
);

async function main() {
  console.log(`Scanning ${USERS_TABLE} for disabled users in region ${region}…`);

  let lastKey: Record<string, unknown> | undefined;
  let flipped = 0;
  let scanned = 0;

  do {
    const res = await db.send(
      new ScanCommand({
        TableName: USERS_TABLE,
        FilterExpression: "#disabled = :true",
        ExpressionAttributeNames: { "#disabled": "disabled" },
        ExpressionAttributeValues: { ":true": true },
        ExclusiveStartKey: lastKey as any,
        ProjectionExpression: "userId, email, username",
      })
    );
    scanned += res.ScannedCount || 0;
    const items = res.Items || [];
    for (const item of items) {
      await db.send(
        new UpdateCommand({
          TableName: USERS_TABLE,
          Key: { userId: item.userId },
          UpdateExpression: "SET #disabled = :false",
          ExpressionAttributeNames: { "#disabled": "disabled" },
          ExpressionAttributeValues: { ":false": false },
        })
      );
      flipped++;
      console.log(`  enabled ${item.username} (${item.email})`);
    }
    lastKey = res.LastEvaluatedKey as Record<string, unknown> | undefined;
  } while (lastKey);

  console.log(
    `\nDone. Enabled ${flipped} previously-disabled users out of ${scanned} scanned.`
  );
}

main().catch((err) => {
  console.error("Script failed:", err);
  process.exit(1);
});
