import { GetCommand } from "@aws-sdk/lib-dynamodb";
import { db } from "../db.js";

const BLOCKS_TABLE = "vorp-blocks";

/** True if either user has blocked the other. Blocks are two-way and
 *  silent, so callers should answer with the same response they'd give
 *  for a user who doesn't exist. */
export async function isBlockedEitherWay(a: string, b: string): Promise<boolean> {
  const [ab, ba] = await Promise.all([
    db.send(new GetCommand({ TableName: BLOCKS_TABLE, Key: { userId: a, blockedId: b } })),
    db.send(new GetCommand({ TableName: BLOCKS_TABLE, Key: { userId: b, blockedId: a } })),
  ]);
  return !!ab.Item || !!ba.Item;
}
