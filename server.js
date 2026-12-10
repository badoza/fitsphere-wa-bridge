const express = require("express");
const pino = require("pino");
const QRCode = require("qrcode");
const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion
} = require("@whiskeysockets/baileys");

const app = express();
app.use(express.json());

const PORT = process.env.PORT || 3000;
const API_SECRET = process.env.API_SECRET || "FitSphereSecret2026";

let sock = null;
let latestQrDataUrl = null;
let isConnected = false;

async function startWhatsApp() {
  const { state, saveCreds } = await useMultiFileAuthState("./wa_auth");
  const { version } = await fetchLatestBaileysVersion();

  sock = makeWASocket({
    version,
    auth: state,
    logger: pino({ level: "silent" }),
    printQRInTerminal: true,
    browser: ["FitSphere Gym", "Chrome", "1.0.0"]
  });

  sock.ev.on("creds.update", saveCreds);

  sock.ev.on("connection.update", async (update) => {
    const { connection, lastDisconnect, qr } = update;

    if (qr) {
      latestQrDataUrl = await QRCode.toDataURL(qr);
      isConnected = false;
      console.log("New QR ready — open /qr in your browser to link WhatsApp.");
    }

    if (connection === "open") {
      isConnected = true;
      latestQrDataUrl = null;
      console.log("WhatsApp Bridge Connected!");
    }

    if (connection === "close") {
      isConnected = false;
      const statusCode = lastDisconnect?.error?.output?.statusCode;
      const shouldReconnect = statusCode !== DisconnectReason.loggedOut;
      console.log("Connection closed. Reconnecting:", shouldReconnect);
      if (shouldReconnect) setTimeout(startWhatsApp, 4000);
    }
  });
}

// 1. Health & Status Check
app.get("/", (req, res) => {
  res.json({ ok: true, connected: isConnected, qrPage: "/qr" });
});

// 2. Scan QR Directly in Browser (Works on Render & Localhost)
app.get("/qr", (req, res) => {
  if (isConnected) {
    return res.send(`<h2 style="font-family:sans-serif;color:green;text-align:center;margin-top:60px;">✅ WhatsApp Bridge is Connected!</h2>`);
  }
  if (!latestQrDataUrl) {
    return res.send(`<meta http-equiv="refresh" content="3"><h3 style="font-family:sans-serif;text-align:center;margin-top:60px;">Generating QR code... refreshing in 3s</h3>`);
  }
  res.send(`
    <div style="font-family:sans-serif;text-align:center;margin-top:40px;">
      <h2>Link Spare WhatsApp Number</h2>
      <p>WhatsApp → Linked Devices → Link a Device → Scan below</p>
      <img src="${latestQrDataUrl}" style="width:280px;height:280px;border:8px solid #111;border-radius:16px;" />
    </div>
  `);
});

// 3. Send Message Endpoint (Called by Google Apps Script)
app.post("/send", async (req, res) => {
  const key = req.headers["x-api-key"];
  if (API_SECRET && key !== API_SECRET) {
    return res.status(401).json({ ok: false, error: "Unauthorized API Key" });
  }
  if (!isConnected || !sock) {
    return res.status(503).json({ ok: false, error: "WhatsApp not linked. Open /qr to scan." });
  }

  const { phone, message } = req.body || {};
  if (!phone || !message) {
    return res.status(400).json({ ok: false, error: "phone and message are required" });
  }

  try {
    let digits = String(phone).replace(/\D/g, "");
    if (digits.length === 10) digits = "91" + digits;
    const jid = `${digits}@s.whatsapp.net`;

    // Small human-like delay to reduce spam flags
    await new Promise(r => setTimeout(r, 800));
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
