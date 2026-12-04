/**
 * S3 header helpers.
 *
 * Content-Disposition: putting a raw file name in `filename="..."` breaks
 * on anything outside printable ASCII (S3 rejects the signed
 * response-content-disposition, so "résumé.pdf" or "文件.pdf" can't be
 * downloaded) and a `"` in the name ends the value early. Use an ASCII
 * fallback plus the RFC 5987 `filename*` form, same as storage/share.
 */
export function attachmentDisposition(name: unknown): string {
  const raw = String(name ?? "download");
  const asciiFallback = raw.replace(/[^\x20-\x7E]/g, "_").replace(/["\\]/g, "_");
  return `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encodeURIComponent(raw)}`;
}

/**
 * x-amz-copy-source must be URL-encoded, and the SDK sends it verbatim.
 * Keys built from user file names can contain spaces, '#', '?', '+', '%'
 * or non-ASCII, which made CopyObject fail (or copy the wrong key) for
 * those files. Encode each path segment, keep the slashes.
 */
export function copySource(bucket: string, key: string): string {
  return `${bucket}/${String(key).split("/").map(encodeURIComponent).join("/")}`;
}
