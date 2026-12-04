/**
 * File-name check for anything that goes into the queue or the VORP folder.
 *
 * The name ends up in an S3 key, in Content-Disposition, and — on the
 * recipient — as a file name inside ~/VORP. So it must be a single plain
 * name: no path separators (no "../" escapes on the receiving machine), no
 * control characters (header injection / invisible names), not "." or
 * "..", and at most 255 characters (the Windows/NTFS per-name limit; S3 keys
 * cap at 1024 bytes and the key also carries a prefix + uuid).
 *
 * Returns the name trimmed of surrounding whitespace, or null if it's not
 * acceptable.
 */
export const MAX_FILE_NAME_LENGTH = 255;

export function cleanFileName(name: unknown): string | null {
  if (typeof name !== "string") return null;
  const n = name.trim();
  if (n.length === 0 || n.length > MAX_FILE_NAME_LENGTH) return null;
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f/\\]/.test(n)) return null;
  if (n === "." || n === "..") return null;
  // UTF-8 byte length guard for the S3 key (4 bytes/char worst case).
  if (new TextEncoder().encode(n).length > 900) return null;
  return n;
}

export const BAD_FILE_NAME_ERROR =
  "That file name can't be used. Names must be 1–255 characters with no slashes or control characters.";
