/**
 * Plain, safe text for 500 responses. Callers console.error the full error
 * for the Cloudflare logs; raw AWS messages can carry the account id, IAM
 * user ARN, table and bucket names, so clients only get the error's short
 * name (enough for a transfer log to tell "AccessDenied" from
 * "NoSuchUpload"). Never put `err.message` in a response.
 */
export function errorMessage(err: unknown): string {
  const e = err as any;
  const raw = e?.name || e?.Code;
  const name = typeof raw === "string" && /^[A-Za-z][A-Za-z0-9_.-]{0,59}$/.test(raw) ? raw : "";
  return name && name !== "Error"
    ? `Something went wrong on our side (${name}). Please try again.`
    : "Something went wrong on our side. Please try again.";
}
