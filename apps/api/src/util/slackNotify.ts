/**
 * Post a message to a Slack incoming webhook. Errors are swallowed
 * intentionally — a Slack outage shouldn't fail the user-facing
 * action that triggered the notification. We just log and move on.
 */
export async function notifySlack(webhookUrl: string, text: string, blocks?: unknown[]): Promise<void> {
  if (!webhookUrl) return;
  try {
    const body: Record<string, unknown> = { text };
    if (blocks) body.blocks = blocks;
    const r = await fetch(webhookUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!r.ok) console.warn("[slack] webhook returned", r.status);
  } catch (e) {
    console.warn("[slack] webhook failed (non-fatal):", e);
  }
}
