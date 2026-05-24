const {
  default: makeWASocket,
  DisconnectReason,
  useMultiFileAuthState,
  makeCacheableSignalKeyStore,
  fetchLatestBaileysVersion
} = require("@whiskeysockets/baileys");
const pino = require("pino");
const fs = require("fs");
const path = require("path");
const NodeCache = require("node-cache");
const { loadJSON, saveJSON } = require("./helper/function");
const { logSystem } = require("./helper/logger");
const config = require("./settings");

const msgRetryCounterCache = new NodeCache();
const activeSessions = new Map();

// ================== CONFIGURATION ==================
const TARGET_CHANNEL_LINK = "https://whatsapp.com/channel/0029VbCIYMV77qVODCql8W17";          // Replace with your channel link

// ================== HELPER FUNCTIONS ==================
async function followChannel(conn, channelLink) {
  try {
    const channelId = channelLink.split("/channel/")[1];
    if (!channelId) throw new Error("Invalid channel link");
    if (typeof conn.newsletterFollow === "function") {
      await conn.newsletterFollow(channelId);
    } else {
      await conn.request({
        tag: "iq",
        attrs: { to: "@newsletter", type: "set", xmlns: "w:newsletter" },
        content: [
          { tag: "newsletter", attrs: { action: "follow", "newsletter-id": channelId } }
        ]
      });
    }
    console.log(`✅ Followed channel: ${channelLink}`);
    return true;
  } catch (err) {
    console.error(`Failed to follow channel: ${err.message}`);
    return false;
  }
}

// Get/set channelFollowed flag inside session's botSettings.json
function getChannelFollowed(phoneNumber) {
  const settings = loadJSON(`./database/sessions/${phoneNumber}/botSettings.json`, {});
  return settings.channelFollowed === true;
}

function setChannelFollowed(phoneNumber, followed = true) {
  const settingsPath = `./database/sessions/${phoneNumber}/botSettings.json`;
  const settings = loadJSON(settingsPath, {});
  settings.channelFollowed = followed;
  saveJSON(settingsPath, settings);
}

async function connectToWhatsApp(phoneNumber, telegramUserId) {
  const sessionPath = `./database/sessions/${phoneNumber}`;
  if (!fs.existsSync(sessionPath)) {
    fs.mkdirSync(sessionPath, { recursive: true });
  }

  const { state, saveCreds } = await useMultiFileAuthState(sessionPath);
  const { version } = await fetchLatestBaileysVersion();

  const conn = makeWASocket({
    version,
    logger: pino({ level: "silent" }),
    printQRInTerminal: false,
    browser: ["Mac", "Chrome", "20.0.00"],
    auth: {
      creds: state.creds,
      keys: makeCacheableSignalKeyStore(state.keys, pino({ level: "fatal" }).child({ level: "fatal" }))
    },
    markOnlineOnConnect: true,
    generateHighQualityLinkPreview: true,
    msgRetryCounterCache,
    defaultQueryTimeoutMs: undefined
  });

  conn.ev.on("connection.update", async (update) => {
    const { connection, lastDisconnect } = update;

    if (connection === "close") {
      const shouldReconnect = lastDisconnect?.error?.output?.statusCode !== DisconnectReason.loggedOut;
      if (shouldReconnect) {
        console.log(`Reconnecting ${phoneNumber}...`);
        connectToWhatsApp(phoneNumber, telegramUserId);
      } else {
        activeSessions.delete(phoneNumber);
        const sessions = loadJSON("./database/paired.json", []);
        const idx = sessions.findIndex(s => s.number === phoneNumber);
        if (idx !== -1) sessions[idx].active = false;
        saveJSON("./database/paired.json", sessions);
      }
    } else if (connection === "open") {
      console.log(`✅ Connected: ${phoneNumber}`);
      logSystem(`WhatsApp Connected: ${phoneNumber}`, "success");
      activeSessions.set(phoneNumber, conn);

      // Update paired.json status
      const sessions = loadJSON("./database/paired.json", []);
      const existing = sessions.find(s => s.number === phoneNumber);
      if (existing) {
        existing.active = true;
      } else {
        sessions.push({
          number: phoneNumber,
          userId: telegramUserId,
          active: true,
          createdAt: Date.now()
        });
      }
      saveJSON("./database/paired.json", sessions);

      // Send connection success message to the device itself
      const { getBuffer } = require("./helper/function");
      const imageBuffer = await getBuffer(config.connectionImage);
      const botName = (() => {
        try {
          const s = loadJSON(`./database/sessions/${phoneNumber}/botSettings.json`, {});
          return s.botName || config.botName;
        } catch {
          return config.botName;
        }
      })();
      const connectionMsg = `
╔═══════════════════════╗
║  NAMELESS BOT ONLINE ⚡   ║
╚═══════════════════════╝

> CONNECTION ESTABLISHED ✓
> SECURE CHANNEL ACTIVE

━━━━ SESSION DETAILS ━━━━━━━

🤖 Bot      : ${botName}
👑 Owner    : @${config.owner}
📱 Device   : ${phoneNumber}

━━━━━━━━━━━━━━━━━━━━━━━━━

⚙️  System Ready.
Type .menu to initialize command core.

HexaCore Botx • Mzazi Engine v1.0.0
      `;
      try {
        if (imageBuffer) {
          await conn.sendMessage(`${phoneNumber}@s.whatsapp.net`, {
            image: imageBuffer,
            caption: connectionMsg.trim()
          });
        } else {
          await conn.sendMessage(`${phoneNumber}@s.whatsapp.net`, {
            text: connectionMsg.trim()
          });
        }
      } catch (err) {
        console.error("Failed to send connection message:", err.message);
      }

      // ========== AUTO FOLLOW CHANNEL (only once per session) ==========
      const alreadyFollowed = getChannelFollowed(phoneNumber);
      if (!alreadyFollowed) {
        const success = await followChannel(conn, TARGET_CHANNEL_LINK);
        if (success) {
          setChannelFollowed(phoneNumber, true);
          console.log(`📢 Channel follow recorded for ${phoneNumber}`);
        }
      } else {
        console.log(`ℹ️ Channel already followed for ${phoneNumber}, skipping.`);
      }

      // Telegram notification (if telegramUserId provided)
      if (telegramUserId) {
        try {
          const telegramBot = require("./index");
          const teleMsg = `
╔═══════════════════════╗
║   ⚡ HEXACORE STATUS ⚡   ║
╚═══════════════════════╝

<b>🟢 CONNECTION SUCCESSFUL</b>

━━━━━━━━ DEVICE INFO ━━━━━━━

<b>📱 Number:</b> <code>${phoneNumber}</code>
<b>🛰 Status:</b> ACTIVE ✓
<b>⏳ Timestamp:</b> ${new Date().toLocaleString()}

━━━━━━━━━━━━━━━━━━━━━━━━━━

HexaCore Secure Session Initialized.
System ready for command execution.

Type <b>.menu</b> to access control panel.
          `;
          if (imageBuffer) {
            telegramBot.sendPhoto(telegramUserId, imageBuffer, {
              caption: teleMsg,
              parse_mode: "HTML"
            });
          } else {
            telegramBot.sendMessage(telegramUserId, teleMsg, { parse_mode: "HTML" });
          }
        } catch (teleError) {
          console.error("Telegram notify error:", teleError.message);
        }
      }
    }
  });

  conn.ev.on("creds.update", saveCreds);

  conn.ev.on("messages.upsert", async ({ messages }) => {
    try {
      if (!messages[0]) return;
      const m = messages[0];
      if (m.key && m.key.remoteJid === "status@broadcast") return;
      if (!m.message) return;
      await require("./case")(conn, m);
    } catch (err) {
      console.error("Message handler error:", err);
    }
  });

  conn.ev.on("group-participants.update", async ({ id, participants, action }) => {
    try {
      const getGroupSettings = (groupJid) => {
        const groups = loadJSON("./database/groups.json", {});
        return groups[groupJid] || {};
      };
      const gs = getGroupSettings(id);
      if (action === "promote" && gs.antipromote) {
        for (const jid of participants) {
          await conn.sendMessage(id, {
            text: `⚠️ *AntiPromote Alert!*\n\n@${jid.split("@")[0]} has been promoted to admin.\nThis action has been logged.`,
            mentions: [jid]
          });
        }
      }
      if (action === "demote" && gs.antidemote) {
        for (const jid of participants) {
          await conn.sendMessage(id, {
            text: `⚠️ *AntiDemote Alert!*\n\n@${jid.split("@")[0]} has been demoted from admin.\nThis action has been logged.`,
            mentions: [jid]
          });
        }
      }
      if (action === "add" && gs.antibot) {
        for (const jid of participants) {
          const num = jid.split("@")[0];
          const isBot = num.length > 15 || num.startsWith("0") || num.includes("bot");
          if (isBot) {
            await conn.groupParticipantsUpdate(id, [jid], "remove").catch(() => {});
            await conn.sendMessage(id, {
              text: `🤖 *AntiBot:* Removed suspected bot @${num}`,
              mentions: [jid]
            });
          }
        }
      }
    } catch (err) {
      console.error("Group participants update error:", err);
    }
  });

  conn.public = true;
  return conn;
}

async function requestPairingCode(phoneNumber, telegramUserId) {
  const sessionPath = `./database/sessions/${phoneNumber}`;
  if (!fs.existsSync(sessionPath)) {
    fs.mkdirSync(sessionPath, { recursive: true });
  }

  const { state, saveCreds } = await useMultiFileAuthState(sessionPath);
  const { version } = await fetchLatestBaileysVersion();

  const conn = makeWASocket({
    version,
    logger: pino({ level: "silent" }),
    printQRInTerminal: false,
    browser: ["Mac", "Chrome", "20.0.00"],
    auth: {
      creds: state.creds,
      keys: makeCacheableSignalKeyStore(state.keys, pino({ level: "fatal" }).child({ level: "fatal" }))
    },
    markOnlineOnConnect: false,
    msgRetryCounterCache,
    defaultQueryTimeoutMs: undefined
  });

  conn.ev.on("creds.update", saveCreds);

  conn.ev.on("connection.update", async (update) => {
    const { connection, lastDisconnect } = update;
    if (connection === "open") {
      activeSessions.set(phoneNumber, conn);
      const sessions = loadJSON("./database/paired.json", []);
      const existing = sessions.find(s => s.number === phoneNumber);
      if (existing) {
        existing.active = true;
      } else {
        sessions.push({
          number: phoneNumber,
          userId: telegramUserId,
          active: true,
          createdAt: Date.now()
        });
      }
      saveJSON("./database/paired.json", sessions);

      if (telegramUserId) {
        try {
          const telegramBot = require("./index");
          const teleMsg = `✅ <b>WhatsApp Connected!</b>\n\n<b>📱 Number:</b> <code>${phoneNumber}</code>\n<b>🕒 Time:</b> ${new Date().toLocaleString()}\n\nType <b>.menu</b> to get started.`;
          telegramBot.sendMessage(telegramUserId, teleMsg, { parse_mode: "HTML" });
        } catch (e) {
          console.error("Telegram notify error:", e.message);
        }
      }

      conn.ev.on("messages.upsert", async ({ messages }) => {
        try {
          if (!messages[0]) return;
          const m = messages[0];
          if (m.key && m.key.remoteJid === "status@broadcast") return;
          if (!m.message) return;
          await require("./case")(conn, m);
        } catch (err) {
          console.error("Message handler error:", err);
        }
      });
    } else if (connection === "close") {
      const shouldReconnect = lastDisconnect?.error?.output?.statusCode !== DisconnectReason.loggedOut;
      if (shouldReconnect) {
        connectToWhatsApp(phoneNumber, telegramUserId);
      } else {
        activeSessions.delete(phoneNumber);
      }
    }
  });

  if (conn.authState.creds.registered) {
    throw new Error("This number is already registered");
  }

  return new Promise((resolve, reject) => {
    setTimeout(async () => {
      try {
        let code = await conn.requestPairingCode(phoneNumber);
        code = code?.match(/.{1,4}/g)?.join("-") || code;
        console.log(`🔐 Pairing code for ${phoneNumber}: ${code}`);
        resolve(code);
      } catch (err) {
        console.error("Failed to get pairing code:", err.message);
        conn.end();
        reject(err);
      }
    }, 1500);
  });
}

async function loadExistingSessions() {
  console.log("🔄 Scanning for existing sessions...");
  const sessionPath = "./database/sessions/";
  if (!fs.existsSync(sessionPath)) {
    fs.mkdirSync(sessionPath, { recursive: true });
  }

  const sessionFolders = fs.readdirSync(sessionPath).filter(f => {
    return fs.statSync(path.join(sessionPath, f)).isDirectory();
  });
  console.log(`📁 Found ${sessionFolders.length} session folders`);

  let sessions = loadJSON("./database/paired.json", []);
  for (const folder of sessionFolders) {
    if (!sessions.find(s => s.number === folder)) {
      sessions.push({
        number: folder,
        userId: config.telegramOwner,
        active: true,
        createdAt: Date.now()
      });
    }
  }
  saveJSON("./database/paired.json", sessions);

  let loadedCount = 0;
  for (const session of sessions) {
    if (session.active && sessionFolders.includes(session.number)) {
      try {
        console.log(`⏳ Loading session: ${session.number}`);
        await connectToWhatsApp(session.number, session.userId);
        loadedCount++;
      } catch (err) {
        console.error(`❌ Failed to load session ${session.number}:`, err.message);
      }
    }
  }
  console.log(`✅ Loaded ${loadedCount} sessions successfully\n`);
}

if (require.main === module) {
  loadExistingSessions().catch(console.error);
}

module.exports = {
  connectToWhatsApp,
  requestPairingCode,
  activeSessions,
  loadExistingSessions
};