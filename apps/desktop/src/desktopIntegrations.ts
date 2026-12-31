export async function seedStartup(
  supported: boolean,
  storage: Pick<Storage, "getItem" | "setItem" | "removeItem">,
  register: () => Promise<unknown>,
): Promise<void> {
  if (!supported || storage.getItem("vorp_startup_seeded_v2") === "1") return;
  await register();
  storage.setItem("vorp_startup_seeded_v2", "1");
  storage.removeItem("vorp_startup_seeded");
}

export function transferSleepInhibition(supported: boolean, setAwake: (on: boolean) => Promise<unknown>) {
  let active = 0;
  let pending = Promise.resolve();
  return (on: boolean): Promise<void> => {
    if (!supported || (!on && active === 0)) return pending;
    active += on ? 1 : -1;
    if (on ? active !== 1 : active !== 0) return pending;
    pending = pending.then(() => setAwake(on)).then(() => {}, (error: unknown) => {
      console.warn("[power] could not change transfer sleep inhibition:", error);
    });
    return pending;
  };
}

const FOLDER_ARCHIVE_EXT = ".vorpfolder";

export function isFolderArchive(name: string): boolean {
  return name.toLowerCase().endsWith(FOLDER_ARCHIVE_EXT);
}

export async function unpackReceivedFolder(
  archivePath: string,
  receivedName: string,
  invokeNative?: typeof import("@tauri-apps/api/core").invoke,
): Promise<{ folderName: string; fileCount: number } | null> {
  if (!isFolderArchive(receivedName)) return null;
  if (!archivePath) throw new Error("Folder archive was not saved to disk");
  const folderName = receivedName.slice(0, -FOLDER_ARCHIVE_EXT.length) || "folder";
  const invoke = invokeNative ?? (await import("@tauri-apps/api/core")).invoke;
  const { fileCount } = await invoke<{ fileCount: number }>("unpack_folder", { archivePath, folderName });
  // Keep the transport archive until the extracted folder is complete.
  try { await invoke("remove_temp_archive", { path: archivePath }); } catch {}
  return { folderName, fileCount };
}

type SavedQueueFile = { path: string; fileName: string; encrypted: boolean };
export type QueueReceiveState = SavedQueueFile & (
  | { status: "saved" }
  | { status: "ready"; folder: Awaited<ReturnType<typeof unpackReceivedFolder>> }
);

export async function receiveQueuedFile(
  pending: Map<string, QueueReceiveState>,
  queueId: string,
  download: () => Promise<SavedQueueFile>,
  unpack: typeof unpackReceivedFolder,
  acknowledge: () => Promise<void>,
) {
  let saved = pending.get(queueId);
  if (!saved) {
    saved = { ...await download(), status: "saved" };
    pending.set(queueId, saved);
  }
  if (saved.status === "saved") {
    const folder = await unpack(saved.path, saved.fileName);
    saved = { ...saved, status: "ready", folder };
    pending.set(queueId, saved);
  }
  await acknowledge();
  pending.delete(queueId);
  return saved;
}
