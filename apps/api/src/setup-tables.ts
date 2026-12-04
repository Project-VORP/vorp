/**
 * Run once to create DynamoDB tables:
 *   npx tsx src/setup-tables.ts
 */

import {
  DynamoDBClient,
  CreateTableCommand,
  type CreateTableCommandInput,
} from "@aws-sdk/client-dynamodb";

const client = new DynamoDBClient({
  region: process.env.AWS_REGION || "us-east-1",
});

const tables: CreateTableCommandInput[] = [
  {
    TableName: "vorp-users",
    KeySchema: [{ AttributeName: "userId", KeyType: "HASH" }],
    AttributeDefinitions: [
      { AttributeName: "userId", AttributeType: "S" },
      { AttributeName: "email", AttributeType: "S" },
      { AttributeName: "username", AttributeType: "S" },
    ],
    GlobalSecondaryIndexes: [
      {
        IndexName: "email-index",
        KeySchema: [{ AttributeName: "email", KeyType: "HASH" }],
        Projection: { ProjectionType: "ALL" },
        ProvisionedThroughput: { ReadCapacityUnits: 5, WriteCapacityUnits: 5 },
      },
      {
        IndexName: "username-index",
        KeySchema: [{ AttributeName: "username", KeyType: "HASH" }],
        Projection: { ProjectionType: "ALL" },
        ProvisionedThroughput: { ReadCapacityUnits: 5, WriteCapacityUnits: 5 },
      },
    ],
    ProvisionedThroughput: { ReadCapacityUnits: 5, WriteCapacityUnits: 5 },
  },
  {
    TableName: "vorp-friends",
    KeySchema: [
      { AttributeName: "userId", KeyType: "HASH" },
      { AttributeName: "friendId", KeyType: "RANGE" },
    ],
    AttributeDefinitions: [
      { AttributeName: "userId", AttributeType: "S" },
      { AttributeName: "friendId", AttributeType: "S" },
    ],
    ProvisionedThroughput: { ReadCapacityUnits: 5, WriteCapacityUnits: 5 },
  },
  {
    TableName: "vorp-transfers",
    KeySchema: [{ AttributeName: "transferId", KeyType: "HASH" }],
    AttributeDefinitions: [
      { AttributeName: "transferId", AttributeType: "S" },
      { AttributeName: "senderId", AttributeType: "S" },
    ],
    GlobalSecondaryIndexes: [
      {
        IndexName: "senderId-index",
        KeySchema: [{ AttributeName: "senderId", KeyType: "HASH" }],
        Projection: { ProjectionType: "ALL" },
        ProvisionedThroughput: { ReadCapacityUnits: 5, WriteCapacityUnits: 5 },
      },
    ],
    ProvisionedThroughput: { ReadCapacityUnits: 5, WriteCapacityUnits: 5 },
  },
  {
    TableName: "vorp-drops",
    KeySchema: [{ AttributeName: "code", KeyType: "HASH" }],
    AttributeDefinitions: [
      { AttributeName: "code", AttributeType: "S" },
    ],
    ProvisionedThroughput: { ReadCapacityUnits: 5, WriteCapacityUnits: 5 },
  },
  {
    TableName: "vorp-groups",
    KeySchema: [
      { AttributeName: "groupId", KeyType: "HASH" },
    ],
    AttributeDefinitions: [
      { AttributeName: "groupId", AttributeType: "S" },
      { AttributeName: "ownerId", AttributeType: "S" },
    ],
    GlobalSecondaryIndexes: [
      {
        IndexName: "ownerId-index",
        KeySchema: [{ AttributeName: "ownerId", KeyType: "HASH" }],
        Projection: { ProjectionType: "ALL" },
        ProvisionedThroughput: { ReadCapacityUnits: 5, WriteCapacityUnits: 5 },
      },
    ],
    ProvisionedThroughput: { ReadCapacityUnits: 5, WriteCapacityUnits: 5 },
  },
  {
    TableName: "vorp-group-members",
    KeySchema: [
      { AttributeName: "groupId", KeyType: "HASH" },
      { AttributeName: "userId", KeyType: "RANGE" },
    ],
    AttributeDefinitions: [
      { AttributeName: "groupId", AttributeType: "S" },
      { AttributeName: "userId", AttributeType: "S" },
    ],
    GlobalSecondaryIndexes: [
      {
        IndexName: "userId-index",
        KeySchema: [{ AttributeName: "userId", KeyType: "HASH" }],
        Projection: { ProjectionType: "ALL" },
        ProvisionedThroughput: { ReadCapacityUnits: 5, WriteCapacityUnits: 5 },
      },
    ],
    ProvisionedThroughput: { ReadCapacityUnits: 5, WriteCapacityUnits: 5 },
  },
  {
    TableName: "vorp-upload-links",
    KeySchema: [
      { AttributeName: "linkId", KeyType: "HASH" },
    ],
    AttributeDefinitions: [
      { AttributeName: "linkId", AttributeType: "S" },
      { AttributeName: "ownerId", AttributeType: "S" },
      { AttributeName: "slug", AttributeType: "S" },
    ],
    GlobalSecondaryIndexes: [
      {
        IndexName: "ownerId-index",
        KeySchema: [{ AttributeName: "ownerId", KeyType: "HASH" }],
        Projection: { ProjectionType: "ALL" },
        ProvisionedThroughput: { ReadCapacityUnits: 5, WriteCapacityUnits: 5 },
      },
      {
        IndexName: "slug-index",
        KeySchema: [{ AttributeName: "slug", KeyType: "HASH" }],
        Projection: { ProjectionType: "ALL" },
        ProvisionedThroughput: { ReadCapacityUnits: 5, WriteCapacityUnits: 5 },
      },
    ],
    ProvisionedThroughput: { ReadCapacityUnits: 5, WriteCapacityUnits: 5 },
  },
  {
    TableName: "vorp-upload-link-members",
    KeySchema: [
      { AttributeName: "linkId", KeyType: "HASH" },
      { AttributeName: "userId", KeyType: "RANGE" },
    ],
    AttributeDefinitions: [
      { AttributeName: "linkId", AttributeType: "S" },
      { AttributeName: "userId", AttributeType: "S" },
    ],
    ProvisionedThroughput: { ReadCapacityUnits: 5, WriteCapacityUnits: 5 },
  },
  {
    TableName: "vorp-upload-link-files",
    KeySchema: [
      { AttributeName: "linkId", KeyType: "HASH" },
      { AttributeName: "fileId", KeyType: "RANGE" },
    ],
    AttributeDefinitions: [
      { AttributeName: "linkId", AttributeType: "S" },
      { AttributeName: "fileId", AttributeType: "S" },
    ],
    ProvisionedThroughput: { ReadCapacityUnits: 5, WriteCapacityUnits: 5 },
  },
  {
    TableName: "vorp-share-links",
    KeySchema: [{ AttributeName: "code", KeyType: "HASH" }],
    AttributeDefinitions: [
      { AttributeName: "code", AttributeType: "S" },
      { AttributeName: "userId", AttributeType: "S" },
    ],
    GlobalSecondaryIndexes: [
      {
        IndexName: "userId-index",
        KeySchema: [{ AttributeName: "userId", KeyType: "HASH" }],
        Projection: { ProjectionType: "ALL" },
        ProvisionedThroughput: { ReadCapacityUnits: 5, WriteCapacityUnits: 5 },
      },
    ],
    ProvisionedThroughput: { ReadCapacityUnits: 5, WriteCapacityUnits: 5 },
  },
  {
    TableName: "vorp-waitlist",
    KeySchema: [{ AttributeName: "id", KeyType: "HASH" }],
    AttributeDefinitions: [
      { AttributeName: "id", AttributeType: "S" },
      { AttributeName: "email", AttributeType: "S" },
    ],
    GlobalSecondaryIndexes: [
      {
        IndexName: "email-index",
        KeySchema: [{ AttributeName: "email", KeyType: "HASH" }],
        Projection: { ProjectionType: "ALL" },
        ProvisionedThroughput: { ReadCapacityUnits: 5, WriteCapacityUnits: 5 },
      },
    ],
    ProvisionedThroughput: { ReadCapacityUnits: 5, WriteCapacityUnits: 5 },
  },
];

async function main() {
  for (const table of tables) {
    try {
      await client.send(new CreateTableCommand(table));
      console.log(`Created table: ${table.TableName}`);
    } catch (err: any) {
      if (err.name === "ResourceInUseException") {
        console.log(`Table already exists: ${table.TableName}`);
      } else {
        console.error(`Failed to create ${table.TableName}:`, err);
      }
    }
  }
}

main();
