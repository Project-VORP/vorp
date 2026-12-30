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
