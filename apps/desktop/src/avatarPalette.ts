// VORP avatar palette — cool tones tuned for the matte black surface.
// Used by boring-avatars to colour the marble blobs. Same input → same
// avatar (deterministic from the seed string).
// Shared between the desktop app (App.tsx) and the landing site
// (pages/AddFriend.tsx) so the avatar on an invite page is pixel-for-pixel
// the avatar the friend will see in the app.

// Curated bg/blob colour pairs. Each avatar deterministically picks
// one pair from the seed hash, so the wrapper blob and the disc
// behind it are always intentionally chosen to look good together —
// rather than two random hues from a flat palette colliding.
export const VORP_PAIRS: { bg: string; blob: string }[] = [
  { bg: "#E81E36", blob: "#FF9F1C" }, // crimson + orange
  { bg: "#C8E5D2", blob: "#88C2A6" }, // mint cream + sage
  { bg: "#1FE5FF", blob: "#6BE57F" }, // cyan + lime
  { bg: "#C3324F", blob: "#FCDFB1" }, // wine + cream
  { bg: "#FF6663", blob: "#D2FA70" }, // coral + lemon-lime
  { bg: "#0682AD", blob: "#06AFB5" }, // teal + cyan-teal
];

// Replicate boring-avatars' internal hashCode so we can predict which
// palette index it'll pick for the wrapper and pre-arrange the colours
// in the right order. Source: boring-avatars/src/lib/utils.js.
export function boringHashCode(name: string): number {
  let hash = 0;
  for (let i = 0; i < name.length; i++) {
    const c = name.charCodeAt(i);
    hash = (hash << 5) - hash + c;
    hash &= hash;
  }
  return Math.abs(hash);
}

// Build the 2-colour palette boring-avatars will hash against, ordered
// so the wrapper (blob) lands on `pair.blob` and the disc behind it
// (background) lands on `pair.bg`. The +13 offset that beam uses for
// the background means the two indices always differ in a 2-element
// palette — no matter which slot the wrapper picks, the bg picks the
// other.
// Per-user palette overrides. Slot in `[wrapper, bg]` and the seed
// will render with these exact two colours instead of the hashed pair.
// Resolution order: AVATAR_COLOR_OVERRIDES → SEED_SWAPS-derived palette
// → seed-derived palette.
export const AVATAR_COLOR_OVERRIDES: Record<string, [string, string]> = {
  // Aditya's avatar mimics calmhawk474's silhouette (via SEED_SWAPS)
  // but is rendered all-white per request — a "ghost" version of
  // calmhawk474. Both wrapper + bg are white so the whole face reads
  // as a single white blob, matching the matte-black UI's negative-space
  // aesthetic.
  aditya: ["#FFFFFF", "#FFFFFF"],
};

export function paletteForSeed(name: string): string[] {
  const n = (name || "").toLowerCase().trim();
  const override = AVATAR_COLOR_OVERRIDES[n];
  if (override) return [override[0], override[1]];
  const pair = VORP_PAIRS[boringHashCode(name) % VORP_PAIRS.length];
  const wrapperIdx = boringHashCode(name) % 2;
  return wrapperIdx === 0 ? [pair.blob, pair.bg] : [pair.bg, pair.blob];
}
