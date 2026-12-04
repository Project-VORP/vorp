// Verify a Tauri updater signature against an installer, using the pubkey
// embedded in tauri.conf.json. Tauri signs the BLAKE2b-512 hash of the file
// with Ed25519 (minisign "ED" prehashed mode).
//
// Usage: node verify-sig.mjs <path-to.exe> <path-to.exe.sig>
//
// Exits 0 if the signature matches the file, 1 otherwise. This is the guard
// that would have caught the v0.6.47 incident, where the hosted .exe came
// from a different build than the .sig (NSIS embeds timestamps, so any rebuild
// between sign and upload silently breaks the signature).
import crypto from "crypto";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const [, , exePath, sigPath] = process.argv;
if (!exePath || !sigPath) {
  console.error("usage: node verify-sig.mjs <exe> <sig>");
  process.exit(2);
}

// Check against the pubkey of the key that signs (.tauri-signing-key.pub):
// that's what the installed apps trust. It only differs from tauri.conf.json
// during a key rotation, where this release ships the NEXT pubkey but must
// still be signed with the current one.
const signerPubPath = path.join(__dirname, ".tauri-signing-key.pub");
const conf = JSON.parse(fs.readFileSync(path.join(__dirname, "src-tauri", "tauri.conf.json"), "utf8"));
const pubB64 = fs.existsSync(signerPubPath)
  ? fs.readFileSync(signerPubPath, "utf8").trim()
  : conf?.plugins?.updater?.pubkey;
if (!pubB64) { console.error("no updater pubkey in .tauri-signing-key.pub or tauri.conf.json"); process.exit(2); }

// Both the tauri.conf.json pubkey and the .sig file are the *whole* minisign
// file, base64-encoded into a single line. Decode that outer layer first to
// get the minisign text, then take line 2 (the actual key/signature blob).
const pubFile = Buffer.from(pubB64, "base64").toString("utf8");
const pubLine = pubFile.split("\n")[1].trim();
const sigRaw = fs.readFileSync(sigPath, "utf8").trim();
const sigFile = Buffer.from(sigRaw, "base64").toString("utf8");
const sigLine = sigFile.split("\n")[1].trim();

const pubBin = Buffer.from(pubLine, "base64"); // [2 alg][8 keyid][32 key]
const sigBin = Buffer.from(sigLine, "base64"); // [2 alg][8 keyid][64 sig]
const sigAlg = sigBin.slice(0, 2).toString();
const pubKeyId = pubBin.slice(2, 10).toString("hex");
const sigKeyId = sigBin.slice(2, 10).toString("hex");
const rawPub = pubBin.slice(10, 42);
const rawSig = sigBin.slice(10, 74);

if (pubKeyId !== sigKeyId) {
  console.error(`KEY MISMATCH: pub keyid ${pubKeyId} != sig keyid ${sigKeyId}`);
  process.exit(1);
}

const fileBytes = fs.readFileSync(exePath);
const msg = sigAlg === "ED" ? crypto.createHash("blake2b512").update(fileBytes).digest() : fileBytes;
const der = Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), rawPub]);
const keyObj = crypto.createPublicKey({ key: der, format: "der", type: "spki" });
const ok = crypto.verify(null, msg, keyObj, rawSig);

if (ok) {
  console.log(`Signature OK: ${path.basename(exePath)} verifies against embedded key ${pubKeyId}`);
  process.exit(0);
} else {
  console.error(`SIGNATURE MISMATCH: ${path.basename(exePath)} does NOT match ${path.basename(sigPath)} (key ${pubKeyId})`);
  console.error("The .exe and .sig are from different builds. Do NOT release — rebuild cleanly.");
  process.exit(1);
}
