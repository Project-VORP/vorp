// Regression test for P2P-direct prestage signaling field pass-through and validation.
// Run: pnpm exec tsx apps/signaling/test/prestage-relay.test.mjs

import assert from "node:assert/strict";
import { SignalingServer } from "../src/index.ts";

function makeWs() {
  const sent = [];
  let att = null;
  return {
    readyState: 1,
    sent,
    send(s) { sent.push(JSON.parse(s)); },
    close() {},
    serializeAttachment(a) { att = a; },
    deserializeAttachment() { return att; },
  };
}

const store = new Map();
const ctx = {
  getWebSockets() { return []; },
  blockConcurrencyWhile(fn) { return fn(); },
  storage: {
    get: async (k) => (Array.isArray(k) ? new Map() : store.get(k)),
    put: async (k, v) => { store.set(k, v); },
    delete: async (k) => { store.delete(k); },
    list: async () => new Map(),
    getAlarm: async () => null,
    setAlarm: async () => {},
    deleteAlarm: async () => {},
  },
};

const srv = new SignalingServer(ctx, { SIGNAL_REQUIRE_AUTH: "0" });
const alice = makeWs();
const bob = makeWs();
for (const ws of [alice, bob]) {
  srv.state.set(ws, {
    userId: null, username: "", verified: false, token: null,
    discovery: "everyone", lat: null, lng: null,
    currentRoom: null, roomRole: null, roomInvitee: null,
    roomHost: null, roomPeer: null, ip: "127.0.0.1",
  });
}

await srv.handleRegister(alice, { type: "register", userId: "alice", username: "Alice", friendIds: ["bob"] });
await srv.handleRegister(bob, { type: "register", userId: "bob", username: "Bob", friendIds: ["alice"] });
alice.sent.length = 0;
bob.sent.length = 0;

// 1. prestage-chunk-query forwards releaseHash
await srv.handleMessage(alice, JSON.stringify({
  type: "prestage-chunk-query", toUserId: "bob", queryId: "q1",
  fileName: "a.bin", fileSize: 10, chunkHashes: ["aa"], releaseHash: "deadbeef",
}), 100);
assert.equal(bob.sent.at(-1)?.type, "prestage-chunk-query");
assert.equal(bob.sent.at(-1)?.releaseHash, "deadbeef");

// 2. prestage-chunks-needed forwards assembled boolean
await srv.handleMessage(bob, JSON.stringify({
  type: "prestage-chunks-needed", toUserId: "alice", queryId: "q1",
  missing: [], assembled: true,
}), 100);
assert.equal(alice.sent.at(-1)?.type, "prestage-chunks-needed");
assert.equal(alice.sent.at(-1)?.assembled, true);

// 3. prestage-p2p-release forwards hash and valid enc envelope
const enc = {
  key: "A".repeat(44),
  noncePrefix: "BBBB==",
  sealedManifest: {
    fileName: "a.bin",
    fileSize: 10,
    chunkerVersion: 1,
    chunks: [{ ctHash: "c".repeat(64), ptHash: "p".repeat(64), offset: 0, ptLen: 10, index: 0 }],
  },
};
await srv.handleMessage(alice, JSON.stringify({
  type: "prestage-p2p-release", toUserId: "bob", releaseId: "r1",
  hash: "deadbeef", manifest: { fileName: "a.bin", fileSize: 10, chunkerVersion: 1, chunks: [] },
  fileName: "a.bin", fileSize: 10, mimeType: "application/octet-stream", enc,
}), 200);
assert.equal(bob.sent.at(-1)?.type, "prestage-p2p-release");
assert.equal(bob.sent.at(-1)?.hash, "deadbeef");
assert.deepEqual(bob.sent.at(-1)?.enc, enc);
assert.equal(alice.sent.at(-1)?.type, "prestage-p2p-release-delivered");

// 4. malformed enc envelope is rejected
await srv.handleMessage(alice, JSON.stringify({
  type: "prestage-p2p-release", toUserId: "bob", releaseId: "r2",
  hash: "deadbeef", manifest: { fileName: "a.bin", fileSize: 10, chunkerVersion: 1, chunks: [] },
  fileName: "a.bin", fileSize: 10, enc: { key: "only-key" },
}), 200);
assert.equal(alice.sent.at(-1)?.type, "prestage-p2p-release-failed");
assert.equal(alice.sent.at(-1)?.reason, "invalid");

console.log("ALL SIGNALING PRESTAGE RELAY TESTS PASSED");
