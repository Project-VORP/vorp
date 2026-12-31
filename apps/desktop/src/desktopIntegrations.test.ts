import assert from "node:assert/strict";
import { test } from "node:test";
import { receiveQueuedFile, seedStartup, transferSleepInhibition, unpackReceivedFolder, type QueueReceiveState } from "./desktopIntegrations.ts";

test("only successful, supported startup registration is recorded", async () => {
  const data = new Map([["vorp_startup_seeded", "1"]]);
  const storage = {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => data.set(key, value),
    removeItem: (key: string) => data.delete(key),
  };
  const unexpected = async () => assert.fail("startup registration should be skipped");
  await seedStartup(false, storage, unexpected);
  assert.equal(data.get("vorp_startup_seeded_v2"), undefined);
  await assert.rejects(seedStartup(true, storage, async () => { throw Error("registry write failed"); }));
  assert.equal(data.get("vorp_startup_seeded_v2"), undefined);
  assert.equal(data.get("vorp_startup_seeded"), "1");
  let registrations = 0;
  await seedStartup(true, storage, async () => { registrations++; });
  await seedStartup(true, storage, unexpected);
  assert.equal(registrations, 1);
  assert.equal(data.get("vorp_startup_seeded_v2"), "1");
  assert.equal(data.get("vorp_startup_seeded"), undefined);
});

test("overlapping transfers hold one assertion until the final release", async () => {
  const transitions: boolean[] = [];
  let finishAcquire!: () => void;
  const acquired = new Promise<void>((resolve) => { finishAcquire = resolve; });
  const hold = transferSleepInhibition(true, async (on) => {
    transitions.push(on);
    if (on) await acquired;
  });
  void hold(true);
  void hold(true);
  void hold(false);
  await Promise.resolve();
  assert.deepEqual(transitions, [true]);
  const released = hold(false);
  assert.deepEqual(transitions, [true]);
  finishAcquire();
  await released;
  await hold(false);
  assert.deepEqual(transitions, [true, false]);
});

test("a failed acquire does not suppress the final release", async (t) => {
  const warn = t.mock.method(console, "warn", () => {});
  const transitions: boolean[] = [];
  const hold = transferSleepInhibition(true, async (on) => {
    transitions.push(on);
    if (on) throw Error("native sleep request failed");
  });
  await hold(true);
  await hold(false);
  assert.deepEqual(transitions, [true, false]);
  assert.equal(warn.mock.callCount(), 1);
});

test("an unsupported platform never asks the OS to inhibit sleep", async () => {
  const transitions: boolean[] = [];
  const hold = transferSleepInhibition(false, async (on) => { transitions.push(on); });
  await hold(true);
  await hold(false);
  assert.deepEqual(transitions, []);
});

test("a rejected folder extraction rejects the receive and keeps the archive", async () => {
  const failure = "unsafe archive entry";
  const commands: string[] = [];
  const invoke = async (command: string): Promise<never> => {
    commands.push(command);
    throw failure;
  };
  await assert.rejects(
    unpackReceivedFolder("/receive/corrupt.vorpfolder", "corrupt.vorpfolder", invoke),
    (error: unknown) => error === failure,
  );
  assert.deepEqual(commands, ["unpack_folder"]);
});

for (const fileName of ["notes.txt", "photos.vorpfolder"]) {
  test(`a failed queue acknowledgment retries without saving ${fileName} again`, async () => {
    const pending = new Map<string, QueueReceiveState>();
    const calls: string[] = [];
    let rejectAck = true;
    const folder = fileName === "photos.vorpfolder" ? { folderName: "photos", fileCount: 2 } : null;
    const receive = () => receiveQueuedFile(pending, "item", async () => {
      calls.push("download");
      return { path: `/receive/${fileName}`, fileName, encrypted: true };
    }, async () => {
      calls.push("finish receive");
      return folder;
    }, async () => {
      calls.push("acknowledge");
      if (rejectAck) throw new Error("server unavailable");
    });

    await assert.rejects(receive(), /server unavailable/);
    assert.equal(pending.get("item")?.status, "ready");
    rejectAck = false;
    assert.deepEqual(await receive(), {
      path: `/receive/${fileName}`, fileName, encrypted: true, status: "ready", folder,
    });
    assert.deepEqual(calls, ["download", "finish receive", "acknowledge", "acknowledge"]);
    assert.equal(pending.size, 0);
  });
}

test("a folder extraction retry uses the saved archive and only then acknowledges", async () => {
  const pending = new Map<string, QueueReceiveState>();
  const path = "/receive/photos.vorpfolder";
  const fileName = "photos.vorpfolder";
  const receive = async (unpack: typeof unpackReceivedFolder, acknowledge: () => Promise<void>) =>
    receiveQueuedFile(pending, "item", async () => ({ path, fileName, encrypted: false }), unpack, acknowledge);
  await assert.rejects(receive(async () => {
    throw new Error("couldn't extract");
  }, async () => assert.fail("must not acknowledge an incomplete folder")), /couldn't extract/);
  assert.equal(pending.get("item")?.status, "saved");

  let acknowledged = false;
  await receiveQueuedFile(pending, "item", async () => assert.fail("must reuse the archive"), async (savedPath, name) => {
    assert.equal(savedPath, path);
    assert.equal(name, fileName);
    return { folderName: "photos", fileCount: 2 };
  }, async () => {
    acknowledged = true;
  });
  assert.equal(acknowledged, true);
  assert.equal(pending.size, 0);
});
