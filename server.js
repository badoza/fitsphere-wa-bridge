import fs from "fs";
import express from "express";
import pino from "pino";
import QRCode from "qrcode";
import * as Baileys from "baileys";

const makeWASocket =
  Baileys.default?.default || Baileys.default || Baileys.makeWASocket;
const {
  useMultiFileAuthState,
  DisconnectReason,
  Browsers,
  makeCacheableSignalKeyStore
} = Baileys;

const app = express();
app.use(express.json());

const PORT = process.env.PORT || 3000;
const API_SECRET = process.env.API_SECRET || "FitSphereSecret2026";
const AUTH_DIR = "./wa_auth";
const logger = pino({ level: "silent" });

let sock = null;
let isStarting = false;
let isConnected = false;
let latestQrDataUrl = null;
let latestQrRaw = null;
let activeWaVersion = "default";
let lastStatusMessage = "Starting WhatsApp socket...";
let lastErrorDetail = "";
let reconnectTimer = null;

function clearAuthFolder() {
  try {
    fs.rmSync(AUTH_DIR, { recursive: true, force: true });
  } catch {}
}

async function resolveLatestVersion() {
  try {
    if (Baileys.fetchLatestWaWebVersion) {
      const res = await Baileys.fetchLatestWaWebVersion({});
      if (res?.version) return res.version;
    }
  } catch (err) {
    lastErrorDetail = "WA Web version fetch failed: " + err.message;
  }
  try {
    if (Baileys.fetchLatestBaileysVersion) {
      const res = await Baileys.fetchLatestBaileysVersion();
      if (res?.version) return res.version;
    }
  } catch {}
  return undefined;
}

async function startWhatsApp() {
  if (isStarting) return;
  isStarting = true;
  clearTimeout(reconnectTimer);

  try {
    const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
    const version = await resolveLatestVersion();

    const socketConfig = {
      auth: {
        creds: state.creds,
        keys: makeCacheableSignalKeyStore
          ? makeCacheableSignalKeyStore(state.keys, logger)
          : state.keys
      },
      logger,
      browser: Browsers?.macOS
        ? Browsers.macOS("Chrome")
        : ["Mac OS", "Chrome", "126.0.0"],
      syncFullHistory: false,
      markOnlineOnConnect: false,
      generateHighQualityLinkPreview: false,
      connectTimeoutMs: 60000,
      defaultQueryTimeoutMs: 60000
    };

    if (version) {
      socketConfig.version = version;
      activeWaVersion = version.join(".");
      console.log("Using WA Web version:", activeWaVersion);
    }

    sock = makeWASocket(socketConfig);
    sock.ev.on("creds.update", saveCreds);

    sock.ev.on("connection.update", async (update) => {
      const { connection, lastDisconnect, qr } = update;

      if (qr) {
        latestQrRaw = qr;
        latestQrDataUrl = await QRCode.toDataURL(qr, { width: 320, margin: 2 });
        isConnected = false;
        lastStatusMessage = "QR ready — scan now or use 8-digit Pairing Code.";
      }

      if (connection === "connecting") {
        lastStatusMessage = "Connecting to WhatsApp servers...";
      }

      if (connection === "open") {
        isConnected = true;
        latestQrRaw = null;
        latestQrDataUrl = null;
        lastErrorDetail = "";
        lastStatusMessage = "Connected to WhatsApp!";
        console.log("WhatsApp Bridge Connected!");
      }

      if (connection === "close") {
        isConnected = false;
        const statusCode = lastDisconnect?.error?.output?.statusCode;
        const errMsg = lastDisconnect?.error?.message || "Connection closed";
        lastErrorDetail = `Code ${statusCode || "none"}: ${errMsg}`;
        console.log(`WhatsApp closed (${lastErrorDetail})`);

        if (statusCode === DisconnectReason.loggedOut) {
          lastStatusMessage = "Rejected/Logged out (401). Clearing session...";
          clearAuthFolder();
          reconnectTimer = setTimeout(startWhatsApp, 3000);
        } else if (statusCode === DisconnectReason.restartRequired || statusCode === 515) {
          lastStatusMessage = "Device paired! Completing handshake...";
          reconnectTimer = setTimeout(startWhatsApp, 1500);
        } else {
          lastStatusMessage = `Disconnected (${statusCode || "network"}). Reconnecting...`;
          reconnectTimer = setTimeout(startWhatsApp, 5000);
        }
      }
    });
  } catch (err) {
    lastErrorDetail = err.message;
    lastStatusMessage = "Startup error — retrying...";
    reconnectTimer = setTimeout(startWhatsApp, 5000);
  } finally {
    isStarting = false;
  }
}

app.get("/", (req, res) => {
  res.json({
    ok: true,
    connected: isConnected,
    waVersion: activeWaVersion,
    status: lastStatusMessage,
    lastError: lastErrorDetail,
    qrPage: "/qr"
  });
});

app.get("/status", (req, res) => {
  res.json({
    connected: isConnected,
    waVersion: activeWaVersion,
    status: lastStatusMessage,
    lastError: lastErrorDetail,
    qrRaw: latestQrRaw,
    qr: latestQrDataUrl
  });
});

app.post("/pair", async (req, res) => {
  if (isConnected) return res.json({ ok: false, error: "Already connected." });
  if (!sock || !latestQrRaw) {
    return res.status(503).json({ ok: false, error: "Socket still loading. Wait 5 seconds." });
  }
  let digits = String(req.body?.phone || "").replace(/\D/g, "");
  if (digits.length === 10) digits = "91" + digits;
  if (digits.length < 11) {
    return res.status(400).json({ ok: false, error: "Enter number with 91 (e.g. 919876543210)." });
  }
  try {
    const code = await sock.requestPairingCode(digits);
    const formatted = code?.match(/.{1,4}/g)?.join("-") || code;
    res.json({ ok: true, code: formatted });
  } catch (err) {
    lastErrorDetail = err?.message || "Pairing code refused";
    res.status(500).json({ ok: false, error: lastErrorDetail });
  }
});

app.post("/reset", async (req, res) => {
  clearTimeout(reconnectTimer);
  if (sock) {
    try { sock.end(undefined); } catch {}
    sock = null;
  }
  isConnected = false;
  latestQrRaw = null;
  latestQrDataUrl = null;
  lastErrorDetail = "";
  clearAuthFolder();
  lastStatusMessage = "Session cleared. Generating fresh QR...";
  setTimeout(startWhatsApp, 1000);
  res.json({ ok: true });
});

app.get("/qr", (req, res) => {
  res.send(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>FitSphere WhatsApp Link</title>
  <style>
    body { font-family: system-ui, sans-serif; background: #0f172a; color: #f8fafc; margin: 0; padding: 24px; display: flex; justify-content: center; }
    .card { width: 100%; max-width: 430px; background: #1e293b; border: 1px solid #334155; border-radius: 20px; padding: 24px; text-align: center; }
    .meta { font-size: 11px; color: #64748b; margin-bottom: 6px; }
    .status { font-size: 13px; color: #cbd5e1; margin-bottom: 10px; }
    .diag { font-size: 12px; color: #fca5a5; margin-bottom: 14px; min-height: 16px; }
    .qr-box { background: #fff; padding: 14px; border-radius: 16px; display: inline-block; }
    .qr-box img { width: 240px; height: 240px; display: block; }
    .connected { color: #4ade80; font-size: 20px; font-weight: 700; padding: 40px 10px; }
    .divider { margin: 20px 0; border-top: 1px solid #334155; padding-top: 16px; }
    input { width: 100%; box-sizing: border-box; padding: 12px; border-radius: 10px; border: 1px solid #475569; background: #0f172a; color: #fff; font-size: 15px; margin-bottom: 10px; }
    button { width: 100%; padding: 12px; border: 0; border-radius: 10px; font-weight: 700; font-size: 14px; cursor: pointer; }
    .btn-primary { background: #4f46e5; color: #fff; }
    .btn-reset { background: #334155; color: #cbd5e1; margin-top: 14px; }
    .code { font-size: 28px; font-weight: 800; letter-spacing: 4px; color: #38bdf8; margin-top: 12px; }
  </style>
</head>
<body>
  <div class="card">
    <h2 style="margin:0 0 6px;">FitSphere WhatsApp Bridge</h2>
    <div id="meta" class="meta"></div>
    <div id="status" class="status">Loading...</div>
    <div id="diag" class="diag"></div>
    <div id="visual"></div>

    <div id="pairSection" class="divider" style="display:none;">
      <p style="font-size:13px;color:#cbd5e1;margin:0 0 10px;">
        <strong>8-Digit Pairing Code:</strong><br/>
        WhatsApp → Linked Devices → Link a Device → <em>Link with phone number instead</em>
      </p>
      <input id="phone" type="tel" placeholder="919876543210 (spare number)" />
      <button class="btn-primary" onclick="getPairCode()">Get 8-Digit Code</button>
      <div id="pairCode" class="code"></div>
    </div>

    <button class="btn-reset" onclick="resetSession()">Reset Session / New QR</button>
  </div>

  <script>
    let renderedQrRaw = null;
    let renderedState = null;

    async function poll() {
      try {
        const r = await fetch('/status');
        const d = await r.json();
        document.getElementById('meta').textContent = 'WA Web: ' + d.waVersion;
        document.getElementById('status').textContent = d.status;
        document.getElementById('diag').textContent = d.lastError || '';

        if (d.connected && renderedState !== 'connected') {
          renderedState = 'connected';
          renderedQrRaw = null;
          document.getElementById('visual').innerHTML = '<div class="connected">✅ Connected & Ready!</div>';
          document.getElementById('pairSection').style.display = 'none';
        } else if (!d.connected && d.qr && d.qrRaw !== renderedQrRaw) {
          renderedState = 'qr';
          renderedQrRaw = d.qrRaw;
          document.getElementById('visual').innerHTML = '<div class="qr-box"><img src="' + d.qr + '" alt="QR"/></div>';
          document.getElementById('pairSection').style.display = 'block';
        } else if (!d.connected && !d.qr && renderedState !== 'loading') {
          renderedState = 'loading';
          document.getElementById('visual').innerHTML = '<p style="color:#94a3b8;padding:40px 0;">Generating QR...</p>';
        }
      } catch {}
    }

    async function getPairCode() {
      const phone = document.getElementById('phone').value.trim();
      document.getElementById('diag').textContent = '';
      document.getElementById('pairCode').textContent = 'Requesting...';
      try {
        const r = await fetch('/pair', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ phone })
        });
        const d = await r.json();
        if (d.ok) document.getElementById('pairCode').textContent = d.code;
        else {
          document.getElementById('pairCode').textContent = '';
          document.getElementById('diag').textContent = d.error;
        }
      } catch {
        document.getElementById('pairCode').textContent = '';
        document.getElementById('diag').textContent = 'Request failed.';
      }
    }

    async function resetSession() {
      renderedQrRaw = null;
      renderedState = null;
      document.getElementById('pairCode').textContent = '';
      await fetch('/reset', { method: 'POST' });
      poll();
    }

    poll();
    setInterval(poll, 3000);
  </script>
</body>
</html>`);
});

app.post("/send", async (req, res) => {
  const key = req.headers["x-api-key"];
  if (API_SECRET && key !== API_SECRET) {
    return res.status(401).json({ ok: false, error: "Unauthorized API Key" });
  }
  if (!isConnected || !sock) {
    return res.status(503).json({ ok: false, error: "WhatsApp not linked. Open /qr to link." });
  }
  const { phone, message } = req.body || {};
  if (!phone || !message) {
    return res.status(400).json({ ok: false, error: "phone and message are required" });
  }
  try {
    let digits = String(phone).replace(/\D/g, "");
    if (digits.length === 10) digits = "91" + digits;
    const jid = `${digits}@s.whatsapp.net`;
    await new Promise((r) => setTimeout(r, 800));
    await sock.sendMessage(jid, { text: String(message) });
    res.json({ ok: true, sentTo: digits });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.listen(PORT, () => {
  console.log(`FitSphere WhatsApp Bridge running on port ${PORT}`);
  startWhatsApp();
});
