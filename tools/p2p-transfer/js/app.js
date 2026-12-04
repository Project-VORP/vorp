/**
 * app.js
 * Wires everything together. Handles UI and copy-paste signaling.
 *
 * Three modes selectable via radio buttons:
 *
 *   standard   — 1 connection, 4 channels (original)
 *   multipath  — 2 connections, 8 channels (WiFi + cellular simultaneously)
 *   swarm      — multi-source receive (multiple senders → one receiver)
 *
 * Multipath signaling requires exchanging 2 offer/answer pairs.
 * The offerBox holds a JSON object: { offer0, offer1 }.
 */

import { Connection }          from './connection.js';
import { MultipathConnection } from './multipath.js';
import { ChunkManager }        from './chunkManager.js';
import { Sender }              from './sender.js';
import { Receiver }            from './receiver.js';
import { SwarmSeeder, SwarmLeecher } from './swarm.js';
import { MSG }                 from './chunkManager.js';

// ── Globals ───────────────────────────────────────────────────────────────────

let conn    = null;
let cm      = null;
let sender  = null;
let recvr   = null;
let leecher = null;
let mode    = 'standard'; // 'standard' | 'multipath' | 'swarm'

// ── UI refs ───────────────────────────────────────────────────────────────────

const $ = id => document.getElementById(id);

const ui = {
  offerBox:   $('offerBox'),
  answerBox:  $('answerBox'),
  btnOffer:   $('btnOffer'),
  btnAnswer:  $('btnAnswer'),
  btnConnect: $('btnConnect'),
  fileInput:  $('fileInput'),
  btnSend:    $('btnSend'),
  sendBar:    $('sendBar'),
  sendPct:    $('sendPct'),
  sendSpeed:  $('sendSpeed'),
  sendInfo:   $('sendInfo'),
  recvBar:    $('recvBar'),
  recvPct:    $('recvPct'),
  recvSpeed:  $('recvSpeed'),
  recvInfo:   $('recvInfo'),
  log:        $('log'),
  status:     $('status'),
  modeStd:    $('modeStd'),
  modeMp:     $('modeMp'),
  modeSwarm:  $('modeSwarm'),
};

// ── Logging ───────────────────────────────────────────────────────────────────

function log(msg) {
  const line = document.createElement('div');
  line.textContent = `[${new Date().toLocaleTimeString()}] ${msg}`;
  ui.log.prepend(line);
  console.log(msg);
}

function setStatus(msg, color = '#aaa') {
  ui.status.textContent = msg;
  ui.status.style.color = color;
}

// ── Mode selection ────────────────────────────────────────────────────────────

if (ui.modeStd)   ui.modeStd.onchange   = () => { mode = 'standard';  log('Mode: Standard (4 channels)'); };
if (ui.modeMp)    ui.modeMp.onchange    = () => { mode = 'multipath'; log('Mode: Multipath (8 channels, WiFi+cellular)'); };
if (ui.modeSwarm) ui.modeSwarm.onchange = () => { mode = 'swarm';     log('Mode: Swarm (multi-source receive)'); };

// ── Connection factory ────────────────────────────────────────────────────────

function makeConn() {
  return mode === 'multipath' ? new MultipathConnection() : new Connection();
}

function wireConn(c) {
  c.onAllOpen = () => {
    const chCount = mode === 'multipath' ? 8 : 4;
    setStatus(`Connected — ${chCount} channels open`, '#4ade80');
    log(`${chCount} DataChannels open. Ready to send.`);
    ui.btnSend.disabled = false;
  };

  c.onClose = state => {
    setStatus(`Connection ${state}`, '#f87171');
    log(`Connection state: ${state}`);
  };

  c.onMessage = (buffer, chIdx) => {
    const msg = cm.parse(buffer);
    if (!msg) return;
    if (msg.type === MSG.ACK  && sender) { sender.onAck(msg.index);  return; }
    if (msg.type === MSG.NACK && sender) { sender.onNack(msg.index); return; }
    if (recvr) recvr.handle(buffer, chIdx);
  };
}

function initConn() {
  conn  = makeConn();
  cm    = new ChunkManager();

  wireConn(conn);

  recvr = new Receiver(
    conn, cm,
    stats => updateRecvUI(stats),
    (blob, name) => {
      log(`✅ Received "${name}" (${formatBytes(blob.size)})`);
      downloadBlob(blob, name);
    }
  );
}

// ── Signaling ─────────────────────────────────────────────────────────────────

ui.btnOffer.onclick = async () => {
  initConn();
  setStatus('Creating offer…', '#facc15');

  let offerJSON;
  if (mode === 'multipath') {
    const { offer0, offer1 } = await conn.createOffers();
    offerJSON = JSON.stringify({ offer0, offer1, multipath: true });
    log('Multipath offers created (2 paths). Copy and send both to remote peer.');
  } else {
    offerJSON = await conn.createOffer();
    log('Offer created. Copy and send to remote peer.');
  }

  ui.offerBox.value = offerJSON;
  ui.offerBox.select();
  setStatus('Paste offer to remote peer. Wait for answer.', '#facc15');
};

ui.btnAnswer.onclick = async () => {
  const offerJSON = ui.offerBox.value.trim();
  if (!offerJSON) { alert('Paste remote offer first.'); return; }

  initConn();
  setStatus('Creating answer…', '#facc15');

  let answerJSON;
  try {
    const parsed = JSON.parse(offerJSON);
    if (parsed.multipath) {
      // Receiver must also be in multipath mode to handle 2 offers
      if (!(conn instanceof MultipathConnection)) {
        conn  = new MultipathConnection();
        cm    = new ChunkManager();
        wireConn(conn);
        recvr = new Receiver(conn, cm, stats => updateRecvUI(stats),
          (blob, name) => { log(`✅ Received "${name}"`); downloadBlob(blob, name); });
      }
      const { ans0, ans1 } = await conn.createAnswers(parsed.offer0, parsed.offer1);
      answerJSON = JSON.stringify({ ans0, ans1, multipath: true });
      log('Multipath answers created. Copy both back to sender.');
    } else {
      answerJSON = await conn.createAnswer(offerJSON);
      log('Answer created. Copy and send back to sender.');
    }
  } catch {
    // Plain string offer
    answerJSON = await conn.createAnswer(offerJSON);
    log('Answer created. Copy and send back to sender.');
  }

  ui.answerBox.value = answerJSON;
  ui.answerBox.select();
  setStatus('Paste answer back to sender.', '#facc15');
};

ui.btnConnect.onclick = async () => {
  const answerJSON = ui.answerBox.value.trim();
  if (!answerJSON) { alert('Paste remote answer first.'); return; }
  setStatus('Applying answer…', '#facc15');

  try {
    const parsed = JSON.parse(answerJSON);
    if (parsed.multipath) {
      await conn.applyAnswers(parsed.ans0, parsed.ans1);
      log('Multipath answers applied. Waiting for ICE…');
    } else {
      await conn.applyAnswer(answerJSON);
      log('Answer applied. Waiting for ICE…');
    }
  } catch {
    await conn.applyAnswer(answerJSON);
    log('Answer applied. Waiting for ICE…');
  }
};

// ── Send ──────────────────────────────────────────────────────────────────────

ui.btnSend.onclick = async () => {
  const file = ui.fileInput.files[0];
  if (!file) { alert('Select a file first.'); return; }
  if (!conn)  { alert('Connect first.');      return; }

  ui.btnSend.disabled = true;
  const chCount = mode === 'multipath' ? 8 : 4;
  log(`Sending "${file.name}" (${formatBytes(file.size)}) via ${chCount} channels`);
  setStatus('Transferring…', '#60a5fa');

  if (mode === 'swarm') {
    // Swarm mode: this peer is a seeder
    const seeder = new SwarmSeeder(conn, cm, file, stats => updateSendUI(stats));
    try {
      await seeder.seed();
      log('✅ Seeding complete');
      setStatus('Done', '#4ade80');
    } catch (err) {
      log(`❌ Seed error: ${err.message}`);
      setStatus('Failed', '#f87171');
    }
  } else {
    sender = new Sender(conn, cm, stats => updateSendUI(stats));
    try {
      await sender.send(file);
      log(`✅ Transfer complete in ${sender._elapsedSec?.toFixed(2) ?? '?'}s`);
      setStatus('Transfer complete', '#4ade80');
    } catch (err) {
      log(`❌ Transfer error: ${err.message}`);
      setStatus('Transfer failed', '#f87171');
    }
  }

  ui.btnSend.disabled = false;
};

// ── UI updates ────────────────────────────────────────────────────────────────

function updateSendUI(s) {
  const pct = Math.min(100, (s.bytesSent / s.total) * 100).toFixed(1);
  ui.sendBar.style.width = pct + '%';
  ui.sendPct.textContent = pct + '%';
  ui.sendSpeed.textContent = cm.formatSpeed(s.throughputBps);

  const chStats = (s.channels || [])
    .map(c => `ch${c.ch}${c.path !== undefined ? `/p${c.path}` : ''}[w=${c.cwnd} rtt=${c.srttMs}ms loss=${c.lossRate} ${c.state}]`)
    .join(' ');

  ui.sendInfo.textContent =
    `${formatBytes(s.bytesSent)} / ${formatBytes(s.total)} · ` +
    `in-flight: ${formatBytes(s.inFlightBytes ?? 0)} / 2×bdp: ${formatBytes((s.bdpBytes ?? 0) * 2)} · ` +
    `util: ${s.utilizationPct ?? '?'}% · stall: ${s.stallTimeSec ?? 0}s · ` +
    `chunk: ${formatBytes(s.chunkSize)} · retries: ${s.retries} · ` +
    `buf: ${formatBytes(s.buffered)} · ${s.elapsedSec.toFixed(1)}s` +
    (chStats ? `\n${chStats}` : '');
}

function updateRecvUI(s) {
  const pct = Math.min(100, s.pct).toFixed(1);
  ui.recvBar.style.width = pct + '%';
  ui.recvPct.textContent = pct + '%';
  ui.recvSpeed.textContent = cm.formatSpeed(s.throughputBps);
  ui.recvInfo.textContent =
    `${formatBytes(s.bytesReceived)} / ${formatBytes(s.total)} · ` +
    `chunks: ${s.chunksReceived}/${s.totalChunks}` +
    (s.seederCount ? ` · seeders: ${s.seederCount}` : '') +
    ` · ${s.elapsedSec.toFixed(1)}s`;
}

// ── Utilities ─────────────────────────────────────────────────────────────────

function formatBytes(b) {
  if (!b) return '0 B';
  if (b >= 1073741824) return (b / 1073741824).toFixed(2) + ' GB';
  if (b >= 1048576)    return (b / 1048576).toFixed(2)    + ' MB';
  if (b >= 1024)       return (b / 1024).toFixed(1)       + ' KB';
  return b + ' B';
}

function downloadBlob(blob, name) {
  const a  = document.createElement('a');
  a.href   = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
}
