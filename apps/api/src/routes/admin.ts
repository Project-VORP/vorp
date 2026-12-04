import { Router } from "express";
import { ScanCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { db, USERS_TABLE, getUserByEmail, getUserByUsername, updateUsernameAdmin } from "../db.js";
import { reserveUsername, releaseUsername } from "../util/usernames.js";
import { backfillUsernamePrefixes } from "../util/usernamePrefix.js";

// Hidden owner console. Reached at projectvorp.com/admin/<ADMIN_SECRET> where
// ADMIN_SECRET is a long random string stored ONLY as a Worker secret (never
// in the repo). Every route requires the secret in the path, so a leaked URL
// is the only attack surface and it's an unguessable token over HTTPS. Use it
// to review developer-access requests and grant developer mode in one click.
const router: ReturnType<typeof Router> = Router();

const FEEDBACK_TABLE = process.env.FEEDBACK_TABLE || "vorp-feedback";

function secretOk(secret: string): boolean {
  const expected = process.env.ADMIN_SECRET || "";
  if (expected.length < 16 || typeof secret !== "string") return false;
  // Real constant-time compare: `===` bails at the first differing char,
  // which leaks how much of a guessed prefix is right.
  let diff = secret.length ^ expected.length;
  for (let i = 0; i < expected.length; i++) {
    diff |= expected.charCodeAt(i) ^ (secret.charCodeAt(i) || 0);
  }
  return diff === 0;
}

// Console page.
router.get("/:secret", async (req, res) => {
  if (!secretOk(req.params.secret)) { res.status(404).send("Not found"); return; }
  res.setHeader("content-type", "text/html; charset=utf-8");
  res.send(`<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8"/><meta name="viewport" content="width=device-width,initial-scale=1"/>
<title>VORP Admin</title>
<style>
  *{box-sizing:border-box} body{margin:0;background:#161618;color:#fff;font-family:'Segoe UI',system-ui,sans-serif;padding:28px}
  h1{font-size:20px;margin:0 0 4px} .sub{font-size:12px;color:rgba(255,255,255,.45);margin:0 0 22px}
  .req{background:#1c1c20;border:1px solid rgba(255,255,255,.08);border-radius:12px;padding:16px 18px;margin-bottom:12px;max-width:640px}
  .em{font-size:14px;font-weight:600} .meta{font-size:12px;color:rgba(255,255,255,.55);margin-top:4px;white-space:pre-wrap;word-break:break-word}
  .row{display:flex;align-items:center;justify-content:space-between;gap:12px;margin-top:12px}
  .when{font-size:11px;color:rgba(255,255,255,.35)}
  button{background:#3b82f6;color:#fff;border:none;border-radius:8px;padding:8px 16px;font-size:13px;font-weight:600;cursor:pointer}
  button:disabled{opacity:.5;cursor:default}
  .granted{color:#34d399;font-size:13px;font-weight:600}
  .empty{color:rgba(255,255,255,.4);font-size:13px;max-width:640px}
</style></head>
<body>
  <h1>Username search index</h1>
  <div class="sub">One-off: fills the prefix table so typing the first few letters of a username finds people. Safe to click again.</div>
  <div class="req"><div class="em" id="bf">Not run yet on this page.</div>
    <div class="row"><span class="when">Reads up to 300 accounts per click.</span><button id="bfbtn" onclick="backfill()">Fill next batch</button></div></div>
  <h1 style="margin-top:28px">Developer access requests</h1>
  <div class="sub">Grant developer mode (transfer logs + advanced tools) to approved accounts.</div>
  <div id="list" class="empty">Loading…</div>
<script>
  var S=${JSON.stringify(req.params.secret)};
  function esc(s){return String(s||'').replace(/[&<>]/g,function(c){return{'&':'&amp;','<':'&lt;','>':'&gt;'}[c];});}
  async function load(){
    var r=await fetch('/admin/'+S+'/requests'); var d=await r.json();
    var el=document.getElementById('list');
    if(!d.requests||!d.requests.length){el.className='empty';el.textContent='No requests yet.';return;}
    el.className='';el.innerHTML=d.requests.map(function(q){
      return '<div class="req"><div class="em">'+esc(q.email)+'</div><div class="meta">'+esc(q.message)+'</div>'+
        '<div class="row"><span class="when">'+new Date(q.createdAt).toLocaleString()+'</span>'+
        (q.developer?'<span class="granted">Granted ✓</span>':'<button onclick="grant(this,\\''+encodeURIComponent(q.email).replace(/'/g,'%27')+'\\')">Grant developer</button>')+
        '</div></div>';
    }).join('');
  }
  async function grant(btn,email){btn.disabled=true;btn.textContent='Granting…';
    var r=await fetch('/admin/'+S+'/grant',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({email:decodeURIComponent(email)})});
    if(r.ok){var p=btn.parentNode;p.removeChild(btn);var s=document.createElement('span');s.className='granted';s.textContent='Granted ✓';p.appendChild(s);}
    else{var j=await r.json().catch(function(){return{};});btn.disabled=false;btn.textContent='Grant developer';alert(j.error||'Failed');}
  }
  var bfKey=null,bfTotal=0;
  async function backfill(){var b=document.getElementById('bfbtn');b.disabled=true;b.textContent='Working…';
    var r=await fetch('/admin/'+S+'/username-prefix/backfill',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({startKey:bfKey})});var d=await r.json().catch(function(){return{};});
    b.disabled=false;b.textContent='Fill next batch';
    if(d.error){document.getElementById('bf').textContent=d.error;return;}
    bfTotal+=d.written||0;bfKey=d.nextKey||null;
    document.getElementById('bf').textContent=bfTotal+' usernames indexed so far'+(bfKey?' · more to go':' · done (whole table read)');
    if(!bfKey){b.textContent='Start over';}}
  load();
</script>
</body></html>`);
});

// List dev-access requests (from the feedback table) + whether already granted.
router.get("/:secret/requests", async (req, res) => {
  if (!secretOk(req.params.secret)) { res.status(404).json({ error: "Not found" }); return; }
  try {
    // Page through the whole table: one Scan call reads only the first 1 MB,
    // so once feedback piled up, newer requests silently went missing.
    const result: { Items: any[] } = { Items: [] };
    try {
      let start: Record<string, any> | undefined;
      do {
        const page = await db.send(new ScanCommand({
          TableName: FEEDBACK_TABLE,
          FilterExpression: "#subject = :s",
          ExpressionAttributeNames: { "#subject": "subject" },
          ExpressionAttributeValues: { ":s": "Developer access request" },
          ExclusiveStartKey: start,
        }));
        result.Items.push(...(page.Items || []));
        start = page.LastEvaluatedKey;
      } while (start);
    } catch (e: any) {
      // Table doesn't exist yet (no feedback/requests submitted) — that's
      // simply "no requests", not an error.
      if (e?.name === "ResourceNotFoundException") { res.json({ requests: [] }); return; }
      throw e;
    }
    const items = ((result.Items || []) as any[])
      .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
      .slice(0, 100);
    // Mark which requesters are already developers.
    const requests = await Promise.all(items.map(async (it) => {
      let developer = false;
      if (it.email) { const u = await getUserByEmail(it.email).catch(() => null); developer = u?.developer === true; }
      return { email: it.email, message: it.message, createdAt: it.createdAt, developer };
    }));
    res.json({ requests });
  } catch (err) {
    console.error("[admin] requests error:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

// Grant developer mode to the user with the given email.
router.post("/:secret/grant", async (req, res) => {
  if (!secretOk(req.params.secret)) { res.status(404).json({ error: "Not found" }); return; }
  try {
    const { email } = req.body || {};
    if (!email) { res.status(400).json({ error: "email required" }); return; }
    const user = await getUserByEmail(String(email).trim());
    if (!user) { res.status(404).json({ error: "No VORP account with that email" }); return; }
    await db.send(new UpdateCommand({
      TableName: USERS_TABLE,
      Key: { userId: user.userId },
      UpdateExpression: "SET developer = :t",
      ExpressionAttributeValues: { ":t": true },
    }));
    res.json({ ok: true, userId: user.userId });
  } catch (err) {
    console.error("[admin] grant error:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

// One-off, idempotent backfill of vorp-username-prefix from vorp-users.
// Bounded per click (3 pages x 100 users); the page passes back nextKey to
// continue. Puts overwrite with identical values, so re-running is harmless.
router.post("/:secret/username-prefix/backfill", async (req, res) => {
  if (!secretOk(req.params.secret)) { res.status(404).json({ error: "Not found" }); return; }
  try {
    const sk = req.body?.startKey;
    // Only a vorp-users key ({ userId }) is accepted as the cursor.
    const startKey = sk && typeof sk === "object" && typeof sk.userId === "string" && Object.keys(sk).length === 1
      ? { userId: sk.userId } : undefined;
    const out = await backfillUsernamePrefixes({ startKey, maxPages: 3, pageSize: 100 });
    res.json(out);
  } catch (err) {
    console.error("[admin] username-prefix backfill error:", err);
    res.status(500).json({ error: "Backfill failed" });
  }
});

// Rename a user. Uniqueness checked against the username-index GSI. Same
// validation rules as the user-self /set-username route, so an admin
// rename can't land a user in a state they couldn't reach themselves.
router.post("/:secret/rename-user", async (req, res) => {
  if (!secretOk(req.params.secret)) { res.status(404).json({ error: "Not found" }); return; }
  try {
    const { currentUsername, newUsername } = req.body || {};
    if (!currentUsername || !newUsername) {
      res.status(400).json({ error: "currentUsername and newUsername required" });
      return;
    }
    const cu = String(currentUsername).trim();
    const nu = String(newUsername).trim();
    if (cu === nu) { res.status(400).json({ error: "current and new usernames are the same" }); return; }
    if (!/^[a-z0-9_]{2,32}$/.test(nu)) {
      res.status(400).json({ error: "newUsername must be 2-32 chars, lowercase a-z 0-9 _" });
      return;
    }
    const user = await getUserByUsername(cu);
    if (!user) { res.status(404).json({ error: `No user with username '${cu}'` }); return; }
    // Atomic claim (conditional write in the reservations table) instead of
    // check-then-write, which raced with a user signing up / renaming.
    if (!(await reserveUsername(nu, user.userId))) {
      res.status(409).json({ error: `Username '${nu}' is already taken` });
      return;
    }
    // Admin path doesn't bump lastUsernameChangeAt — the user's own
    // 14-day cooldown clock keeps running from their last self-rename.
    await updateUsernameAdmin(user.userId, nu);
    // Same reservation/prefix row when only the case changed; keep it.
    if (cu.toLowerCase() !== nu) await releaseUsername(cu, user.userId);
    res.json({ ok: true, userId: user.userId, oldUsername: cu, newUsername: nu });
  } catch (err) {
    console.error("[admin] rename-user error:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

export default router;
