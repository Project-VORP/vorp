/**
 * The one set of limits everyone gets. VORP is free, there are no plans.
 *
 * Direct P2P transfer is unlimited. The caps below only apply to the parts
 * that cost us cloud storage: the offline relay (S3), cloud storage, and the
 * AI's copies of workspace files.
 */

const MB = 1024 * 1024;
const GB = 1024 * MB;

/** Per-file cap for an offline-relay (S3) send. P2P direct is unlimited. */
export const RELAY_MAX_BYTES = 2 * GB;

/** Label for the relay cap in error messages. */
export const RELAY_LIMIT_LABEL = "2 GB";

/** Total cloud storage per person. Also the monthly metered-send cap and
 *  what the account UI shows as "x / y used". */
export const STORAGE_LIMIT_BYTES = 2 * GB;

/** Days a stored file is kept before it expires (DynamoDB TTL). */
export const STORAGE_RETENTION_DAYS = 30;

/**
 * Bytes of AI copies (text and images in S3, see workspaces.ts) each person
 * may keep across all their workspaces. Over this, a file is still added to
 * the workspace, the AI just can't read it.
 */
export const AI_STORAGE_BYTES = 200 * MB;
