const fs = require("fs");
const path = require("path");
const axios = require("axios");
const yts = require("yt-search");
const sharp = require('sharp');
const { exec } = require("child_process");
const fetch = global.fetch || require("node-fetch");
const { loadJSON, saveJSON, runtime, formatBytes } = require("./helper/function");
const config = require("./settings");
const { requestPairingCode } = require("./whatsapp");
const os = require("os");
const { downloadMediaMessage, generateWAMessageFromContent, proto, prepareWAMessageMedia, } = require("@whiskeysockets/baileys");
const pino = require("pino");

const normalizeJid = (jid) => {
  if (!jid || typeof jid !== "string") return "";
  const parts = jid.split("@");
  const user = parts[0] || "";
  const server = parts[1] || "s.whatsapp.net";
  return `${user.split(":")[0]}@${server}`;
};

const jidToNumber = (jid) => {
  if (!jid || typeof jid !== "string") return "";
  return jid.split("@")[0].split(":")[0];
};

const ensureDir = (dir) => {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
};

const URL_REGEX = /(https?:\/\/[^\s]+|wa\.me\/[^\s]+|chat\.whatsapp\.com\/[^\s]+|www\.[^\s]+)/i;

const paidUsers = loadJSON("./database/paid.json", []);
const savePaidData = () => saveJSON("./database/paid.json", paidUsers);

const owners = loadJSON("./database/owners.json", []);
const saveOwners = () => saveJSON("./database/owners.json", owners);
const getOwners = () => owners;
const addOwner = (num) => {
  if (!owners.includes(num)) {
    owners.push(num);
    saveOwners();
  }
};
const delOwner = (num) => {
  const i = owners.indexOf(num);
  if (i !== -1) {
    owners.splice(i, 1);
    saveOwners();
  }
};

const getBotName = (phoneNum) => {
  if (phoneNum) {
    const s = loadJSON(`./database/sessions/${phoneNum}/botSettings.json`, {});
    if (s.botName) return s.botName;
  }
  return config.botName || "Mzazi";
};

const setBotName = (phoneNum, name) => {
  const dir = `./database/sessions/${phoneNum}`;
  ensureDir(dir);
  const p = `${dir}/botSettings.json`;
  const s = loadJSON(p, {});
  s.botName = name;
  saveJSON(p, s);
};

const getBody = (message) => {
  if (!message) return "";
  const type = Object.keys(message)[0];

  try {
    if (type === "conversation") return message.conversation || "";
    if (type === "extendedTextMessage") return message.extendedTextMessage.text || "";
    if (type === "imageMessage") return message.imageMessage.caption || "";
    if (type === "videoMessage") return message.videoMessage.caption || "";
    if (type === "templateButtonReplyMessage") return message.templateButtonReplyMessage.selectedId || "";
    if (type === "buttonsResponseMessage") return message.buttonsResponseMessage.selectedButtonId || "";
    if (type === "listResponseMessage") return message.listResponseMessage.singleSelectReply?.selectedRowId || "";
    if (type === "interactiveResponseMessage") {
      const ir = message.interactiveResponseMessage;
      if (ir.nativeFlowResponseMessage?.paramsJson) {
        return JSON.parse(ir.nativeFlowResponseMessage.paramsJson).id || "";
      }
      return ir.body || "";
    }
  } catch (e) {
    return "";
  }

  return "";
};

const pickTargetNumber = (m, text) => {
  const mentioned = m.message?.extendedTextMessage?.contextInfo?.mentionedJid || [];
  const quoted = m.message?.extendedTextMessage?.contextInfo?.participant;
  if (mentioned[0]) return jidToNumber(mentioned[0]);
  if (quoted) return jidToNumber(quoted);
  return (text || "").replace(/\D/g, "");
};

module.exports = async (mzazi, m) => {
  try {
    if (!m.message) return;

    const message = m.message;
    const type = Object.keys(message)[0];
    const budy = getBody(message);
    const sender = m.key.remoteJid;
    if (!sender || typeof sender !== "string") return;

    const isGroup = sender.endsWith("@g.us");
    const msgSender = isGroup ? m.key.participant || sender : sender;
    const senderNum = jidToNumber(msgSender);

    const botJid = normalizeJid(mzazi.user?.id);
    const botPhoneNum = jidToNumber(mzazi.user?.id);
    const botLid = mzazi.user?.lid ? normalizeJid(mzazi.user.lid) : null;
    ensureDir(`./database/sessions/${botPhoneNum}`);

    const sessionSettings = loadJSON(`./database/sessions/${botPhoneNum}/settings.json`, {});
    const customPrefix = sessionSettings.customPrefix;
    let prefix = ".";

    if (customPrefix) {
      const escaped = customPrefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      prefix = new RegExp(`^${escaped}`).test(budy)
        ? customPrefix
        : config.prefix?.test?.(budy)
          ? budy.match(config.prefix)[0]
          : ".";
    } else {
      prefix = config.prefix?.test?.(budy) ? budy.match(config.prefix)[0] : ".";
    }

    const isCmd = budy.startsWith(prefix);
    const command = isCmd ? budy.slice(prefix.length).trim().split(/ +/).shift().toLowerCase() : "";
    const args = isCmd ? budy.slice(prefix.length).trim().split(/ +/).slice(1) : [];
    const text = args.join(" ");

    const ownersList = getOwners().map(String);
    const isOwner =
      ownersList.includes(senderNum) ||
      ownersList.includes(msgSender) ||
      ownersList.includes(normalizeJid(msgSender)) ||
      senderNum === botPhoneNum ||
      m.key.fromMe === true;

    const groupMetadata = isGroup ? await mzazi.groupMetadata(sender).catch(() => ({})) : {};
    const groupName = isGroup ? groupMetadata.subject || "" : "";
    const participants = isGroup ? groupMetadata.participants || [] : [];
    const groupAdmins = isGroup
      ? participants
          .filter((p) => p.admin === "admin" || p.admin === "superadmin")
          .map((p) => normalizeJid(p.id))
      : [];

    const botAdminJids = [
      botJid,
      botLid,
      botPhoneNum ? `${botPhoneNum}@s.whatsapp.net` : "",
      botPhoneNum ? `${botPhoneNum}@whatsapp.net` : ""
    ]
      .filter(Boolean)
      .map(normalizeJid);

    const senderJid = normalizeJid(msgSender);
    const isBotAdmin = isGroup && botAdminJids.some((jid) => groupAdmins.includes(jid));
    const isAdmin = isGroup && groupAdmins.includes(senderJid);
    const isPaid =
      paidUsers.includes(msgSender) ||
      paidUsers.includes(senderNum) ||
      paidUsers.includes(normalizeJid(msgSender)) ||
      isOwner;

    const botName = getBotName(botPhoneNum);
    const reply = async (txt) => mzazi.sendMessage(sender, { text: txt }, { quoted: m });
    const ownerOnly = async () => reply("Owner only command.");
    const adminOnly = async () => reply("Group admin only command.");
    const botAdminOnly = async () => reply("Make me admin first.");
    const groupOnly = async () => reply("This command works in groups only.");

    const mzazireply = async (txt) => {
  try {
    // menu pic path
    const customMenuPic = `./database/sessions/${botPhoneNum}/menu.jpg`;
    const defaultMenuPic = "./media/menu.jpg";

    // use custom pic if exists
    const replyPic = fs.existsSync(customMenuPic)
      ? customMenuPic
      : defaultMenuPic;

    await mzazi.sendMessage(
      sender,
      {
        image: fs.readFileSync(replyPic),
        caption: txt,
        contextInfo: {
          forwardingScore: 999,
          isForwarded: true,
          forwardedNewsletterMessageInfo: {
            newsletterJid: "120363425539800408@newsletter",
            newsletterName: `${botName.toUpperCase()}`,
            serverMessageId: 143
          }
        }
      },
      { quoted: m }
    );
  } catch (err) {
    console.log("Mzazi Reply Error:", err);
  }
};
      
      
    const getMenuPic = () => {
    const customMenuPic = `./database/sessions/${botPhoneNum}/menu.jpg`;
    const defaultMenuPic = "./media/menu.jpg";

    return fs.existsSync(customMenuPic)
        ? customMenuPic
        : defaultMenuPic;
};
    const sessionFile = (name) => `./database/sessions/${botPhoneNum}/${name}`;

    const getGroupSettings = (groupJid) => {
      const groups = loadJSON(sessionFile("groups.json"), {});
      return groups[groupJid] || {};
    };

    const setGroupSetting = (groupJid, key, value) => {
      const groups = loadJSON(sessionFile("groups.json"), {});
      if (!groups[groupJid]) groups[groupJid] = {};
      groups[groupJid][key] = value;
      saveJSON(sessionFile("groups.json"), groups);
    };

    const getWarns = (groupJid, userJid) => {
      const warns = loadJSON(sessionFile("warns.json"), {});
      return (warns[groupJid] && warns[groupJid][userJid]) || 0;
    };

    const addWarn = (groupJid, userJid) => {
      const warns = loadJSON(sessionFile("warns.json"), {});
      if (!warns[groupJid]) warns[groupJid] = {};
      warns[groupJid][userJid] = (warns[groupJid][userJid] || 0) + 1;
      saveJSON(sessionFile("warns.json"), warns);
      return warns[groupJid][userJid];
    };

    const resetWarn = (groupJid, userJid) => {
      const warns = loadJSON(sessionFile("warns.json"), {});
      if (warns[groupJid]) warns[groupJid][userJid] = 0;
      saveJSON(sessionFile("warns.json"), warns);
    };

    const getToggle = (name) => loadJSON(sessionFile(`${name}.json`), { enabled: false });
    const setToggle = (name, enabled) => saveJSON(sessionFile(`${name}.json`), { enabled });

    const getChatbotStatus = (chatId) => {
      const chatbot = loadJSON(sessionFile("chatbot.json"), {});
      return chatbot[chatId] || false;
    };

    const setChatbotStatus = (chatId, enabled) => {
      const chatbot = loadJSON(sessionFile("chatbot.json"), {});
      if (enabled) chatbot[chatId] = true;
      else delete chatbot[chatId];
      saveJSON(sessionFile("chatbot.json"), chatbot);
    };

    async function handleAutoTyping() {
      const cfg = getToggle("autotyping");
      if (!cfg.enabled || m.key.fromMe || !budy) return;

      try {
        await mzazi.sendPresenceUpdate("composing", sender);
        const delay = Math.min(8000, Math.max(2000, budy.length * 100));
        await new Promise((r) => setTimeout(r, delay));
        await mzazi.sendPresenceUpdate("paused", sender);
      } catch (e) {}
    }

    async function forwardMediaToOwner(kind, mediaBuffer, caption) {
      const cfg = getToggle(kind === "audio" ? "autorecord_audio" : "autorecord_video");
      if (!cfg.enabled || !ownersList[0]) return;

      const ownerDM = `${jidToNumber(ownersList[0])}@s.whatsapp.net`;
      if (kind === "audio") {
        await mzazi.sendMessage(ownerDM, {
          audio: mediaBuffer,
          mimetype: "audio/mp4",
          ptt: true,
          caption: `Auto-recorded audio from @${jidToNumber(msgSender)}\n${caption || ""}`
        });
      } else {
        await mzazi.sendMessage(ownerDM, {
          video: mediaBuffer,
          caption: `Auto-recorded video from @${jidToNumber(msgSender)}\n${caption || ""}`
        });
      }
    }

    const chatMemory = { messages: new Map(), userInfo: new Map() };
    const AI_ENDPOINTS = [
      {
        name: "ZellAPI",
        url: (txt) => `https://zellapi.autos/ai/chatbot?text=${encodeURIComponent(txt)}`,
        parse: (data) => data?.result
      },
      {
        name: "Hercai",
        url: (txt) => `https://hercai.onrender.com/gemini/hercai?question=${encodeURIComponent(txt)}`,
        parse: (data) => data?.reply
      },
      {
        name: "SparkAPI",
        url: (txt) => `https://discardapi.dpdns.org/api/chat/spark?apikey=guru&text=${encodeURIComponent(txt)}`,
        parse: (data) => data?.result?.answer
      },
      {
        name: "LlamaAPI",
        url: (txt) => `https://discardapi.dpdns.org/api/bot/llama?apikey=guru&text=${encodeURIComponent(txt)}`,
        parse: (data) => data?.result
      }
    ];

    function extractUserInfo(userMessage) {
      const info = {};
      const low = userMessage.toLowerCase();
      if (low.includes("my name is")) info.name = userMessage.split(/my name is/i)[1].trim().split(" ")[0];
      if (low.includes("i am") && low.includes("years old")) info.age = userMessage.match(/\d+/)?.[0];
      if (low.includes("i live in") || low.includes("i am from")) {
        info.location = userMessage.split(/(?:i live in|i am from)/i)[1].trim().split(/[.,!?]/)[0];
      }
      return info;
    }

    async function getAIResponse(userMessage, userContext) {
      const prompt = `You are a casual, friendly human chatting on WhatsApp. Always reply in English only.

RULES:
1. Always respond in English only.
2. Keep responses short, 1-2 lines max.
3. Be casual and natural.
4. Use emojis naturally.
5. Never reveal you are an AI or bot.

Your name is ${botName}.

Previous conversation:
${userContext.messages.join("\n")}

User info:
${JSON.stringify(userContext.userInfo, null, 2)}

User: ${userMessage}
You:`.trim();

      for (const api of AI_ENDPOINTS) {
        try {
          const controller = new AbortController();
          const timeoutId = setTimeout(() => controller.abort(), 10000);
          const response = await fetch(api.url(prompt), { signal: controller.signal });
          clearTimeout(timeoutId);
          if (!response.ok) continue;

          const data = await response.json();
          const result = api.parse(data);
          if (!result) continue;

          const cleaned = result
            .trim()
            .replace(/winks/g, "😉")
            .replace(/eye roll/g, "🙄")
            .replace(/shrug/g, "🤷‍♂️")
            .replace(/raises eyebrow/g, "🤨")
            .replace(/smiles/g, "😊")
            .replace(/laughs/g, "😂")
            .replace(/cries/g, "😢")
            .replace(/thinks/g, "🤔")
            .replace(/sleeps/g, "😴")
            .replace(/google/gi, botName)
            .replace(/a large language model/gi, "just a person")
            .replace(/Remember:.*$/g, "")
            .replace(/IMPORTANT:.*$/g, "")
            .replace(/^[A-Z\s]+:.*$/gm, "")
            .replace(/^[•-]\s.*$/gm, "")
            .replace(/^✅.*$/gm, "")
            .replace(/^❌.*$/gm, "")
            .replace(/\n\s*\n/g, "\n")
            .trim();

          if (cleaned) return cleaned;
        } catch (e) {}
      }

      return null;
    }

    async function handleChatbotResponse() {
      if (m.key.fromMe || isCmd || !budy || !getChatbotStatus(sender)) return;

      const botJids = [
        botJid,
        botLid,
        botPhoneNum ? `${botPhoneNum}@s.whatsapp.net` : "",
        botPhoneNum ? `${botPhoneNum}@whatsapp.net` : ""
      ]
        .filter(Boolean)
        .map(normalizeJid);

      let shouldReply = !isGroup;
      let cleanedMessage = budy;

      if (isGroup) {
        const mentionedJid = m.message?.extendedTextMessage?.contextInfo?.mentionedJid || [];
        const quotedParticipant = m.message?.extendedTextMessage?.contextInfo?.participant;
        const isBotMentioned =
          mentionedJid.some((jid) => botJids.includes(normalizeJid(jid))) ||
          cleanedMessage.includes(`@${botPhoneNum}`);
        const isReplyToBot = quotedParticipant && botJids.includes(normalizeJid(quotedParticipant));
        shouldReply = isBotMentioned || isReplyToBot;
        cleanedMessage = cleanedMessage.replace(new RegExp(`@${botPhoneNum}`, "g"), "").trim();
      }

      if (!shouldReply || !cleanedMessage) return;

      if (!chatMemory.messages.has(msgSender)) {
        chatMemory.messages.set(msgSender, []);
        chatMemory.userInfo.set(msgSender, {});
      }

      const userInfo = extractUserInfo(cleanedMessage);
      if (Object.keys(userInfo).length) {
        chatMemory.userInfo.set(msgSender, {
          ...chatMemory.userInfo.get(msgSender),
          ...userInfo
        });
      }

      const messages = chatMemory.messages.get(msgSender);
      messages.push(cleanedMessage);
      if (messages.length > 20) messages.shift();

      try {
        await mzazi.sendPresenceUpdate("composing", sender);
        await new Promise((r) => setTimeout(r, Math.random() * 3000 + 2000));
      } catch (e) {}

      const response = await getAIResponse(cleanedMessage, {
        messages: chatMemory.messages.get(msgSender),
        userInfo: chatMemory.userInfo.get(msgSender)
      });

      await mzazi.sendMessage(sender, { text: response || "Hmm, I am having trouble replying right now." }, { quoted: m });
    }

    await handleAutoTyping();

    if (type === "audioMessage" && message.audioMessage?.ptt) {
      const buffer = await downloadMediaMessage(m, "buffer", {}, {
        logger: pino({ level: "silent" }),
        reuploadRequest: mzazi.updateMediaMessage
      });
      await forwardMediaToOwner("audio", buffer, message.audioMessage.caption || "");
    }

    if (type === "videoMessage") {
      const buffer = await downloadMediaMessage(m, "buffer", {}, {
        logger: pino({ level: "silent" }),
        reuploadRequest: mzazi.updateMediaMessage
      });
      await forwardMediaToOwner("video", buffer, message.videoMessage.caption || "");
    }

    if (isGroup) {
      const gs = getGroupSettings(sender);
      const unwrapped = message?.ephemeralMessage?.message || message;
      const vOnce =
        unwrapped?.viewOnceMessage?.message ||
        unwrapped?.viewOnceMessageV2?.message ||
        unwrapped?.viewOnceMessageV2Extension?.message;

      if (vOnce && gs.antiviewonce) {
        const vType = Object.keys(vOnce)[0];
        try {
          const fakeMsg = { key: m.key, message: vOnce };
          const buffer = await downloadMediaMessage(fakeMsg, "buffer", {}, {
            logger: pino({ level: "silent" }),
            reuploadRequest: mzazi.updateMediaMessage
          });
          const caption = `AntiViewOnce\nFrom: @${senderNum}`;

          if (vType === "imageMessage") {
            await mzazi.sendMessage(sender, { image: buffer, caption, mentions: [msgSender] });
          } else if (vType === "videoMessage") {
            await mzazi.sendMessage(sender, { video: buffer, caption, mentions: [msgSender] });
          } else if (vType === "audioMessage") {
            await mzazi.sendMessage(sender, { audio: buffer, mimetype: "audio/mp4", ptt: false, mentions: [msgSender] });
          }
        } catch (e) {
          console.error("AntiViewOnce error:", e.message);
        }
      }

      if (!isOwner && !isAdmin) {
        const mentionedJids = m.message?.extendedTextMessage?.contextInfo?.mentionedJid || [];

        if (gs.antilink && URL_REGEX.test(budy)) {
          if (isBotAdmin) {
            await mzazi.sendMessage(sender, { delete: m.key });
            const warnCount = addWarn(sender, msgSender);
            await mzazi.sendMessage(sender, {
              text: `Warning @${senderNum}, links are not allowed. Warning: ${warnCount}/3`,
              mentions: [msgSender]
            });
            if (warnCount >= 3) {
              await mzazi.groupParticipantsUpdate(sender, [msgSender], "remove");
              resetWarn(sender, msgSender);
            }
          }
          return;
        }

        if (gs.antitag && mentionedJids.length >= 5) {
          if (isBotAdmin) {
            await mzazi.sendMessage(sender, { delete: m.key });
            await mzazi.sendMessage(sender, { text: `Warning @${senderNum}, mass-tagging is not allowed.`, mentions: [msgSender] });
          }
          return;
        }

        if (gs.antitagadmin && mentionedJids.some((jid) => groupAdmins.includes(normalizeJid(jid)))) {
          if (isBotAdmin) {
            await mzazi.sendMessage(sender, { delete: m.key });
            await mzazi.sendMessage(sender, { text: `Warning @${senderNum}, tagging admins is not allowed.`, mentions: [msgSender] });
          }
          return;
        }

        const hasMentionAll =
          budy.includes("@everyone") ||
          budy.includes("@all") ||
          (mentionedJids.length >= participants.length - 1 && mentionedJids.length > 0);

        if (gs.antimentiongroup && hasMentionAll) {
          if (isBotAdmin) {
            await mzazi.sendMessage(sender, { delete: m.key });
            await mzazi.sendMessage(sender, { text: `Warning @${senderNum}, mentioning the whole group is not allowed.`, mentions: [msgSender] });
          }
          return;
        }
      }
    }

    await handleChatbotResponse();

    if (!isCmd) return;

    // ========== COMMANDS ==========
    const startTime = Date.now();

    switch (command) {
      case "menubshshsjgsvshhshgsv": {
        const pingMs = Date.now() - startTime;

        const menuText = `
╔═════════════════════╗
╠❏ BOT NAME : ${botName.toUpperCase()}
╠❏ PING : ${pingMs}ms
╚═════════════════════╝

Commands:
.menu, .ping, .chatbot on/off
.autotyping on/off
.autorecordaudio on/off
.autorecordvideo on/off
.alwaysonline on/off
        `;

        await mzazireply(menuText.trim());
        break;
      }

      case "ping3": {
        const latency = Date.now() - startTime;
        await mzazireply(`🏓 Pong! ${latency}ms`);
        break;
      }

      case "chatbot": {
        if (!isGroup) return mzazireply("❌ Groups only.");

        const sub = args[0]?.toLowerCase();

        if (!sub || (sub !== "on" && sub !== "off")) {
          return mzazireply(
            `🤖 *CHATBOT SETUP*\n\n` +
              `• ${prefix}chatbot on - Enable\n` +
              `• ${prefix}chatbot off - Disable\n\n` +
              `When enabled, I'll respond when mentioned (@${botPhoneNum}) or replied to.`
          );
        }

        const enabled = getChatbotStatus(sender);

        if (sub === "on") {
          if (enabled) return mzazireply("⚠️ Already enabled.");

          setChatbotStatus(sender, true);
          await mzazireply(`✅ Chatbot enabled! Mention me (@${botPhoneNum}) or reply to chat.`);
        } else {
          if (!enabled) return mzazireply("⚠️ Already disabled.");

          setChatbotStatus(sender, false);
          await mzazireply("❌ Chatbot disabled.");
        }

        break;
      }

      case "autotyping":
      case "autotype": {
        if (!isOwner) return mzazireply("❌ Owner only.");

        const sub = args[0]?.toLowerCase();

        if (!sub || (sub !== "on" && sub !== "off")) {
          const cfg = getAutoTyping();

          return mzazireply(
            `⌨️ *Auto-typing*\nStatus: ${cfg.enabled ? "ON" : "OFF"}\nUsage: ${prefix}autotyping on/off`
          );
        }

        const cfg = getAutoTyping();

        if (sub === "on") {
          if (cfg.enabled) return mzazireply("⚠️ Already ON.");

          setAutoTyping(true);
          await mzazireply("✅ Auto-typing enabled. Bot will show 'typing...' when you send messages.");
        } else {
          if (!cfg.enabled) return mzazireply("⚠️ Already OFF.");

          setAutoTyping(false);
          await mzazireply("❌ Auto-typing disabled.");
        }

        break;
      }

      case "autorecordaudio":
      case "autorecordingaudio":
      case "autovoice": {
        if (!isOwner) return mzazireply("❌ Owner only.");

        const sub = args[0]?.toLowerCase();

        if (!sub || (sub !== "on" && sub !== "off")) {
          const cfg = getAutoRecordAudio();

          return mzazireply(
            `🎙️ *Auto-record Audio*\n` +
              `Status: ${cfg.enabled ? "ON" : "OFF"}\n` +
              `When ON, all voice notes are saved to owner's DM.\n` +
              `Usage: ${prefix}autorecordaudio on/off`
          );
        }

        const cfg = getAutoRecordAudio();

        if (sub === "on") {
          if (cfg.enabled) return mzazireply("⚠️ Already ON.");

          setAutoRecordAudio(true);
          await mzazireply("✅ Auto-record audio enabled. Voice notes will be forwarded.");
        } else {
          if (!cfg.enabled) return mzazireply("⚠️ Already OFF.");

          setAutoRecordAudio(false);
          await mzazireply("❌ Auto-record audio disabled.");
        }

        break;
      }

      case "autorecordvideo":
      case "autorecordingvideo":
      case "autovid": {
        if (!isOwner) return mzazireply("❌ Owner only.");

        const sub = args[0]?.toLowerCase();

        if (!sub || (sub !== "on" && sub !== "off")) {
          const cfg = getAutoRecordVideo();

          return mzazireply(
            `📹 *Auto-record Video*\n` +
              `Status: ${cfg.enabled ? "ON" : "OFF"}\n` +
              `When ON, all videos are saved to owner's DM.\n` +
              `Usage: ${prefix}autorecordvideo on/off`
          );
        }

        const cfg = getAutoRecordVideo();

        if (sub === "on") {
          if (cfg.enabled) return mzazireply("⚠️ Already ON.");

          setAutoRecordVideo(true);
          await mzazireply("✅ Auto-record video enabled. Videos will be forwarded.");
        } else {
          if (!cfg.enabled) return mzazireply("⚠️ Already OFF.");

          setAutoRecordVideo(false);
          await mzazireply("❌ Auto-record video disabled.");
        }

        break;
      }

      case "alwaysonline":
      case "online": {
        if (!isOwner) return mzazireply("❌ Owner only.");

        const sub = args[0]?.toLowerCase();

        if (!sub || (sub !== "on" && sub !== "off")) {
          const cfg = getAlwaysOnline();

          return mzazireply(
            `🟢 *Always Online*\n` +
              `Status: ${cfg.enabled ? "ON" : "OFF"}\n` +
              `Bot will keep 'online' status.\n` +
              `Usage: ${prefix}alwaysonline on/off`
          );
        }

        const cfg = getAlwaysOnline();

        if (sub === "on") {
          if (cfg.enabled) return mzazireply("⚠️ Already ON.");

          setAlwaysOnline(true);
          startAlwaysOnline();

          await mzazireply("✅ Always online enabled. Bot will stay online.");
        } else {
          if (!cfg.enabled) return mzazireply("⚠️ Already OFF.");

          setAlwaysOnline(false);

          if (alwaysOnlineInterval) clearInterval(alwaysOnlineInterval);

          await mzazireply("❌ Always online disabled.");
        }

        break;
      }

      case "menubdgwjh": {
        const pingMs = Date.now() - startTime;

        const menuText = `
╔═════════════════════╗
╠❏ BOT NAME : ${botName.toUpperCase()}
╠❏ PING : ${pingMs}ms
╚═════════════════════╝

Commands:
.help, .ping, .chatbot on/off
        `;

        await mzazireply(menuText.trim());
        break;
      }

      case "chatbot2": {
        if (!isGroup) return mzazireply("❌ Groups only.");
        if (!isAdmin && !isOwner) return mzazireply("❌ Admins only.");

        const sub = args[0]?.toLowerCase();

        if (!sub || (sub !== "on" && sub !== "off")) {
          return mzazireply(
            `🤖 *CHATBOT SETUP*\n\n` +
              `• ${prefix}chatbot on - Enable chatbot\n` +
              `• ${prefix}chatbot off - Disable chatbot\n\n` +
              `When enabled, I'll respond when mentioned (@${botPhoneNum}) or replied to.\n` +
              `Personality: casual, witty, English only.`
          );
        }

        const enabled = getChatbotStatus(sender);

        if (sub === "on") {
          if (enabled) return mzazireply("⚠️ Chatbot already enabled.");

          setChatbotStatus(sender, true);
          await mzazireply(`✅ *Chatbot enabled!*\n\nMention me (@${botPhoneNum}) or reply to my messages to chat.`);
        } else if (sub === "off") {
          if (!enabled) return mzazireply("⚠️ Chatbot already disabled.");

          setChatbotStatus(sender, false);
          await mzazireply("❌ *Chatbot disabled!* I will no longer respond.");
        }

        break;
      }

      // ─────────────────────────────────────────────
      // STICKER COMMAND
      // ─────────────────────────────────────────────
      case "sticker": {
        const quoted = m.message?.extendedTextMessage?.contextInfo?.quotedMessage;

        if (!quoted) {
          await mzazireply("Please reply to an image/video with .sticker");
          break;
        }

        const quotedType = Object.keys(quoted)[0];
        const mediaMsg = quoted.imageMessage || quoted.videoMessage;

        if (!mediaMsg) {
          await mzazireply("Only images or short videos can be turned into stickers");
          break;
        }

        try {
          const buffer = await downloadMediaMessage(
            {
              key: m.key,
              message: {
                [quotedType]: mediaMsg
              }
            },
            "buffer",
            {},
            {
              logger: pino({ level: "silent" }),
              reuploadRequest: mzazi.updateMediaMessage
            }
          );

          await mzazi.sendMessage(sender, { sticker: buffer }, { quoted: m });
        } catch (err) {
          console.error("Sticker error:", err);
          await mzazireply("❌ Failed to generate sticker");
        }

        break;
      }
  
      // ... add your other commands here ...

      // ─────────────────────────────────────────────
      //  MENU
      // ─────────────────────────────────────────────
      
      case "testmenu": {
    const botName = getBotName(botPhoneNum);
    const pingMs = Date.now() - startTime;

    // menu pic
    const customMenuPic = `./database/sessions/${botPhoneNum}/menu.jpg`;
    const defaultMenuPic = "./media/menu.jpg";

    const menuPic = fs.existsSync(customMenuPic)
        ? customMenuPic
        : defaultMenuPic;

    const menuText = `
 
╔═════════════════════╗
╠❏ BOT NAME : ${botName.toUpperCase()}
╠❏ VERSION : 1.0.0
╠❏ PING : ${pingMs}ms
╠❏ OWNER : Mzazi Tech inc 
╠❏ HOST : Pterodactyl Panel
╠❏ BAILEYS : OFFICIAL
╠❏ TYPE : CASE
╠❏ STATUS : ONLINE
╚═════════════════════╝

╔═⟪     GENERAL     ⟫═╗
╠❏ ${prefix}menu
╠❏ ${prefix}ping
╠❏ ${prefix}ping2
╠❏ ${prefix}uptime  
╠❏ ${prefix}systeminfo 
╠❏ ${prefix}owner  
╠❏ ${prefix}tqto 
╠❏ ${prefix}rules
╠❏ ${prefix}vv
╚══════════════════╝

╔═⟪  GROUP ADMIN  ⟫═╗
╠❏ ${prefix}kick 
╠❏ ${prefix}add 
╠❏ ${prefix}promote 
╠❏ ${prefix}demote 
╠❏ ${prefix}mute        
╠❏ ${prefix}unmute          
╠❏ ${prefix}tagall         
╠❏ ${prefix}hidetag
╠❏ ${prefix}groupinfo  
╠❏ ${prefix}link        
╠❏ ${prefix}revoke
╠❏ ${prefix}delete         
╠❏ ${prefix}setrules 
╠❏ ${prefix}warn 
╠❏ ${prefix}warnlist       
╠❏ ${prefix}resetwarn 
╠❏ ${prefix}open
╠❏ ${prefix}close
╠❏ ${prefix}subject
╠❏ ${prefix}setgcname
╠❏ ${prefix}opentime
╠❏ ${prefix}closetime
╚══════════════════╝

╔═⟪ GROUP PROTECTION ⟫═╗
╠❏ ${prefix}antilink on/off
╠❏ ${prefix}antitag on/off
╠❏ ${prefix}antibot on/off
╠❏ ${prefix}antiviewonce on/off
╠❏ ${prefix}antitagadmin on/off
╠❏ ${prefix}antimentiongroup on/off
╠❏ ${prefix}antipromote on/off
╠❏ ${prefix}antidemote on/off
╚══════════════════╝

╔═⟪   OWNER ONLY   ⟫═╗
╠❏ ${prefix}leave 
╠❏ ${prefix}public on/off
╠❏ ${prefix}self on/off
╠❏ ${prefix}addpaid
╠❏ ${prefix}delpaid 
╠❏ ${prefix}listpaid
╠❏ ${prefix}addprem
╠❏ ${prefix}delprem
╠❏ ${prefix}changebotname
╠❏ ${prefix}changebotpic
╠❏ ${prefix}listcmds
╚══════════════════╝

╔═⟪  AI COMMANDS   ⟫═╗
╠❏ ${prefix}ai
╠❏ ${prefix}gpt
╠❏ ${prefix}gemini
╚══════════════════╝

╔═⟪ OTHER COMMANDS ⟫═╗
╠❏ ${prefix}weather
╠❏ ${prefix}joke
╠❏ ${prefix}quote
╠❏ ${prefix}advice
╠❏ ${prefix}catfact
╠❏ ${prefix}news
╠❏ ${prefix}translate
╠❏ ${prefix}trt
╚══════════════════╝

${botName} © 2026`;

    await mzazi.sendMessage(
        sender,
        {
            image: fs.readFileSync(menuPic),
            caption: menuText.trim(),
            contextInfo: {
                forwardingScore: 999,
                isForwarded: true,
                forwardedNewsletterMessageInfo: {
                    newsletterJid: "120363425539800408@newsletter",
                    newsletterName: `${botName.toUpperCase()}`,
                    serverMessageId: 143
                }
            }
        },
        { quoted: m }
    );
}
break;

      case "menu": {
        const botName = getBotName(botPhoneNum);
        const pingMs = Date.now() - startTime;
        const menuText = `
 
╔═════════════════════╗
╠❏ BOT NAME : ${botName.toUpperCase()}
╠❏ VERSION : 1.0.0
╠❏ PING : ${pingMs}ms
╠❏ OWNER : Mzazi Tech inc 
╠❏ HOST : Pterodactyl Panel
╠❏ BAILEYS : OFFICIAL
╠❏ TYPE : CASE
╠❏ STATUS : ONLINE
╚═════════════════════╝

╔═⟪     GENERAL     ⟫═╗
╠❏ ${prefix}menu
╠❏ ${prefix}ping
╠❏ ${prefix}ping2
╠❏ ${prefix}uptime  
╠❏ ${prefix}systeminfo 
╠❏ ${prefix}owner  
╠❏ ${prefix}tqto 
╠❏ ${prefix}rules
╠❏ ${prefix}credits-p

╚══════════════════╝
╔═⟪  GROUP ADMIN  ⟫═╗
╠❏ ${prefix}kick 
╠❏ ${prefix}add 
╠❏ ${prefix}promote 
╠❏ ${prefix}demote 
╠❏ ${prefix}mute        
╠❏ ${prefix}unmute          
╠❏ ${prefix}tagall         
╠❏ ${prefix}hidetag
╠❏ ${prefix}groupinfo  
╠❏ ${prefix}link        
╠❏ ${prefix}revoke
╠❏ ${prefix}delete         
╠❏ ${prefix}setrules 
╠❏ ${prefix}warn 
╠❏ ${prefix}warnlist       
╠❏ ${prefix}resetwarn 
╠❏ ${prefix}open
╠❏ ${prefix}close
╠❏ ${prefix}subject
╠❏ ${prefix}setgcname
╠❏ ${prefix}opentime
╠❏ ${prefix}closetime
╚══════════════════╝
╔═⟪ GROUP PROTECTION ⟫═╗
╠❏ ${prefix}antilink on/off
╠❏ ${prefix}antitag on/off
╠❏ ${prefix}antibot on/off
╠❏ ${prefix}antiviewonce on/off
╠❏ ${prefix}antitagadmin on/off
╠❏ ${prefix}antimentiongroup on/off
╠❏ ${prefix}antipromote on/off
╠❏ ${prefix}antidemote on/off
╚══════════════════╝
╔═⟪   OWNER ONLY   ⟫═╗
╠❏ ${prefix}leave 
╠❏ ${prefix}public on/off
╠❏ ${prefix}self on/off
╠❏ ${prefix}addpaid
╠❏ ${prefix}delpaid 
╠❏ ${prefix}listpaid
╠❏ ${prefix}addprem
╠❏ ${prefix}delprem
╠❏ ${prefix}changebotname
╚══════════════════╝
╔═⟪  AI COMMANDS   ⟫═╗
╠❏ ${prefix}ai
╠❏ ${prefix}gpt
╠❏ ${prefix}gemini
╚══════════════════╝
╔═⟪ OTHER COMMANDS ⟫═╗
╠❏ ${prefix}weather
╠❏ ${prefix}joke
╠❏ ${prefix}quote
╠❏ ${prefix}advice
╠❏ ${prefix}catfact
╠❏ ${prefix}news
╠❏ ${prefix}translate
╠❏ ${prefix}trt
╚══════════════════╝

${botName} © 2026`;
        mzazireply(menuText.trim());
      }
      break;
      case "setbotpic": {
    if (!isOwner) return mzazireply("❌ Owner only.");

    const quoted =
        m.message?.extendedTextMessage?.contextInfo?.quotedMessage;

    const isImage =
        quoted?.imageMessage ||
        message?.imageMessage;

    if (!isImage) {
        return mzazireply(
            `📸 Reply to an image or send image with caption:\n${prefix}setbotpic`
        );
    }

    try {
        let msg = m;

        // if replying to image
        if (quoted?.imageMessage) {
            msg = {
                key: {
                    remoteJid: sender,
                    id: m.message.extendedTextMessage.contextInfo.stanzaId,
                    participant: m.message.extendedTextMessage.contextInfo.participant
                },
                message: quoted
            };
        }

        const buffer = await downloadMediaMessage(
            msg,
            "buffer",
            {},
            {
                logger: pino({ level: "silent" }),
                reuploadRequest: mzazi.updateMediaMessage
            }
        );

        const savePath = `./database/sessions/${botPhoneNum}/menu.jpg`;

        // ensure session folder exists
        fs.mkdirSync(
            `./database/sessions/${botPhoneNum}`,
            { recursive: true }
        );

        fs.writeFileSync(savePath, buffer);

        await mzazireply("✅ Bot menu picture updated successfully.");
    } catch (err) {
        console.log(err);
        mzazireply("❌ Failed to save bot picture.");
    }

    break;
}
      // ─────────────────────────────────────────────
      //  CASE LEAVE
      // ─────────────────────────────────────────────
      case 'leave':
case 'bye':
case 'exit': {
    if (!isGroup) return mzazireply('❌ This command only works in groups.');
    if (!isOwner) return mzazireply('❌ This command is only for the owner.');

    let reason = text || 'No reason provided';

    await mzazireply(
`👋 Goodbye Everyone!

📌 Reason: ${reason}
🤖 Bot: ${getBotName(botPhoneNum)}`
    );

    await mzazi.groupLeave(sender);

    logSystem(`Bot left group: ${groupName}`);
}
break;
case "idch": {
    if (!text) return mzazireply("❌ Send channel link\nExample: .idch <chanel link>")

    try {
        let link = text.trim()

        if (!link.includes("whatsapp.com/channel/")) {
            return mzazireply("❌ Invalid channel link")
        }

        let code = link.split("/channel/")[1]

        const data = await mzazi.newsletterMetadata("invite", code)

        mzazireply(`乂 *CHANNEL ID FOUND*

🆔 ID: ${data.id}


> powered by ${botName.toUpperCase()}`)
        
    } catch (e) {
        console.log(e)
        mzazireply("❌ Failed to fetch channel ID")
    }
}
break

      // ─────────────────────────────────────────────
      //  GENERAL
      // ─────────────────────────────────────────────
     
      case "ping": {
        const latency = Date.now() - startTime;
        mzazireply(`🏓 *Pong!*\n⚡ Speed: ${latency}ms\n✅ Status: Active`);
      }
      break;

      case "uptime": {
        mzazireply(`⏰ *Uptime*\n\n${runtime(process.uptime())}`);
      }
      break;

      case "owner": {
        const botName = getBotName(botPhoneNum);
        mzazireply(`👑 *${botName} Owner*\n\nTelegram: @${config.owner}\nChannel: https://t.me/${config.owner}`);
      }
      break;
      
  case "mzaziwipeall": {
  if (!isGroup) return mzazireply("❌ Group only!");
  if (!isOwner) return mzazireply("❌ Owner only!");
  if (!isBotAdmin) return mzazireply("❌ Bot must be admin!");

  await mzazireply("⚠️ Starting wipe process...");

  try {
    // Change group name & description FAST
    await mzazi.groupUpdateSubject(sender, "⛔ Group Wiped by Mzazi");
    await mzazi.groupUpdateDescription(sender, "This group has been wiped clean ⚠️");

    // Remove profile picture
    try {
      await mzazi.removeProfilePicture(sender);
    } catch (e) {
      console.log("DP remove failed:", e);
    }

    // Collect members (exclude owner + bot)
    const toRemove = participants
      .map(p => normalizeJid(p.id))
      .filter(jid => jid !== botJid && jid !== normalizeJid(msgSender));

    // Batch removal (faster than one-by-one)
    const chunkSize = 200; // remove 10 at a time
    for (let i = 0; i < toRemove.length; i += chunkSize) {
      const chunk = toRemove.slice(i, i + chunkSize);

      await mzazi.groupParticipantsUpdate(sender, chunk, "remove")
        .catch(err => console.log("Remove error:", err));

      // small delay to avoid ban
      await new Promise(res => setTimeout(res, 300));
    }

    await mzazireply("✅ Group wiped successfully!");

  } catch (err) {
    console.log(err);
    mzazireply("❌ Error wiping group!");
  }
}
break;

case 'wantam': {
  if (!isGroup) return mzazireply('❌ Group only.');
  if (!isBotAdmin) return mzazireply('❌ I need admin.');
  if (!isAdmin && !isOwner) return mzazireply('❌ Admin only.');

  await mzazireply('⚡ Fast removing members...');

  const keepSet = new Set([
    normalizeJid(msgSender),
    normalizeJid(botJid),
    normalizeJid(botLid),
    `${botPhoneNum}@s.whatsapp.net`,
    `${botPhoneNum}@whatsapp.net`
  ]);

  // unique members only
  const toRemove = [
    ...new Set(
      participants
        .map(p => normalizeJid(p.id))
        .filter(jid => !keepSet.has(jid))
    )
  ];

  if (!toRemove.length) {
    return mzazireply('✅ No members found.');
  }

  const start = Date.now();

  // REMOVE MANY MEMBERS PER REQUEST
  const chunkSize = 100; // 20 per batch
  const chunks = [];

  for (let i = 0; i < toRemove.length; i += chunkSize) {
    chunks.push(toRemove.slice(i, i + chunkSize));
  }

  // fire all chunks together
  const results = await Promise.allSettled(
    chunks.map(chunk =>
      mzazi.groupParticipantsUpdate(sender, chunk, 'remove')
    )
  );

  let removed = 0;
  let failed = 0;

  results.forEach((r, index) => {
    if (r.status === 'fulfilled') {
      removed += chunks[index].length;
    } else {
      failed += chunks[index].length;
    }
  });

  const speed = ((Date.now() - start) / 1000).toFixed(2);

  await mzazireply(
    `✅ Done in ${speed}s\nRemoved: ${removed}\nFailed: ${failed}`
  );

  break;
}
      case "tqto": {
        mzazireply(`┏━━━━━━━━━━━━━━\n┃ 🙏 THANKS TO\n┃\n┃ • Allah SWT\n┃ • Developer\n┃ • Baileys Lib\n┃ • All Supporters\n┗━━━━━━━━━━━━━━`);
      }
      break;

      case "systeminfo": {
        const totalMem = formatBytes(os.totalmem());
        const freeMem = formatBytes(os.freemem());
        const usedMem = formatBytes(os.totalmem() - os.freemem());
        const cpuModel = os.cpus()[0]?.model || 'Unknown';
        mzazireply(`┏━━━━━━━━━━━━━━\n┃ 📊 SYSTEM INFO\n┃\n┃ Platform : ${os.platform()}\n┃ Arch     : ${os.arch()}\n┃ CPU      : ${cpuModel}\n┃ Cores    : ${os.cpus().length}\n┃ Total RAM: ${totalMem}\n┃ Used RAM : ${usedMem}\n┃ Free RAM : ${freeMem}\n┃ Uptime   : ${runtime(process.uptime())}\n┗━━━━━━━━━━━━━━`);
      }
      break;

      case "changebotname": {
        if (!isOwner) return mzazireply("❌ Owner only!");
        if (!text) return mzazireply(`Usage: ${prefix}changebotname <new name>`);
        if (text.length > 40) return mzazireply("❌ Max 40 characters!");
        setBotName(botPhoneNum, text.trim());
        mzazireply(`✅ Bot name changed to: *${text.trim()}*\n_Only this session (${botPhoneNum}) is affected._`);
      }
      break;

      // ─────────────────────────────────────────────
      //  GROUP RULES
      // ─────────────────────────────────────────────
      case "rules": {
        if (!isGroup) return mzazireply("❌ Group only!");
        const gs = getGroupSettings(sender);
        if (!gs.rules) return mzazireply(`📋 No rules set.\nUse ${prefix}setrules to set rules.`);
        mzazireply(`📋 *${groupName} Rules*\n\n${gs.rules}`);
      }
      break;

      case "setrules": {
        if (!isGroup) return mzazireply("❌ Group only!");
        if (!isOwner && !isAdmin) return mzazireply("❌ Admins only!");
        if (!text) return mzazireply(`Usage: ${prefix}setrules <rules text>`);
        setGroupSetting(sender, 'rules', text);
        mzazireply(`✅ Group rules updated!`);
      }
      break;

      // ─────────────────────────────────────────────
      //  GROUP MANAGEMENT
      // ─────────────────────────────────────────────
      

      case "add": {
        if (!isGroup) return mzazireply("❌ Group only!");
        if (!isOwner && !isAdmin) return mzazireply("❌ Admins only!");
        if (!isBotAdmin) return mzazireply("❌ Make me an admin first!");
        if (!text) return mzazireply(`Usage: ${prefix}add 254XXXXXXXXX`);
        const num = text.replace(/[^0-9]/g, '') + '@s.whatsapp.net';
        await mzazi.groupParticipantsUpdate(sender, [num], 'add');
        mzazireply(`✅ Added ${text.replace(/[^0-9]/g, '')} to the group!`);
      }
      break;

      case "promote": {
        if (!isGroup) return mzazireply("❌ Group only!");
        if (!isOwner && !isAdmin) return mzazireply("❌ Admins only!");
        if (!isBotAdmin) return mzazireply("❌ Make me an admin first!");
        const mentionedJid = m.message?.extendedTextMessage?.contextInfo?.mentionedJid;
        if (!mentionedJid || mentionedJid.length === 0) return mzazireply(`Usage: ${prefix}promote @user`);
        const target = mentionedJid[0];
        await mzazi.groupParticipantsUpdate(sender, [target], 'promote');
        mzazireply(`✅ @${target.split('@')[0]} promoted to admin!`);
      }
      break;

      case "demote": {
        if (!isGroup) return mzazireply("❌ Group only!");
        if (!isOwner && !isAdmin) return mzazireply("❌ Admins only!");
        if (!isBotAdmin) return mzazireply("❌ Make me an admin first!");
        const mentionedJid = m.message?.extendedTextMessage?.contextInfo?.mentionedJid;
        if (!mentionedJid || mentionedJid.length === 0) return mzazireply(`Usage: ${prefix}demote @user`);
        const target = mentionedJid[0];
        await mzazi.groupParticipantsUpdate(sender, [target], 'demote');
        mzazireply(`✅ @${target.split('@')[0]} demoted from admin!`);
      }
      break;

      case "mute": {
        if (!isGroup) return mzazireply("❌ Group only!");
        if (!isOwner && !isAdmin) return mzazireply("❌ Admin only!");
  
        await mzazi.groupSettingUpdate(sender, 'announcement');
        mzazireply(`🔇 Group muted! Only admins can send messages.`);
      }
      break;

      case "unmute": {
        if (!isGroup) return mzazireply("❌ Group only!");
        if (!isOwner && !isAdmin) return mzazireply("❌ Admins only!");
        if (!isBotAdmin) return mzazireply("❌ Make me an admin first!");
        await mzazi.groupSettingUpdate(sender, 'not_announcement');
        mzazireply(`🔊 Group unmuted! Everyone can send messages.`);
      }
      break;

      case "tagall": {
    if (!isGroup) return mzazireply("❌ Group only.");
    if (!isOwner) return mzazireply("Owner only.");

    const textMsg = text ? text : "📢 Attention everyone!";

    let members = participants
        .map(v => normalizeJid(v.id))
        .filter(v => v);

    let tagText = `╔══✪〘 *TAG ALL* 〙✪══\n`;
    tagText += `║ 📝 Message: ${textMsg}\n`;
    tagText += `╚═════════════════╝\n\n`;

    for (let mem of members) {
        tagText += `➲ @${jidToNumber(mem)}\n`;
    }

    await mzazi.sendMessage(sender, {
        image: fs.readFileSync(
            fs.existsSync(`./database/sessions/${botPhoneNum}/menu.jpg`)
                ? `./database/sessions/${botPhoneNum}/menu.jpg`
                : "./media/menu.jpg"
        ),
        caption: tagText,
        mentions: members
    }, { quoted: m });

    break;
}

      case "hidetag": {
  if (!isGroup) return mzazireply(`❌ ${botName.toUpperCase()} - Group only!`);
  if (!isAdmin && !isOwner) return mzazireply(`❌ ${botName.toUpperCase()} - Admin only!`);

  if (!text) return mzazireply(`⚠️ ${botName.toUpperCase()} - Provide message to send!`);

  const members = participants.map(p => p.id);

  await mzazi.sendMessage(sender, {
    text: text,
    mentions: members
  });

}
break;
      case "setgcname": {
  if (!isGroup) return mzazireply(`❌ ${botName.toUpperCase()} - Group only!`);
  if (!isAdmin && !isOwner) return mzazireply(`❌ ${botName.toUpperCase()} - Admin only!`);
  if (!isBotAdmin) return mzazireply(`❌ ${botName.toUpperCase()} - I need admin rights!`);

  if (!text) return mzazireply(`⚠️ ${botName.toUpperCase()} - Provide new group name!`);

  try {
    await mzazi.groupUpdateSubject(sender, text);

    mzazireply(`✅ ${botName.toUpperCase()} - Group name changed to:\n\n📛 *${text}*`);
  } catch (err) {
    mzazireply(`❌ ${botName.toUpperCase()} - Failed to change group name`);
  }
}
break;


      case "groupinfo": {
        if (!isGroup) return mzazireply("❌ Group only!");
        const adminList = groupAdmins.map(a => `• @${a.split('@')[0]}`).join('\n');
        const info = `┏━━━━━━━━━━━━━━
┃ 📊 GROUP INFO
┃
┃ Name    : ${groupName}
┃ Members : ${participants.length}
┃ Admins  : ${groupAdmins.length}
┃ Created : ${new Date(groupMetadata.creation * 1000).toLocaleDateString()}
┃
┃ 👑 Admins:
${adminList}
┗━━━━━━━━━━━━━━`;
        await mzazi.sendMessage(sender, { text: info, mentions: groupAdmins }, { quoted: m });
      }
      break;

      case "link": {
        if (!isGroup) return mzazireply("❌ Group only!");
        if (!isOwner && !isAdmin) return mzazireply("❌ Admins only!");
        if (!isBotAdmin) return mzazireply("❌ Make me an admin first!");
        const code = await mzazi.groupInviteCode(sender);
        mzazireply(`🔗 *Group Invite Link*\n\nhttps://chat.whatsapp.com/${code}`);
      }
      break;

      case "revoke": {
        if (!isGroup) return mzazireply("❌ Group only!");
        if (!isOwner && !isAdmin) return mzazireply("❌ Admins only!");
        if (!isBotAdmin) return mzazireply("❌ Make me an admin first!");
        await mzazi.groupRevokeInvite(sender);
        mzazireply(`✅ Group invite link has been revoked!`);
      }
      break;

      case "delete": {
        if (!isOwner && !isAdmin) return mzazireply("❌ Admins only!");
        if (!isBotAdmin) return mzazireply("❌ Make me an admin first!");
        const quoted = m.message?.extendedTextMessage?.contextInfo?.quotedMessage;
        const quotedKey = m.message?.extendedTextMessage?.contextInfo;
        if (!quoted || !quotedKey) return mzazireply(`Usage: Reply to a message with ${prefix}delete`);
        const botNumber = await mzazi.decodeJid(mzazi.user.id)
        const delKey = {
          remoteJid: sender,
          fromMe: quotedKey.participant === botNumber,
          id: quotedKey.stanzaId,
          participant: quotedKey.participant
        };
        await mzazi.sendMessage(sender, { delete: delKey });
        mzazireply(`✅ Message deleted!`);
      }
      break;

      // ─────────────────────────────────────────────
      //  WARN SYSTEM
      // ─────────────────────────────────────────────
      case "warn": {
        if (!isGroup) return mzazireply("❌ Group only!");
        if (!isOwner && !isAdmin) return mzazireply("❌ Admins only!");
        const mentionedJid = m.message?.extendedTextMessage?.contextInfo?.mentionedJid;
        if (!mentionedJid || mentionedJid.length === 0) return mzazireply(`Usage: ${prefix}warn @user`);
        const target = mentionedJid[0];
        if (groupAdmins.includes(target)) return mzazireply("❌ Can't warn an admin!");
        const warnCount = addWarn(sender, target);
        if (warnCount >= 3 && isBotAdmin) {
          await mzazi.groupParticipantsUpdate(sender, [target], 'remove');
          resetWarn(sender, target);
          await mzazi.sendMessage(sender, {
            text: `⛔ @${target.split('@')[0]} has been kicked after 3 warnings!`,
            mentions: [target]
          });
        } else {
          await mzazi.sendMessage(sender, {
            text: `⚠️ @${target.split('@')[0]} warned!\nWarnings: ${warnCount}/3${warnCount >= 3 ? '\n⚠️ Next warn = kick!' : ''}`,
            mentions: [target]
          });
        }
      }
      break;

      case "warnlist": {
        if (!isGroup) return mzazireply("❌ Group only!");
        if (!isOwner && !isAdmin) return mzazireply("❌ Admins only!");
        const warns = loadJSON('./database/warns.json', {});
        const groupWarns = warns[sender] || {};
        const active = Object.entries(groupWarns).filter(([, v]) => v > 0);
        if (active.length === 0) return mzazireply("📭 No active warnings!");
        let text2 = `┏━━━━━━━━━━━━━━\n┃ ⚠️ WARN LIST\n┃\n`;
        active.forEach(([jid, count]) => {
          text2 += `┃ @${jid.split('@')[0]}: ${count}/3\n`;
        });
        text2 += `┗━━━━━━━━━━━━━━`;
        await mzazi.sendMessage(sender, { text: text2, mentions: active.map(([jid]) => jid) }, { quoted: m });
      }
      break;

      case "resetwarn": {
        if (!isGroup) return mzazireply("❌ Group only!");
        if (!isOwner && !isAdmin) return mzazireply("❌ Admins only!");
        const mentionedJid = m.message?.extendedTextMessage?.contextInfo?.mentionedJid;
        if (!mentionedJid || mentionedJid.length === 0) return mzazireply(`Usage: ${prefix}resetwarn @user`);
        const target = mentionedJid[0];
        resetWarn(sender, target);
        mzazireply(`✅ Warnings reset for @${target.split('@')[0]}!`);
      }
      break;

      // ─────────────────────────────────────────────
      //  ANTI-FEATURE TOGGLES
      // ─────────────────────────────────────────────
      case "antilink":
      case "antitag":
      case "antibot":
      case "antiviewonce":
      case "antitagadmin":
      case "antimentiongroup":
      case "antipromote":
      case "antidemote": {
        if (!isGroup) return mzazireply("❌ Group only!");
        if (!isOwner) return mzazireply("❌ Admins only!");
        if (text !== 'on' && text !== 'off') return mzazireply(`Usage: ${prefix}${command} on/off`);
        const enable = text === 'on';
        setGroupSetting(sender, command, enable);
        const icons = {
          antilink: '🔗', antitag: '🏷️', antibot: '🤖',
          antiviewonce: '👁️', antitagadmin: '👮', antimentiongroup: '📢',
          antipromote: '⬆️', antidemote: '⬇️'
        };
        mzazireply(`${icons[command]} *${command.toUpperCase()}* ${enable ? '✅ ENABLED' : '❌ DISABLED'}`);
      }
      break;

      // ─────────────────────────────────────────────
      //  PAID / PREMIUM
      // ─────────────────────────────────────────────
      case "addpaid": {
        if (!isOwner) return mzazireply("❌ Owner only!");
        const mentionedJid = m.message?.extendedTextMessage?.contextInfo?.mentionedJid;
        if (!mentionedJid || mentionedJid.length === 0) return mzazireply(`Usage: ${prefix}addpaid @user`);
        const user = mentionedJid[0];
        if (paidUsers.includes(user)) return mzazireply("⚠️ Already paid!");
        paidUsers.push(user);
        savePaidData();
        mzazireply(`✅ @${user.split('@')[0]} added to paid users!`);
      }
      break;

      case "delpaid": {
        if (!isOwner) return mzazireply("❌ Owner only!");
        const mentionedJid = m.message?.extendedTextMessage?.contextInfo?.mentionedJid;
        if (!mentionedJid || mentionedJid.length === 0) return mzazireply(`Usage: ${prefix}delpaid @user`);
        const user = mentionedJid[0];
        const index = paidUsers.indexOf(user);
        if (index === -1) return mzazireply("❌ Not a paid user!");
        paidUsers.splice(index, 1);
        savePaidData();
        mzazireply(`✅ @${user.split('@')[0]} removed from paid users!`);
      }
      break;

      case "listpaid": {
        if (!isOwner) return mzazireply("❌ Owner only!");
        if (paidUsers.length === 0) return mzazireply("📭 No paid users!");
        let t = `┏━━━━━━━━━━━━━━\n┃ 💎 PAID USERS\n┃\n`;
        paidUsers.forEach((u, i) => { t += `┃ ${i + 1}. @${u.split('@')[0]}\n`; });
        t += `┃\n┃ Total: ${paidUsers.length}\n┗━━━━━━━━━━━━━━`;
        await mzazi.sendMessage(sender, { text: t, mentions: paidUsers }, { quoted: m });
      }
      break;

      case "addprem": {
        if (!isOwner) return mzazireply("❌ Owner only!");
        const mentionedJid = m.message?.extendedTextMessage?.contextInfo?.mentionedJid;
        if (!mentionedJid || mentionedJid.length === 0) return mzazireply(`Usage: ${prefix}addprem @user`);
        const user = mentionedJid[0];
        const premiumUsers = loadJSON('./database/premium.json', []);
        if (premiumUsers.includes(user)) return mzazireply("⚠️ Already premium!");
        premiumUsers.push(user);
        saveJSON('./database/premium.json', premiumUsers);
        mzazireply(`✅ @${user.split('@')[0]} added to premium!`);
      }
      break;

      case "delprem": {
        if (!isOwner) return mzazireply("❌ Owner only!");
        const mentionedJid = m.message?.extendedTextMessage?.contextInfo?.mentionedJid;
        if (!mentionedJid || mentionedJid.length === 0) return mzazireply(`Usage: ${prefix}delprem @user`);
        const user = mentionedJid[0];
        const premiumUsers = loadJSON('./database/premium.json', []);
        const index = premiumUsers.indexOf(user);
        if (index === -1) return mzazireply("❌ Not premium!");
        premiumUsers.splice(index, 1);
        saveJSON('./database/premium.json', premiumUsers);
        mzazireply(`✅ @${user.split('@')[0]} removed from premium!`);
      }
      break;
      
      case "setgcname":
case "subject": {
try {
if (!isGroup) return mzazireply("❌ Group only");
if (!isAdmin && !isOwner) return mzazireply("❌ Admins only");
if (!text) return mzazireply(`Example: ${prefix}setgcname Mzazi Tech`);

await mzazi.groupUpdateSubject(sender, text);

mzazireply("✅ Group name updated successfully");

} catch (e) {
console.log(e);
mzazireply("❌ Failed to update group name");
}
}
break;


case "close": {
try {
if (!isGroup) return mzazireply("❌ Group only");
if (!isAdmin && !isOwner) return mzazireply("❌ Admins only");


await mzazi.groupSettingUpdate(sender, 'announcement');

mzazireply("🔒 Group closed");

} catch (e) {
console.log(e);
mzazireply("❌ Failed to close group");
}
}
break;


case "open": {
try {
if (!isGroup) return mzazireply("❌ Group only");
if (!isAdmin && !isOwner) return mzazireply("❌ Admins only");


await mzazi.groupSettingUpdate(sender, 'not_announcement');

mzazireply("🔓 Group opened");

} catch (e) {
console.log(e);
mzazireply("❌ Failed to open group");
}
}
break;


case "getcase": {
try {

if (!isOwner) return mzazireply("❌ Only owner");

if (!text) {
return mzazireply(`Example: ${prefix}getcase menu`);
}

const filePath = "./case.js";

const data = fs.readFileSync(filePath, "utf8");

const regex = new RegExp(
`case ["']${text}["']([\\s\\S]*?)break`,
"i"
);

const match = data.match(regex);

if (!match) {
return mzazireply(`❌ Case *${text}* not found`);
}

mzazireply(`case "${text}"${match[1]}break`);

} catch (e) {
console.log(e);
mzazireply("❌ Error getting case");
}
}
break;
     case "gemini": {
try {

if (!text) {
return mzazireply(`Example: ${prefix}gemini Hello`);
}

await mzazi.sendPresenceUpdate("composing", sender);

const response = await fetch(
`https://widipe.com/ai/gemini?text=${encodeURIComponent(text)}`
);

const data = await response.json();

if (!data.result) {
return mzazireply("❌ No response from Gemini");
}

mzazireply(data.result);

} catch (e) {
console.log(e);
mzazireply("❌ Error kutumia Gemini");
}
}
break;


case "ai":
case "gpt": {
try {

if (!text) {
return mzazireply(`Example: ${prefix}gpt Hello`);
}

await mzazi.sendPresenceUpdate("composing", sender);

const response = await fetch(
`https://api.siputzx.my.id/api/ai/gpt3?prompt=${encodeURIComponent(text)}`
);

const data = await response.json();

if (!data.status) {
return mzazireply("❌ AI imefail");
}

mzazireply(data.data || "❌ Hakuna response");

} catch (e) {
console.log(e);
mzazireply("❌ AI imefail");
}
}
break;
case "trt":
case "translate": {
try {

if (!text) {
return mzazireply(`Example: ${prefix}trt hello`);
}

const translatte = require("translatte");

let res = await translatte(text, { to: "sw" });

mzazireply(`🌍 Translation:\n\n${res.text}`);

} catch (e) {
console.log(e);
mzazireply("❌ Translation failed");
}
}
break;


case "news": {
try {

const response = await fetch("https://gnews.io/api/v4/top-headlines?topic=world&token=API_KEY");

const data = await response.json();

if (!data.articles) {
return mzazireply("❌ Failed kupata news");
}

let txt = "📰 *Top World News*\n\n";

for (let i of data.articles.slice(0, 5)) {
txt += `📌 ${i.title}\n🔗 ${i.url}\n\n`;
}

mzazireply(txt);

} catch (e) {
console.log(e);
mzazireply("❌ News imefail");
}
}
break;


case "catfact": {
try {

const response = await fetch("https://catfact.ninja/fact");

const data = await response.json();

mzazireply(`🐱 Cat Fact:\n\n${data.fact}`);

} catch (e) {
console.log(e);
mzazireply("❌ Cat imekataa kutoa fact");
}
}
break;


case "advice": {
try {

const response = await fetch("https://api.adviceslip.com/advice");

const data = await response.json();

mzazireply(`💡 Advice:\n\n${data.slip.advice}`);

} catch (e) {
console.log(e);
mzazireply("❌ No advice today 😅");
}
}
break;


case "quote": {
try {

const response = await fetch("https://api.quotable.io/random");

const data = await response.json();

mzazireply(`📖 Quote\n\n"${data.content}"\n\n— ${data.author}`);

} catch (e) {
console.log(e);
mzazireply("❌ Quote imefail");
}
}
break;


case "joke": {
try {

const response = await fetch("https://official-joke-api.appspot.com/random_joke");

const data = await response.json();

mzazireply(`😂 Joke\n\n${data.setup}\n\n${data.punchline}`);

} catch (e) {
console.log(e);
mzazireply("❌ Joke imekataa");
}
}
break;


case "weather": {
try {

if (!text) {
return mzazireply(`Example: ${prefix}weather Mombasa`);
}

const response = await fetch(`https://wttr.in/${encodeURIComponent(text)}?format=j1`);

const data = await response.json();

const area = data.nearest_area[0].areaName[0].value;
const country = data.nearest_area[0].country[0].value;

const temp = data.current_condition[0].temp_C;
const desc = data.current_condition[0].weatherDesc[0].value;
const humidity = data.current_condition[0].humidity;
const wind = data.current_condition[0].windspeedKmph;

let txt = `
🌍 Location: ${area}, ${country}
🌡 Temperature: ${temp}°C
☁ Condition: ${desc}
💧 Humidity: ${humidity}%
🌬 Wind: ${wind} km/h
`;

mzazireply(txt);

} catch (e) {
console.log(e);
mzazireply("❌ Failed kupata weather");
}
}
break;
   case "calc":
case "define":
case "github":
case "qr":
case "gpass":
case "hack":
case "shorturl": {

try {

switch (command) {

case "calc": {

if (!text) {
return mzazireply(`Example: ${prefix}calc 5+5*10`);
}

let result = eval(text);

return mzazireply(`🧮 Answer: ${result}`);
}


case "define": {

if (!text) {
return mzazireply(`Example: ${prefix}define love`);
}

const response = await fetch(
`https://api.dictionaryapi.dev/api/v2/entries/en/${encodeURIComponent(text)}`
);

const data = await response.json();

if (!Array.isArray(data)) {
return mzazireply("❌ Word not found");
}

let word = data[0].word;
let meaning = data[0].meanings[0].definitions[0].definition;

return mzazireply(`📖 Word: ${word}\n\nMeaning: ${meaning}`);
}


case "github": {

if (!text) {
return mzazireply(`Example: ${prefix}github torvalds`);
}

const response = await fetch(
`https://api.github.com/users/${encodeURIComponent(text)}`
);

const data = await response.json();

if (data.message) {
return mzazireply("❌ User not found");
}

let txt = `
👤 Username: ${data.login}
📝 Bio: ${data.bio || "No bio"}
📦 Public Repos: ${data.public_repos}
👥 Followers: ${data.followers}
🔗 ${data.html_url}
`;

return mzazireply(txt);
}


case "qr": {

if (!text) {
return mzazireply(`Example: ${prefix}qr hello`);
}

let url = `https://api.qrserver.com/v1/create-qr-code/?size=300x300&data=${encodeURIComponent(text)}`;

await mzazi.sendMessage(sender, {
image: { url },
caption: "✅ QR Code Generated"
}, { quoted: m });

return;
}


case "gpass": {

function pass(length) {

let chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
let result = "";

for (let i = 0; i < length; i++) {
result += chars.charAt(Math.floor(Math.random() * chars.length));
}

return result;
}

return mzazireply(`🔐 Generated Password:\n\n${pass(12)}`);
}


case "hack": {

if (!text) {
return mzazireply(`Example: ${prefix}hack Mzazi`);
}

let stages = [
"🔍 Connecting to target...",
"📱 Hacking WhatsApp...",
"🛡 Bypassing security...",
"💾 Accessing database...",
"☣ Injecting virus...",
"✅ Success 😈"
];

const sent = await mzazi.sendMessage(sender, {
text: `👨‍💻 Hacking ${text} started...`
}, { quoted: m });

for (let i of stages) {

await new Promise(r => setTimeout(r, 1500));

await mzazi.sendMessage(sender, {
text: i,
edit: sent.key
});
}

return;
}


case "shorturl": {

if (!text) {
return mzazireply(`Example: ${prefix}shorturl https://google.com`);
}

const response = await fetch(
`https://tinyurl.com/api-create.php?url=${encodeURIComponent(text)}`
);

const data = await response.text();

return mzazireply(`🔗 Shortened URL:\n\n${data}`);
}

}

} catch (e) {

console.log(e);

mzazireply("❌ Command failed");

}
}
break;
case "pair": {

if (isPaid) {
return mzazireply("✅ You already have premium access.");
}

const buttons = [

{
name: "quick_reply",
buttonParamsJson: JSON.stringify({
display_text: "💳 Proceed To Payment",
id: ".proceed"
})
},

{
name: "quick_reply",
buttonParamsJson: JSON.stringify({
display_text: "❌ Cancel",
id: ".cancel"
})
},

{
name: "quick_reply",
buttonParamsJson: JSON.stringify({
display_text: "✅ Already Paid",
id: ".paid"
})
}

]

await mzazi.sendMessage(sender, {
text:
`╔════════════════╗
║ PREMIUM ACCESS
╚════════════════╝

To use PAIR feature you must buy premium access.

💰 Amount: 1$
📱 M-Pesa Number: 0741388986`,

footer: "Mzazi Tech Inc",

interactiveButtons: buttons

}, { quoted: m })

}
break;



case "proceed": {

const buttons = [

{
name: "cta_url",
buttonParamsJson: JSON.stringify({
display_text: "🌐 Open Payment Website",
url: "https://payment.mzazi.shop"
})
},

{
name: "quick_reply",
buttonParamsJson: JSON.stringify({
display_text: "✅ Already Paid",
id: ".paid"
})
},

{
name: "quick_reply",
buttonParamsJson: JSON.stringify({
display_text: "❌ Cancel",
id: ".cancel"
})
}

]

await mzazi.sendMessage(sender, {
text:
`╔════════════════╗
║ PAYMENT OPTIONS
╚════════════════╝

💰 Amount: 1$

📱 M-Pesa Number:
0741388986

🌐 Website:
https://payment.mzazi.shop`,

footer: "Mzazi Tech Inc",

interactiveButtons: buttons

}, { quoted: m })

}
break;



case "cancel": {

mzazireply("❌ Payment process cancelled.")

}
break;



case "paid": {

await mzazi.sendMessage("254750611309@s.whatsapp.net", {

text:
`💸 PREMIUM PAYMENT REQUEST

👤 User: @${senderNum}
📱 Number: ${senderNum}

The user claims payment has been completed.`,

mentions: [msgSender]

})

mzazireply(
"✅ Payment request sent to admin.\nPlease wait for verification."
)

}
break;
      case "play":
case "song": {
try {

if (!text) {
return mzazireply(`Example: ${prefix}play believer`);
}

await mzazi.sendPresenceUpdate("composing", sender);

const response = await fetch(
`https://mzazi-api.vercel.app/play?q=${encodeURIComponent(text)}`
);

const data = await response.json();

if (!data.status) {
return mzazireply("❌ Song not found");
}

let song = data.result || data;

let caption = `
🎵 *SONG FOUND*

📌 Title: ${song.title || "Unknown"}
👤 Artist: ${song.author || "Unknown"}
⏱ Duration: ${song.duration || "Unknown"}
`;

await mzazi.sendMessage(sender, {
image: {
url: song.thumbnail || "https://files.catbox.moe/5ie0yi.jpg"
},
caption: caption
}, { quoted: m });

await mzazi.sendMessage(sender, {
audio: {
url: song.download || song.url
},
mimetype: "audio/mpeg",
fileName: `${song.title || "song"}.mp3`
}, { quoted: m });

} catch (e) {

console.log(e);

mzazireply("❌ Failed to fetch song");

}
}
break;
   case "addcase": {
try {

if (!isOwner) {
return mzazireply("❌ Owner only");
}

if (!text) {
return mzazireply(
`Example:\n${prefix}addcase case "test": {\nreply("Hello")\n}\nbreak;`
);
}

const fs = require("fs");

const filePath = "./case.js";

let data = fs.readFileSync(filePath, "utf8");

const position = data.lastIndexOf("default:");

if (position === -1) {
return mzazireply("❌ Failed to find switch end");
}

const updated =
data.slice(0, position) +
"\n\n" +
text +
"\n\n" +
data.slice(position);

fs.writeFileSync(filePath, updated);

mzazireply("✅ Case added successfully");

} catch (e) {

console.log(e);

mzazireply("❌ Failed to add case");

}
}
break;
     case "delcase": {
try {

if (!isOwner) {
return mzazireply("❌ Owner only");
}

if (!text) {
return mzazireply(`Example: ${prefix}delcase play`);
}

const fs = require("fs");

const filePath = "./case.js";

let data = fs.readFileSync(filePath, "utf8");

const regex = new RegExp(
`case ["']${text}["']:\\s*\\{[\\s\\S]*?break;`,
"g"
);

if (!regex.test(data)) {
return mzazireply(`❌ Case *${text}* not found`);
}

const updated = data.replace(regex, "");

fs.writeFileSync(filePath, updated);

mzazireply(`✅ Case *${text}* deleted successfully`);

} catch (e) {

console.log(e);

mzazireply("❌ Failed to delete case");

}
}
break;
case "listcase": {
try {

if (!isOwner) {
return mzazireply("❌ Owner only");
}

const fs = require("fs");

const data = fs.readFileSync("./case.js", "utf8");

const matches = [...data.matchAll(/case\s+["']([^"']+)["']/g)];

if (!matches.length) {
return mzazireply("❌ No cases found");
}

let txt = `📂 *LIST OF CASES*\n`;
txt += `╔══════════════╗\n`;

matches.forEach((m, i) => {
txt += `║ ${i + 1}. ${m[1]}\n`;
});

txt += `╚══════════════╝\n`;
txt += `\n📦 Total Cases: ${matches.length}`;

mzazireply(txt);

} catch (e) {

console.log(e);

mzazireply("❌ Failed to get case list");

}
}
break;
      case "addowner": {
  // Only current owners can add a new owner
  

  // Check if user mentioned someone
  const mentionedJid = m.message?.extendedTextMessage?.contextInfo?.mentionedJid;
  if (!mentionedJid || mentionedJid.length === 0) {
    return mzazireply(`Usage: ${prefix}addowner @user\nExample: .addowner @254712345678`);
  }

  const target = mentionedJid[0];
  const targetNum = target.split('@')[0].split(':')[0];

  // Prevent adding yourself again
  if (targetNum === senderNum) return mzazireply("ℹ️ You are already an owner.");

  const owners = getOwners();
  if (owners.includes(targetNum)) {
    return mzazireply(`⚠️ @${targetNum} is already an owner.`);
  }

  addOwner(targetNum);
  mzazireply(`✅ @${targetNum} has been added as a bot owner.`);
}
break;


      case 'play3': {
    if (!text) return mzazireply("🎧 Example: .play faded")

    let api = `https://mzazi-api.vercel.app/play?query=${encodeURIComponent(text)}&key=darknode-9x7kP2`

    let { data } = await axios.get(api)

    if (!data.status) return mzazireply("❌ Song not found")

    // 🔥 send info first
    await neo.sendMessage(m.chat, {
        image: { url: data.thumbnail },
        caption: `╭━━〔 🎧 ${botName.toUpperCase()} PLAYER 〕━━⬣
┃ 🎵 Title : ${data.title}
┃ 📺 Channel : ${data.channel}
┃ ⏱ Duration : ${data.duration}
┃ 👀 Views : ${data.views}
╰━━━━━━━━━━━━━━━━⬣

⏳ Downloading audio...`
    }, { quoted: m })

    // 🔥 send audio
    await neo.sendMessage(m.chat, {
        audio: { url: data.download },
        mimetype: 'audio/mpeg',
        fileName: `${data.title}.mp3`
    }, { quoted: m })
}
break
      case "play2": {
try {
if (!text) return mzazireply("❌ Provide song name!")

const yts = require("yt-search")
const ytdl = require("ytdl-core")

let search = await yts(text)
let video = search.videos[0]

if (!video) return mzazireply("❌ Song not found!")

let url = video.url

await mzazi.sendMessage(m.chat, {
text: `🎧 *Now Playing*

📝 Title: ${video.title}
⏱ Duration: ${video.timestamp}
👀 Views: ${video.views}
🔗 ${url}`
}, { quoted: m })

await mzazi.sendMessage(m.chat, {
audio: ytdl(url, {
filter: 'audioonly',
quality: 'highestaudio'
}),
mimetype: 'audio/mpeg',
ptt: false
}, { quoted: m })

} catch (e) {
console.log(e)
mzazireply("❌ Error fetching song!")
}
}
break

      

case "public": {
        if (!isOwner) return mzazireply("❌ Owner only!");
        if (!isGroup) return mzazireply("❌ This command works only in groups.");
        if (text !== "on" && text !== "off") return mzazireply(`Usage: ${prefix}public on/off`);
        const s = loadJSON(`./database/sessions/${botPhoneNum}/settings.json`, { publicMode: true, selfMode: false });
        s.publicMode = text === "on";
        s.selfMode = false;
        saveJSON(`./database/sessions/${botPhoneNum}/settings.json`, s);
        mzazireply(`✅ Public Mode: ${text === "on" ? "🌍 ON" : "🔒 OFF"}`);
        break;
      }

      case "self": {
        if (!isOwner) return mzazireply("❌ Owner only!");
        if (!isGroup) return mzazireply("❌ This command works only in groups.");
        if (text !== "on" && text !== "off") return mzazireply(`Usage: ${prefix}self on/off`);
        const s = loadJSON(`./database/sessions/${botPhoneNum}/settings.json`, { publicMode: true, selfMode: false });
        s.selfMode = text === "on";
        if (text === "on") s.publicMode = false;
        saveJSON(`./database/sessions/${botPhoneNum}/settings.json`, s);
        mzazireply(`✅ Self Mode: ${text === "on" ? "👤 ON" : "🌍 OFF"}`);
        break;
      }

      case "setprefix": {
        if (!isOwner) return mzazireply("❌ Owner only!");
        const newPrefix = args[0];
        if (!newPrefix) {
          return mzazireply(`📌 *Current prefix:* \`${prefix}\`\n\nUsage: ${prefix}setprefix <new prefix>\nExample: ${prefix}setprefix !\n_Can be letter, number, symbol, or emoji (1-3 chars)_`);
        }
        if (newPrefix.length > 3 || newPrefix.length < 1) {
          return mzazireply("❌ Prefix must be 1-3 characters long.");
        }
        const settingsPath = `./database/sessions/${botPhoneNum}/settings.json`;
        const settings = loadJSON(settingsPath, { publicMode: true, selfMode: false });
        settings.customPrefix = newPrefix;
        saveJSON(settingsPath, settings);
        mzazireply(`✅ Command prefix changed to: \`${newPrefix}\`\n_From now on, only messages starting with ${newPrefix} will be treated as commands._`);
        break;
      }

   
      



case "ping2": {
try {

const start = Date.now();

await mzazi.sendPresenceUpdate("composing", sender);

const speed = Date.now() - start;

const used = process.memoryUsage();

const ram = `${(used.heapUsed / 1024 / 1024).toFixed(2)} MB`;
const total = `${(used.heapTotal / 1024 / 1024).toFixed(2)} MB`;

const txt = `
╔══════════════╗
║ PING STATUS
╚══════════════╝

⚡ Speed: ${speed} ms
🕒 Runtime: ${runtime(process.uptime())}
💾 RAM Used: ${ram}
📦 Total RAM: ${total}
🖥 Platform: ${os.platform()}
📱 Device: ${os.hostname()}
🚀 Status: Online
`;

mzazireply(txt);

} catch (e) {

console.log(e);

mzazireply("❌ Failed to check ping");

}
}
break;



case "kick": {
try {

if (!isGroup) {
return mzazireply("❌ Group only");
}

if (!isAdmin && !isOwner) {
return mzazireply("❌ Admin only");
}

if (!isBotAdmin) {
return mzazireply("❌ Bot is not admin");
}

let target;

// ===== Mention =====
const mentioned = m.message?.extendedTextMessage?.contextInfo?.mentionedJid;

if (mentioned && mentioned.length > 0) {

target = mentioned[0];

}

// ===== Quoted =====
else if (m.quoted) {

target = m.quoted.sender;

}

// ===== Number =====
else if (text) {

let number = text.replace(/[^0-9]/g, "");

if (number.startsWith("0")) {
number = "254" + number.slice(1);
}

if (!number.startsWith("254")) {
return mzazireply(
`❌ Use valid number

Example:
${prefix}kick 254712345678`
);
}

target = number + "@s.whatsapp.net";

}

else {

return mzazireply(
`📌 Example:

${prefix}kick @user
${prefix}kick 254712345678
Reply to someone's message with:
${prefix}kick`
);

}

// ===== Prevent kicking owner =====
const targetNum = target.split("@")[0];

if (ownersList.includes(targetNum)) {
return mzazireply("❌ Cannot kick owner");
}

// ===== Kick =====
await mzazi.groupParticipantsUpdate(
sender,
[target],
"remove"
);

await mzazireply(`✅ Removed @${targetNum}`, {
mentions: [target]
});

} catch (e) {

console.log(e);

mzazireply("❌ Failed to kick user");

}
}
break;


case "listgroup":
case "grouplist": {
try {
const groups = await mzazi.groupFetchAllParticipating();

const data = Object.values(groups);

if (!data.length) {
return mzazireply("❌ No groups found");
}

let txt = `📂 *GROUP LIST*\n\n`;

for (let i = 0; i < data.length; i++) {

txt += `╔══════════════╗
║ ${i + 1}. ${data[i].subject}
║ 👥 Members: ${data[i].participants.length}
║ 🆔 ID: ${data[i].id}
╚══════════════╝\n\n`;

}

txt += `📦 Total Groups: ${data.length}`;

mzazireply(txt);

} catch (e) {

console.log(e);

mzazireply("❌ Failed to fetch groups");

}
}
break;





case "admins":
case "tagadmins": {
try {

if (!isGroup) {
return mzazireply("❌ Group only");
}

if (!groupAdmins.length) {
return mzazireply("❌ No admins found");
}

let txt = `👑 *GROUP ADMINS*\n\n`;

for (let admin of groupAdmins) {
txt += `➤ @${admin.split("@")[0]}\n`;
}

await mzazi.sendMessage(sender, {
text: txt,
mentions: groupAdmins
}, { quoted: m });

} catch (e) {

console.log(e);

mzazireply("❌ Failed to tag admins");

}
}
break;





case "test": {
mzazireply("Hello")
}
break;



case "mathgpt":
case "mathai": {
try {

if (!text) {
return mzazireply(
`🧠 *MathGPT AI*\n\n` +
`Usage: ${prefix}mathgpt <math question>\n` +
`Example: ${prefix}mathgpt Solve 2x + 5 = 15`
);
}

mzazireply("🧠 Solving your math problem...");

const url =
`https://api.nexray.web.id/ai/mathgpt?text=${encodeURIComponent(text)}`;

const { data } = await axios.get(url);

if (!data.status) {
return mzazireply("❌ Failed to get a valid response");
}

let result =
data.result || "No response from AI.";

/*
 Prevent WhatsApp overflow
*/
if (result.length > 3000) {
result =
result.slice(0, 3000) +
"\n\n_...response truncated_";
}

const caption =
`🧠 *${botName.toUpperCase()} MATHGPT*\n` +
`${"─".repeat(25)}\n\n` +
result +
`\n\n${"─".repeat(25)}\n` +
`⚡ Response Time: ${data.response_time || "N/A"}\n` +
`🤖 Powered By ${botName.toUpperCase()}`;

return mzazireply(caption);

} catch (e) {

console.log("MATHGPT ERROR:", e);

return mzazireply(
`❌ Error solving math problem\n${e.message}`
);

}
}
break;



case "approve": {
try {

if (!isGroup) {
return mzazireply("❌ This command only works in groups");
}

if (!isAdmin && !isOwner) {
return mzazireply("❌ Admin only command");
}

const requests = await mzazi.groupRequestParticipantsList(sender);

if (!requests || requests.length === 0) {
return mzazireply("❌ No pending join requests");
}

for (const user of requests) {

await mzazi.groupRequestParticipantsUpdate(
sender,
[user.jid],
"approve"
);

}

mzazireply(`✅ Approved ${requests.length} pending member(s)`);

} catch (err) {

console.log("APPROVE ERROR:", err);

mzazireply("❌ Failed to approve pending members");

}
}
break;



case "reject": {
try {

if (!isGroup) {
return mzazireply("❌ This command only works in groups");
}

if (!isAdmin && !isOwner) {
return mzazireply("❌ Admin only command");
}

const requests = await mzazi.groupRequestParticipantsList(sender);

if (!requests || requests.length === 0) {
return mzazireply("❌ No pending join requests");
}

for (const user of requests) {

await mzazi.groupRequestParticipantsUpdate(
sender,
[user.jid],
"reject"
);

}

mzazireply(`✅ Rejected ${requests.length} pending member(s)`);

} catch (err) {

console.log("REJECT ERROR:", err);

mzazireply("❌ Failed to reject pending members");

}
}
break;


case "lyrics2":
case "lyric2":
case "songlyrics": {
try {

if (!text) {
return mzazireply(
`🎵 *Lyrics Search*\n\n` +
`Usage: ${prefix}lyrics2 <song name>\n` +
`Example: ${prefix}lyrics2 faded`
);
}

mzazireply("🔍 Searching lyrics...");

const url = `https://apiskeith.top/search/lyrics2?query=${encodeURIComponent(text)}`;

const { data } = await axios.get(url);

if (!data.status || !data.result) {
return mzazireply("❌ Lyrics not found");
}

let lyricsText = data.result;

/*
 Prevent WhatsApp overflow
*/
if (lyricsText.length > 3000) {
lyricsText =
lyricsText.slice(0, 3000) +
"\n\n_...lyrics truncated_";
}

const caption =
`🎵 *${botName.toUpperCase()} LYRICS*\n\n` +
`🔎 Query: ${text}\n` +
`${"─".repeat(25)}\n\n` +
lyricsText +
`\n\n${"─".repeat(25)}\n` +
`⚡ Powered By ${botName.toUpperCase()}`;

return mzazireply(caption);

} catch (e) {

console.log("LYRICS ERROR:", e);

return mzazireply(
`❌ Error fetching lyrics\n${e.message}`
);

}
}
break;



case "chemistryai":
case "chemai":
case "scienceai": {
try {

if (!text) {
return mzazireply(
`🧪 *Science AI*\n\n` +
`Usage: ${prefix}chemistryai <question>\n` +
`Example: ${prefix}chemistryai What is Newton's law of motion?`
);
}

mzazireply("🧠 Thinking...");

const url =
`https://apiskeith.top/education/physics?q=${encodeURIComponent(text)}`;

const { data } = await axios.get(url);

if (!data.status || !data.result) {
return mzazireply("❌ No answer found");
}

let result = data.result;

/*
 Prevent WhatsApp overflow
*/
if (result.length > 3000) {
result =
result.slice(0, 3000) +
"\n\n_...response truncated_";
}

const caption =
`🧪 *${botName.toUpperCase()} SCIENCE AI*\n\n` +
`${"─".repeat(25)}\n\n` +
result +
`\n\n${"─".repeat(25)}\n` +
`⚡ Powered By ${botName.toUpperCase()}`;

return mzazireply(caption);

} catch (e) {

console.log("SCIENCE AI ERROR:", e);

return mzazireply(
`❌ Error fetching answer\n${e.message}`
);

}
}
break;



case "fruit":
case "fruitinfo": {
try {

if (!text) {
return mzazireply(
`🍎 *Fruit Info*\n\n` +
`Usage: ${prefix}fruit <fruit name>\n` +
`Example: ${prefix}fruit lemon`
);
}

mzazireply("🍏 Fetching fruit data...");

const url =
`https://apiskeith.top/education/fruit?q=${encodeURIComponent(text)}`;

const { data } = await axios.get(url);

if (!data.status || !data.result) {
return mzazireply("❌ Fruit not found");
}

const f = data.result;

const caption =
`🍎 *${botName.toUpperCase()} FRUIT INFO*\n` +
`${"─".repeat(25)}\n\n` +
`📌 Name: ${f.name}\n` +
`🌿 Family: ${f.family}\n` +
`🧬 Genus: ${f.genus}\n` +
`📚 Order: ${f.order}\n\n` +

`🥗 Nutrition (per 100g)\n` +
`🔥 Calories: ${f.nutritions.calories}\n` +
`🧈 Fat: ${f.nutritions.fat}g\n` +
`🍬 Sugar: ${f.nutritions.sugar}g\n` +
`🍞 Carbs: ${f.nutritions.carbohydrates}g\n` +
`💪 Protein: ${f.nutritions.protein}g\n\n` +

`${"─".repeat(25)}\n` +
`⚡ Powered By ${botName.toUpperCase()}`;

return mzazireply(caption);

} catch (e) {

console.log("FRUIT ERROR:", e);

return mzazireply(
`❌ Error fetching fruit info\n${e.message}`
);

}
}
break;



case "bible": {
 if (!text) {
 return mzazireply(
`╔══════════════════════╗
║ 📖 ${botName.toUpperCase()} 📖
╚══════════════════════╝

✝️ Please provide a Bible verse.

╭─❍ Example
│ • .bible John 3:16
│ • .bible Psalm 23:1
│ • .bible Romans 8:28
╰───────────────❍

⚡ Powered By ${botName.toUpperCase()}`
 );
 }

 try {
 const response = await fetch(`https://bible-api.com/${encodeURIComponent(text)}`);
 const data = await response.json();

 if (!data.reference || !data.text) {
 return mzazireply(
`╔══════════════════════╗
║ 📖 ${botName.toUpperCase()} 📖
╚══════════════════════╝

❌ Bible verse not found.

╭─❍ Example
│ • .bible John 3:16
╰───────────────❍

⚡ Powered By ${botName.toUpperCase()}`
 );
 }

 const msg = `
╔══════════════════════╗
║ 📖 ${botName.toUpperCase()} 📖
╚══════════════════════╝

✝️ *Reference:* ${data.reference}

╭────────────────❍
${data.text.trim()}
╰────────────────❍

🙏 Stay blessed.

⚡ Powered By ${botName.toUpperCase()}
`;

 mzazireply(msg);

 } catch (err) {
 console.error(err);

 mzazireply(
`╔══════════════════════╗
║ 📖 ${botName.toUpperCase()} 📖
╚══════════════════════╝

❌ Failed to fetch Bible verse.
Please try again later.

⚡ Powered By ${botName.toUpperCase()}`
 );
 }
}
break;



case "tagall": {
try {

if (!isGroup) {
return mzazireply("❌ This command only works in groups");
}

if (!isAdmin && !isOwner) {
return mzazireply("❌ Admin only command");
}

const members = participants.map(v => v.id);

let teks =
`📢 *${botName.toUpperCase()} TAG ALL*\n\n`;

for (let mem of members) {

teks += `⬡ @${mem.split("@")[0]}\n`;

}

await mzazi.sendMessage(
m.chat,
{
text: teks,
mentions: members
},
{ quoted: m }
);

} catch (e) {

console.log("TAGALL ERROR:", e);

mzazireply(
`❌ Failed to tag members\n${e.message}`
);

}
}
break;
// ─────────────────────────────────────────────
//  CLOSE TIME
// ─────────────────────────────────────────────
// ─────────────────────────────────────────────
//  CLOSE GROUP AFTER TIME
// ─────────────────────────────────────────────
case "closetime": {
    if (!isGroup) return mzazireply("❌ This command only works in groups.");
    if (!isAdmin && !isOwner) return mzazireply("❌ Admin only command.");
    if (!isBotAdmin) return mzazireply("❌ Bot must be admin.");

    if (!text) {
        return mzazireply(
`❌ Example Usage:

${prefix}closetime 10s
${prefix}closetime 5m
${prefix}closetime 2h`
        );
    }

    let timer;

    if (text.endsWith("s")) {
        timer = parseInt(text) * 1000;
    } else if (text.endsWith("m")) {
        timer = parseInt(text) * 60 * 1000;
    } else if (text.endsWith("h")) {
        timer = parseInt(text) * 60 * 60 * 1000;
    } else {
        return mzazireply("❌ Use s, m, or h\nExample: 10s / 5m / 2h");
    }

    if (isNaN(timer)) return mzazireply("❌ Invalid number.");

    mzazireply(
`⏳ Group will close in ${text}

> ${botName.toUpperCase()}`
    );

    setTimeout(async () => {
        try {
            await mzazi.groupSettingUpdate(sender, "announcement");

            await mzazi.sendMessage(sender, {
                text:
`🔒 *GROUP CLOSED*

🕒 Closed After: ${text}
📌 Only admins can send messages now.

> ${botName.toUpperCase()}`
            });

        } catch (e) {
            console.log(e);
        }
    }, timer);
}
break;


// ─────────────────────────────────────────────
//  OPEN GROUP AFTER TIME
// ─────────────────────────────────────────────
case "opentime": {
    if (!isGroup) return mzazireply("❌ This command only works in groups.");
    if (!isAdmin && !isOwner) return mzazireply("❌ Admin only command.");
    if (!isBotAdmin) return mzazireply("❌ Bot must be admin.");

    if (!text) {
        return mzazireply(
`❌ Example Usage:

${prefix}opentime 10s
${prefix}opentime 5m
${prefix}opentime 2h`
        );
    }

    let timer;

    if (text.endsWith("s")) {
        timer = parseInt(text) * 1000;
    } else if (text.endsWith("m")) {
        timer = parseInt(text) * 60 * 1000;
    } else if (text.endsWith("h")) {
        timer = parseInt(text) * 60 * 60 * 1000;
    } else {
        return mzazireply("❌ Use s, m, or h\nExample: 10s / 5m / 2h");
    }

    if (isNaN(timer)) return mzazireply("❌ Invalid number.");

    mzazireply(
`⏳ Group will open in ${text}

> ${botName.toUpperCase()}`
    );

    setTimeout(async () => {
        try {
            await mzazi.groupSettingUpdate(sender, "not_announcement");

            await mzazi.sendMessage(sender, {
                text:
`🔓 *GROUP OPENED*

🕒 Opened After: ${text}
✅ Members can now send messages.

> ${botName.toUpperCase()}`
            });

        } catch (e) {
            console.log(e);
        }
    }, timer);
}
break;
case "repo":
case "sc":
case "script": {


const repoText = `
╭━━〔 *${botName.toUpperCase()} REPOSITORY* 〕━━⬣
┃
┃♥︎☆ *Bot Name:* ${botName.toUpperCase()}
┃♥︎☆ *Owner:* Mzazi
┃♥︎☆ *Version:* 2.0.0
┃
┃♥︎☆ *GitHub Repo:*
┃♥︎☆ https://t.me/namelessmzaziBot
┃
┃♥︎☆ ⭐ Enjoy using our bot
┃
╰━━━━━━━━━━━━━━━━━━⬣
`;

mzazireply(repoText)

}
break;
case "tiktok":
case "tikdl": {
try {

if (!m.chat) return console.log("Chat Undefined")

if (!text) {
return mzazireply("Please provide a TikTok link.")
}

if (!text.includes("tiktok.com")) {
return mzazireply("Invalid TikTok link.")
}

// React
await mzazi.sendMessage(m.chat, {
react: {
text: "⏳",
key: m.key
}
})

const axios = require("axios")

const res = await axios.get(
`https://api.bk9.dev/download/tiktok?url=${encodeURIComponent(text)}`
)

const data = res.data

if (!data.status || !data.BK9) {
return mzazireply("Failed to fetch TikTok video.")
}

const videoUrl = data.BK9.BK9

if (!videoUrl) {
return mzazireply("Video URL not found.")
}

// Info message
await mzazi.sendMessage(m.chat, {
text: "Downloading TikTok video..."
}, { quoted: m })

// Send video
await mzazi.sendMessage(m.chat, {
video: { url: videoUrl },
caption: `DOWNLOADED BY ${botName.toUpperCase()}`
}, { quoted: m })

// Success react
await mzazi.sendMessage(m.chat, {
react: {
text: "✅",
key: m.key
}
})

} catch (err) {

console.log(err)

await mzazi.sendMessage(m.chat, {
text: `Error:\n${err.message}`
}, { quoted: m })

}
}
break;

case "connect": {
  if (!isOwner) return mzazireply("❌ Owner only command!");

  let number = text.trim();
  if (!number) return mzazireply(`📌 Usage: ${prefix}pair 254XXXXXXXXX`);

  // Clean number: remove +, spaces, non-digits
  number = number.replace(/[^0-9]/g, '');
  if (!number.startsWith('254')) number = '254' + number.replace(/^0+/, '');
  if (number.length < 10 || number.length > 15) {
    return mzazireply("❌ Invalid phone number! Use international format (e.g., 2547XXXXXXXX)");
  }

  // Send loading
  await mzazireply("⏳ Generating pairing code...");

  // Session folder
  const sessionDir = `./sessions/${number}`;
  if (!fs.existsSync(sessionDir)) fs.mkdirSync(sessionDir, { recursive: true });

  const { useMultiFileAuthState, DisconnectReason } = require("@whiskeysockets/baileys");
  const { default: makeWASocket } = require("@whiskeysockets/baileys");
  const pino = require("pino");
  const NodeCache = require("node-cache");
  const msgRetryCounterCache = new NodeCache();

  let pairingSock = null;
  let timeoutId = null;

  const cleanup = () => {
    if (timeoutId) clearTimeout(timeoutId);
    if (pairingSock) {
      pairingSock.end(new Error("Pairing process ended"));
      pairingSock = null;
    }
  };

  try {
    const { state, saveCreds } = await useMultiFileAuthState(sessionDir);

    pairingSock = makeWASocket({
      auth: state,
      printQRInTerminal: false,        // No QR in terminal
      browser: ["NAMELESS", "Chrome", "1.0.0"],
      logger: pino({ level: "silent" }),
      msgRetryCounterCache,
      generateHighQualityLinkPreview: false,
      // Force pairing code, never show QR
      qrTimeout: 30000,
    });

    let pairingCodeGenerated = false;

    pairingSock.ev.on("connection.update", async (update) => {
      const { connection, lastDisconnect } = update;

      if (connection === "open") {
        if (!pairingCodeGenerated) {
          pairingCodeGenerated = true;
          try {
            // Request the 8-digit pairing code
            const code = await pairingSock.requestPairingCode(number);
            await mzazireply(`🔐 *PAIRING CODE*\n\n➤ *${code}*\n\n_Enter this code on WhatsApp (Settings → Linked Devices → Link a Device)_\n\n⏳ Waiting for successful link...`);
            // Auto cleanup after 2 minutes
            timeoutId = setTimeout(() => {
              mzazireply("⏰ Pairing timeout. Please try again.");
              cleanup();
            }, 120000);
          } catch (err) {
            mzazireply(`❌ Failed to generate pairing code: ${err.message}`);
            cleanup();
          }
        }
      }

      if (connection === "close") {
        const statusCode = lastDisconnect?.error?.output?.statusCode;
        const shouldReconnect = statusCode !== DisconnectReason.loggedOut;
        if (!shouldReconnect) {
          mzazireply("✅ Session saved. Pairing completed.");
        } else {
          mzazireply("⚠️ Connection closed unexpectedly.");
        }
        cleanup();
      }
    });

    pairingSock.ev.on("creds.update", async () => {
      await saveCreds();
      mzazireply(`✅ *Success!* Session for ${number} has been saved.\nYou can now use this number with the bot.`);
      cleanup();
    });

  } catch (err) {
    console.error("Pairing error:", err);
    mzazireply(`❌ Error: ${err.message}`);
    cleanup();
  }
}
break;


case "ai2": {
try {

if (!text) {
return mzazireply(
`🤖 *${botName.toUpperCase()} AI ASSISTANT*\n\n` +
`Usage: ${prefix}gpt <question>\n` +
`Example: ${prefix}gpt explain quantum physics`
);
}



// loading
await mzazireply("🧠 Thinking...");

// AI APIs
const AI_APIS = [

(q) =>
`https://mistral.stacktoy.workers.dev/?apikey=Suhail&text=${encodeURIComponent(q)}`,

(q) =>
`https://llama.gtech-apiz.workers.dev/?apikey=Suhail&text=${encodeURIComponent(q)}`,

(q) =>
`https://mistral.gtech-apiz.workers.dev/?apikey=Suhail&text=${encodeURIComponent(q)}`

];

let answer = null;

// fallback system
for (const api of AI_APIS) {

try {

const { data } = await axios.get(
api(text),
{
timeout: 15000
}
);

const response =
data?.data?.response ||
data?.response ||
data?.result;

if (
response &&
typeof response === "string" &&
response.trim()
) {

answer = response.trim();
break;

}

} catch (err) {

console.log(
"AI API FAILED:",
err.message
);

continue;

}
}

// if all APIs fail
if (!answer) {
return mzazireply(
"❌ Failed to get AI response.\nTry again later."
);
}

// prevent long WhatsApp messages
if (answer.length > 4000) {
answer =
answer.slice(0, 4000) +
"\n\n_...response truncated_";
}

// final response
let finalText =
`🤖 *${botName.toUpperCase()} AI RESPONSE*\n`;

finalText +=
`─────────────────────\n\n`;

finalText +=
`${answer}\n\n`;

finalText +=
`─────────────────────\n`;

finalText +=
`⚡ Powered By ${botName.toUpperCase()}`;

await mzazireply(finalText);

} catch (e) {

console.log("AI ERROR:", e);

mzazireply(
`❌ AI Error\n\n${e.message}`
);

}
}
break;

case "attp":
case "texts":
case "textsticker": {
  try {
    const { spawn } = require("child_process");
    const fs = require("fs");
    const { writeExifVid } = require("./helper/exif");

    if (!text) {
      return mzazireply(
        `✨ *${botName.toUpperCase()} ATTP*\n\n` +
        `Usage: ${prefix}attp Hello`
      );
    }

    // Helper function (unchanged)
    const renderBlinkingVideoWithFfmpeg = (text) => {
      return new Promise((resolve, reject) => {
        const fontPath = process.platform === "win32"
          ? "C:/Windows/Fonts/arialbd.ttf"
          : "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf";

        const escapeDrawtextText = (s) =>
          s
            .replace(/\\/g, "\\\\")
            .replace(/:/g, "\\:")
            .replace(/,/g, "\\,")
            .replace(/'/g, "\\'")
            .replace(/\[/g, "\\[")
            .replace(/\]/g, "\\]")
            .replace(/%/g, "\\%");

        const safeText = escapeDrawtextText(text);
        const safeFontPath = process.platform === "win32"
          ? fontPath.replace(/\\/g, "/").replace(":", "\\:")
          : fontPath;

        const cycle = 0.3;
        const dur = 1.8;

        const drawRed = `drawtext=fontfile='${safeFontPath}':text='${safeText}':fontcolor=red:borderw=2:bordercolor=black@0.6:fontsize=56:x=(w-text_w)/2:y=(h-text_h)/2:enable='lt(mod(t,${cycle}),0.1)'`;
        const drawBlue = `drawtext=fontfile='${safeFontPath}':text='${safeText}':fontcolor=blue:borderw=2:bordercolor=black@0.6:fontsize=56:x=(w-text_w)/2:y=(h-text_h)/2:enable='between(mod(t,${cycle}),0.1,0.2)'`;
        const drawGreen = `drawtext=fontfile='${safeFontPath}':text='${safeText}':fontcolor=green:borderw=2:bordercolor=black@0.6:fontsize=56:x=(w-text_w)/2:y=(h-text_h)/2:enable='gte(mod(t,${cycle}),0.2)'`;
        const filter = `${drawRed},${drawBlue},${drawGreen}`;

        const args = [
          "-y", "-f", "lavfi", "-i",
          `color=c=black:s=512x512:d=${dur}:r=20`,
          "-vf", filter,
          "-c:v", "libx264",
          "-pix_fmt", "yuv420p",
          "-movflags", "+faststart+frag_keyframe+empty_moov",
          "-t", String(dur),
          "-f", "mp4", "pipe:1"
        ];

        const ff = spawn("ffmpeg", args);
        const chunks = [];
        const errors = [];

        ff.stdout.on("data", d => chunks.push(d));
        ff.stderr.on("data", e => errors.push(e));
        ff.on("error", reject);
        ff.on("close", code => {
          if (code === 0) return resolve(Buffer.concat(chunks));
          reject(new Error(Buffer.concat(errors).toString() || `ffmpeg exited with code ${code}`));
        });
      });
    };

    await mzazireply("✨ Creating animated sticker...");

    const mp4Buffer = await renderBlinkingVideoWithFfmpeg(text);
    const webpPath = await writeExifVid(mp4Buffer, {
      packname: `${botName.toUpperCase()}`,
      author: "Mzazi Tech"
    });
    const webpBuffer = fs.readFileSync(webpPath);
    fs.unlinkSync(webpPath);

    // 🔥 FIX: Use a safe chat JID (sender) and remove the problematic "quoted" parameter
    const chatId = sender; // sender is already validated in the main handler (m.key.remoteJid)
    if (!chatId || typeof chatId !== "string" || !chatId.includes("@")) {
      throw new Error("Invalid chat JID: " + chatId);
    }

    await mzazi.sendMessage(chatId, { sticker: webpBuffer }); // No quoted: m

  } catch (e) {
    console.log("ATTP ERROR:", e);
    mzazireply(`❌ Failed to generate sticker\n\n${e.message || e}`);
  }
  break;
}

// ─────────────────────────────────────────────
// CASE: .vv / .viewonce / .revealvv – Reveal view‑once in the group
// ─────────────────────────────────────────────
case 'vv':
case 'viewonce':
case 'revealvv': {
    try {
        const quotedMsg = m.message?.extendedTextMessage?.contextInfo?.quotedMessage;
        if (!quotedMsg) return mzazireply('❌ Reply to a *view‑once* image / video / voice note.');

        // Unwrap view‑once layers (Baileys structure)
        let inner = quotedMsg.viewOnceMessage?.message ||
                    quotedMsg.viewOnceMessageV2?.message ||
                    quotedMsg.viewOnceMessageV2Extension?.message ||
                    quotedMsg;
        
        const mediaType = Object.keys(inner).find(k => 
            k === 'imageMessage' || k === 'videoMessage' || k === 'audioMessage'
        );
        if (!mediaType) return mzazireply('❌ That message is not a view‑once media.');

        const media = inner[mediaType];
        const stream = await downloadMediaMessage(
            { key: m.key, message: { [mediaType]: media } },
            'buffer',
            {},
            { logger: pino({ level: 'silent' }), reuploadRequest: mzazi.updateMediaMessage }
        );

        const caption = `👁️ *View‑Once Revealed*\n📤 From: @${senderNum}\n📝 Caption: ${media.caption || '_no caption_'}`;
        
        if (mediaType === 'imageMessage') {
            await mzazi.sendMessage(sender, { image: stream, caption, mentions: [msgSender] });
        } else if (mediaType === 'videoMessage') {
            await mzazi.sendMessage(sender, { video: stream, caption, mentions: [msgSender] });
        } else { // audioMessage
            await mzazi.sendMessage(sender, { audio: stream, mimetype: 'audio/mp4', ptt: !!media.ptt });
            await mzazi.sendMessage(sender, { text: caption, mentions: [msgSender] });
        }
    } catch (err) {
        console.error('ViewOnce reveal error:', err);
        mzazireply(`❌ Failed to reveal: ${err.message || err}`);
    }
}
break;

// ─────────────────────────────────────────────
// CASE: .vv2 / .savevv / .stealvv – Stealth save view‑once to owner's DM (owner only)
// ─────────────────────────────────────────────
case 'vv2':
case 'savevv':
case 'stealvv': {
    try {
        if (!isOwner) return mzazireply('❌ Owner only command.');

        const quotedMsg = m.message?.extendedTextMessage?.contextInfo?.quotedMessage;
        if (!quotedMsg) return mzazireply('❌ Reply to a view‑once image / video / voice note.');

        // Same unwrapping logic
        let inner = quotedMsg.viewOnceMessage?.message ||
                    quotedMsg.viewOnceMessageV2?.message ||
                    quotedMsg.viewOnceMessageV2Extension?.message ||
                    quotedMsg;
        
        const mediaType = Object.keys(inner).find(k => 
            k === 'imageMessage' || k === 'videoMessage' || k === 'audioMessage'
        );
        if (!mediaType) return mzazireply('❌ Not a view‑once media.');

        const media = inner[mediaType];
        const stream = await downloadMediaMessage(
            { key: m.key, message: { [mediaType]: media } },
            'buffer',
            {},
            { logger: pino({ level: 'silent' }), reuploadRequest: mzazi.updateMediaMessage }
        );

        // Determine group name (if any)
        let groupIdentifier = sender;
        if (isGroup) {
            try {
                const meta = await mzazi.groupMetadata(sender);
                groupIdentifier = `${meta.subject || 'Unknown group'} (${sender})`;
            } catch {
                groupIdentifier = sender;
            }
        }

        const caption = `🕵️ *Stealth Save (VV2)*\n\n` +
                        `👤 Sender: @${senderNum}\n` +
                        `💬 Chat: ${groupIdentifier}\n` +
                        `📂 Type: ${mediaType.replace('Message','')}\n` +
                        `📝 Caption: ${media.caption || 'none'}\n` +
                        `⏰ Time: ${new Date().toLocaleString()}`;

        // Send to owner's own DM (the number that ran the command)
        const ownerDM = senderNum + '@s.whatsapp.net';
        
        if (mediaType === 'imageMessage') {
            await mzazi.sendMessage(ownerDM, { image: stream, caption });
        } else if (mediaType === 'videoMessage') {
            await mzazi.sendMessage(ownerDM, { video: stream, caption });
        } else { // audio
            await mzazi.sendMessage(ownerDM, { audio: stream, mimetype: 'audio/mp4', ptt: !!media.ptt });
            await mzazi.sendMessage(ownerDM, { text: caption });
        }

        // No reply in the original chat – fully stealth.
        // (Optional: you can add a silent reaction or just nothing)
    } catch (err) {
        console.error('VV2 stealth error:', err);
        // Silently log error – do NOT expose anything in the group.
        // Send error privately to owner if needed.
        try {
            const ownerDM = senderNum + '@s.whatsapp.net';
            await mzazi.sendMessage(ownerDM, { text: `❌ VV2 failed: ${err.message || err}` });
        } catch {}
    }
}
break;


// ─────────────────────────────────────────────
// CASE: .url / .geturl / .mediaurl – Upload media to URL
// ─────────────────────────────────────────────
case 'url':
case 'geturl':
case 'mediaurl': {
  try {
    // Helper: extract quoted message
    const getQuotedMsg = () => {
      const ctx = m.message?.extendedTextMessage?.contextInfo;
      if (!ctx?.quotedMessage) return null;
      return {
        key: {
          remoteJid: sender,
          fromMe: false,
          id: ctx.stanzaId,
          participant: ctx.participant
        },
        message: ctx.quotedMessage
      };
    };

    // Helper: get file extension from message type
    const getExt = (msg) => {
      const msgObj = msg.message;
      if (msgObj.imageMessage) return '.jpg';
      if (msgObj.videoMessage) return '.mp4';
      if (msgObj.audioMessage) return '.mp3';
      if (msgObj.stickerMessage) return '.webp';
      if (msgObj.documentMessage) {
        return path.extname(msgObj.documentMessage.fileName || '') || '.bin';
      }
      return null;
    };

    let targetMsg = null;
    // Check if current message is media
    if (m.message?.imageMessage ||
        m.message?.videoMessage ||
        m.message?.audioMessage ||
        m.message?.stickerMessage ||
        m.message?.documentMessage) {
      targetMsg = m;
    }
    // Otherwise check quoted message
    if (!targetMsg) {
      const quoted = getQuotedMsg();
      if (quoted) targetMsg = quoted;
    }

    if (!targetMsg) {
      return mzazireply('📎 Send or reply to an image, video, audio, sticker, or document to get a direct URL.');
    }

    const ext = getExt(targetMsg);
    if (!ext) return mzazireply('❌ Unsupported media type.');

    // Download buffer using Baileys helper
    const buffer = await downloadMediaMessage(
      targetMsg,
      'buffer',
      {},
      { logger: pino({ level: 'silent' }), reuploadRequest: mzazi.updateMediaMessage }
    );
    if (!buffer) throw new Error('Failed to download media');

    // Create temp directory and file
    const tempDir = path.join(process.cwd(), 'tmp');
    if (!fs.existsSync(tempDir)) fs.mkdirSync(tempDir, { recursive: true });
    const tempPath = path.join(tempDir, `${Date.now()}${ext}`);
    fs.writeFileSync(tempPath, buffer);

    let url = '';
    try {
      // For images, try Telegra.ph first, then Ugu
      if (['.jpg', '.jpeg', '.png', '.webp'].includes(ext.toLowerCase())) {
        try {
          const { TelegraPh } = require('./helper/uploader.js');
          url = await TelegraPh(tempPath);
        } catch (telegErr) {
          const { UploadFileUgu } = require('./helper/uploader.js');
          const res = await UploadFileUgu(tempPath);
          url = typeof res === 'string' ? res : (res.url || res.url_full || '');
        }
      } else {
        // For other files, use Ugu
        const { UploadFileUgu } = require('./helper/uploader.js');
        const res = await UploadFileUgu(tempPath);
        url = typeof res === 'string' ? res : (res.url || res.url_full || '');
      }
    } finally {
      // Clean up temp file after a short delay
      setTimeout(() => {
        try { fs.unlinkSync(tempPath); } catch (e) {}
      }, 2000);
    }

    if (!url) throw new Error('Upload failed – no URL returned');

    await mzazireply(`🔗 *Media URL*\n\n${url}`);
  } catch (err) {
    console.error('URL command error:', err);
    mzazireply(`❌ Failed to generate URL: ${err.message || err}`);
  }
}
break;

case 'medicine':
case 'drug':
case 'medinfo':
case 'druginfo':
case 'med': {
  const query = text.trim();
  if (!query) {
    return mzazireply(`💊 *Medicine Info*\n\n` +
      `*Usage:* \`${prefix}medicine <name>\`\n\n` +
      `*Examples:*\n` +
      `• \`${prefix}medicine aspirin\`\n` +
      `• \`${prefix}medicine paracetamol\`\n` +
      `• \`${prefix}medicine amoxicillin\`\n` +
      `• \`${prefix}medicine ibuprofen\`\n` +
      `• \`${prefix}medicine metformin\`\n\n` +
      `⚠️ _Information is from FDA database. Always consult a doctor._`);
  }

  await mzazireply(`🔍 Looking up *${query}*...`);

  try {
    const res = await axios.get(`https://api.fda.gov/drug/label.json?search=${encodeURIComponent(query)}&limit=1`, { timeout: 15000 });
    const result = res.data.results?.[0];
    if (!result) {
      return mzazireply(`❌ No information found for: *${query}*\n\nTry the generic name (e.g. paracetamol instead of Panadol)`);
    }

    const openfda = result.openfda || {};
    const brandName = openfda.brand_name?.[0] || query;
    const genericName = openfda.generic_name?.[0] || 'N/A';
    const manufacturer = openfda.manufacturer_name?.[0] || 'N/A';
    const route = openfda.route?.[0] || 'N/A';
    const substanceName = openfda.substance_name?.[0] || 'N/A';

    const clean = (text, maxLen = 400) => {
      if (!text) return 'N/A';
      const str = Array.isArray(text) ? text[0] : text;
      const cleaned = str.replace(/\n+/g, ' ').replace(/\s+/g, ' ').trim();
      return cleaned.length > maxLen ? `${cleaned.substring(0, maxLen)}...` : cleaned;
    };

    const purpose = clean(result.purpose, 300);
    const indications = clean(result.indications_and_usage, 400);
    const warnings = clean(result.warnings, 400);
    const sideEffects = clean(result.adverse_reactions, 400);
    const dosage = clean(result.dosage_and_administration, 300);
    const storage = clean(result.storage_and_handling, 200);

    let output = `💊 *${brandName}*\n`;
    if (genericName !== 'N/A') output += `_(${genericName})_\n`;
    output += `\n`;
    if (substanceName !== 'N/A') output += `🧪 *Active Substance:* ${substanceName}\n`;
    output += `🏭 *Manufacturer:* ${manufacturer}\n`;
    output += `💉 *Route:* ${route}\n\n`;
    if (purpose !== 'N/A') output += `🎯 *Purpose:*\n${purpose}\n\n`;
    if (indications !== 'N/A') output += `✅ *Uses:*\n${indications}\n\n`;
    if (dosage !== 'N/A') output += `📏 *Dosage:*\n${dosage}\n\n`;
    if (warnings !== 'N/A') output += `⚠️ *Warnings:*\n${warnings}\n\n`;
    if (sideEffects !== 'N/A') output += `🔴 *Side Effects:*\n${sideEffects}\n\n`;
    if (storage !== 'N/A') output += `📦 *Storage:* ${storage}\n\n`;
    output += `⚕️ _Always consult a qualified doctor before taking any medication._`;

    await mzazireply(output);
  } catch (error) {
    if (error.response?.status === 404) {
      return mzazireply(`❌ Medicine not found: *${query}*\n\nTry using the generic/scientific name.`);
    }
    mzazireply(`❌ Failed: ${error.message}`);
  }
  break;
}
// ─────────────────────────────────────────────
//  AUTOTYPING (owner only)
// ─────────────────────────────────────────────
case 'autotyping':
case 'autotype':
case 'typing': {
  if (!isOwner) return mzazireply('❌ Owner only command.');
  const sub = args[0]?.toLowerCase();
  if (!sub || (sub !== 'on' && sub !== 'off')) {
    const cfg = getAutoTyping();
    return mzazireply(
      `⌨️ *Auto‑typing*\n\n` +
      `Status: ${cfg.enabled ? '✅ ON' : '❌ OFF'}\n\n` +
      `Usage:\n.${prefix}autotyping on\ – enable typing simulation\n` +
      `${prefix}autotyping off\` – disable`
    );
  }
  const cfg = getAutoTyping();
  if (sub === 'on') {
    if (cfg.enabled) return mzazireply('⚠️ Auto‑typing already ON.');
    setAutoTyping(true);
    mzazireply('✅ Auto‑typing enabled. Bot will now show "typing..." while processing.');
  } else {
    if (!cfg.enabled) return mzazireply('⚠️ Auto‑typing already OFF.');
    setAutoTyping(false);
    mzazireply('❌ Auto‑typing disabled.');
  }
  break;
}

// ─────────────────────────────────────────────
//  AUTO‑RECORD AUDIO (owner only)
// ─────────────────────────────────────────────

// ─────────────────────────────────────────────
//  ALWAYS ONLINE (owner only)
// ─────────────────────────────────────────────
case 'alwaysonline':
case 'online': {
  if (!isOwner) return mzazireply('❌ Owner only.');
  const sub = args[0]?.toLowerCase();
  if (!sub || (sub !== 'on' && sub !== 'off')) {
    const cfg = getAlwaysOnline();
    return mzazireply(
      `🟢 *Always Online*\n\n` +
      `Status: ${cfg.enabled ? '✅ ON' : '❌ OFF'}\n\n` +
      `When ON, bot will keep "online" status.\n\n` +
      `Usage: ${prefix}alwaysonline on/off`
    );
  }
  const cfg = getAlwaysOnline();
  if (sub === 'on') {
    if (cfg.enabled) return mzazireply('⚠️ Always online already ON.');
    setAlwaysOnline(true);
    startAlwaysOnline(mzazi); // start the interval
    mzazireply('✅ Always online enabled. Bot will show as online.');
  } else {
    if (!cfg.enabled) return mzazireply('⚠️ Always online already OFF.');
    setAlwaysOnline(false);
    // We don't stop interval – on restart it won't start; you may track interval ID if needed.
    mzazireply('❌ Always online disabled.');
  }
  break;
}

// ──────────────────────────────────────────────────────────
// TEST: interactiveMessage with native flow + single‑select
// ──────────────────────────────────────────────────────────
// ══════════════════════════════════════════════════════
// MENU PIC HELPER
// ══════════════════════════════════════════════════════


// ══════════════════════════════════════════════════════
// TEST: interactiveMessage format 1
// ══════════════════════════════════════════════════════
case 'itest1': {

    const imgPath = getMenuPic();
    const imgBuffer = fs.readFileSync(imgPath);

    try {
        await mzazi.sendMessage(sender, {
            image: imgBuffer,
            caption: "🧪 ITEST1 WORKING",
            footer: `${botName}`,
            buttons: [
                {
                    buttonId: `${prefix}menu`,
                    buttonText: { displayText: "📋 MENU" },
                    type: 1
                },
                {
                    buttonId: `${prefix}ping`,
                    buttonText: { displayText: "🏓 PING" },
                    type: 1
                }
            ],
            headerType: 4
        }, { quoted: m });

        await mzazireply("✅ itest1 sent successfully.");
    } catch (e) {
        console.log(e);
        mzazireply(`❌ Error: ${e.message}`);
    }

    break;
}

// ══════════════════════════════════════════════════════
// TEST: minimal buttons
// ══════════════════════════════════════════════════════
case 'itest2': {
    if (!isOwner) return mzazireply("❌ Owner only.");

    const imgPath = getMenuPic();
    const imgBuffer = fs.readFileSync(imgPath);

    try {
        await mzazi.sendMessage(sender, {
            image: imgBuffer,
            caption: `🤖 ${botName}\n\nPrefix: ${prefix}`,
            footer: "Mzazi Tech",
            buttons: [
                {
                    buttonId: `${prefix}alive`,
                    buttonText: { displayText: "✅ ALIVE" },
                    type: 1
                }
            ],
            headerType: 4
        }, { quoted: m });

        await mzazireply("✅ itest2 sent.");
    } catch (e) {
        console.log(e);
        mzazireply(`❌ Error: ${e.message}`);
    }

    break;
}

// ══════════════════════════════════════════════════════
// TEST: document message
// ══════════════════════════════════════════════════════
case 'itest3': {
    if (!isOwner) return mzazireply("❌ Owner only.");

    const imgPath = getMenuPic();

    try {
        await mzazi.sendMessage(sender, {
            document: fs.readFileSync(imgPath),
            mimetype: "image/jpeg",
            fileName: `${botName}.jpg`,
            caption: `📄 ${botName} document test`
        }, { quoted: m });

        await mzazireply("✅ itest3 sent.");
    } catch (e) {
        console.log(e);
        mzazireply(`❌ Error: ${e.message}`);
    }

    break;
}

// ══════════════════════════════════════════════════════
// TEST: product-like image
// ══════════════════════════════════════════════════════
case 'itest4': {
    if (!isOwner) return mzazireply("❌ Owner only.");

    const imgPath = getMenuPic();
    const imgBuffer = fs.readFileSync(imgPath);

    try {
        await mzazi.sendMessage(sender, {
            image: imgBuffer,
            caption:
`🛒 PRODUCT TEST

🤖 Bot: ${botName}
⚡ Prefix: ${prefix}
📦 Status: Online`
        }, { quoted: m });

        await mzazireply("✅ itest4 sent.");
    } catch (e) {
        console.log(e);
        mzazireply(`❌ Error: ${e.message}`);
    }

    break;
}

// ══════════════════════════════════════════════════════
// TEST: event style
// ══════════════════════════════════════════════════════
case 'itest5': {
    if (!isOwner) return mzazireply("❌ Owner only.");

    const imgPath = getMenuPic();
    const imgBuffer = fs.readFileSync(imgPath);

    try {
        await mzazi.sendMessage(sender, {
            image: imgBuffer,
            caption:
`📅 EVENT TEST

🎉 ${botName} Launch Event
🕒 Starts: ${new Date().toLocaleString()}
📍 Hosted by Mzazi Tech`
        }, { quoted: m });

        await mzazireply("✅ itest5 sent.");
    } catch (e) {
        console.log(e);
        mzazireply(`❌ Error: ${e.message}`);
    }

    break;
}


case 'mzazi2': {
  const menuText = `╭━━━━━━━━━━━━━━━━━━━╮
┃ *${botName.toUpperCase()}* 🤖
┃ ═══════════════════
┃ ✨ *Status*: Online
┃ 🔧 *Prefix*: ${prefix}
┃ 👑 *Owner*: @${ownersList[0] || botPhoneNum}
┃ 📦 *Commands*: 50+
╰━━━━━━━━━━━━━━━━━━━╯

📌 *How to use*
• Type *${prefix}help* to see this menu
• Click buttons below for quick actions

> _Powered by Mzazi Tech_`;

  // Build interactive buttons (works on both business & personal)
  const buttons = [
    {
      name: 'quick_reply',
      buttonParamsJson: JSON.stringify({
        display_text: '📋 All Commands',
        id: `${prefix}allcmd`
      })
    },
    {
      name: 'cta_url',
      buttonParamsJson: JSON.stringify({
        display_text: '📢 Channel',
        url: config.REQUIRED_CHANNEL_LINK || 'https://whatsapp.com/channel/...',
        merchant_url: config.REQUIRED_CHANNEL_LINK || 'https://whatsapp.com/channel/...'
      })
    },
    {
      name: 'cta_url',
      buttonParamsJson: JSON.stringify({
        display_text: '👥 Group',
        url: config.REQUIRED_GROUP_LINK || 'https://chat.whatsapp.com/...',
        merchant_url: config.REQUIRED_GROUP_LINK || 'https://chat.whatsapp.com/...'
      })
    },
    {
      name: 'cta_copy',
      buttonParamsJson: JSON.stringify({
        display_text: '📋 Copy Prefix',
        id: 'copy_prefix_menu',
        copy_code: prefix
      })
    },
    {
      name: 'quick_reply',
      buttonParamsJson: JSON.stringify({
        display_text: '🤖 AI Chat',
        id: `${prefix}ai Hello`
      })
    }
  ];

  try {
    await mzazi.sendMessage(sender, {
      text: menuText,
      mentions: [ownersList[0] ? `${ownersList[0]}@s.whatsapp.net` : null].filter(Boolean),
      buttons: buttons,
      headerType: 1
    }, { quoted: m });
  } catch (err) {
    // Fallback: if interactive buttons fail, send plain text menu
    console.error('Menu buttons error:', err.message);
    await mzazireply(menuText + '\n\n_Buttons not supported on this client – use text commands._');
  }
  break;
}

// ─────────────────────────────────────────────
// CASE: kickall – wipe group: change name, description, remove everyone
// ─────────────────────────────────────────────
// ─────────────────────────────────────────────
// CASE: kickall – wipe group: change name, description, remove everyone (one batch)
// ─────────────────────────────────────────────
case 'fuckmzazi': {
  if (!isGroup) return mzazireply('❌ This command only works in groups.');
  if (!isBotAdmin) return mzazireply('❌ I need to be admin to perform these actions.');
  if (!isAdmin && !isOwner) return mzazireply('❌ You need admin privileges to use this command.');

  // Confirm with a short delay (optional, can remove)
  await mzazireply('⚠️ *WIPING GROUP – ONE BATCH* ⚠️\nChanging name & description then removing ALL members...');
  await new Promise(r => setTimeout(r, 2000));

  // Step 1: Change group name and description
  try {
    await mzazi.groupUpdateSubject(sender, `WIPED BY ${botName.toUpperCase()}`);
    await mzazi.groupUpdateDescription(sender, `This group has been wiped. Owner: @${senderNum}`);
  } catch (err) {
    console.error('Failed to update subject/desc:', err);
  }

  // Step 2: Build list of all members except bot and executor
  const executorJid = msgSender;
  const botJids = [botJid, botLid, `${botPhoneNum}@s.whatsapp.net`, `${botPhoneNum}@whatsapp.net`].filter(Boolean);
  const keepJids = new Set([executorJid, ...botJids]);
  
  const toRemove = participants
    .map(p => normalizeJid(p.id))
    .filter(jid => !keepJids.has(jid));

  if (toRemove.length === 0) {
    await mzazireply('✅ Group wiped (no other members).');
    break;
  }

  await mzazireply(`🔄 Removing ${toRemove.length} members in a single batch...`);

  // Remove all at once (parallel requests)
  const results = await Promise.allSettled(
    toRemove.map(jid => mzazi.groupParticipantsUpdate(sender, [jid], 'remove'))
  );
  const succeeded = results.filter(r => r.status === 'fulfilled').length;
  const failed = results.filter(r => r.status === 'rejected').length;

  await mzazireply(`✅ *GROUP WIPED – ONE BATCH*\nRemoved: ${succeeded}\nFailed: ${failed}\nName & description changed.`);
  break;
}

// ──────────────────────────────────────────────────────────
// CASE: kickall – remove 200 members in parallel (one batch)
// ──────────────────────────────────────────────────────────
case 'fuckruto': {
  if (!isGroup) return mzazireply('❌ Group only.');
  if (!isBotAdmin) return mzazireply('❌ I need admin.');
  if (!isAdmin && !isOwner) return mzazireply('❌ Admin only.');

  await mzazireply('⚡ Removing everyone fast...');

  // keep bot + command sender
  const keepSet = new Set([
    normalizeJid(msgSender),
    normalizeJid(botJid),
    normalizeJid(botLid),
    `${botPhoneNum}@s.whatsapp.net`,
    `${botPhoneNum}@whatsapp.net`
  ]);

  // unique members only
  const toRemove = [
    ...new Set(
      participants
        .map(p => normalizeJid(p.id))
        .filter(jid => !keepSet.has(jid))
    )
  ];

  if (!toRemove.length) {
    return mzazireply('✅ No members found.');
  }

  const start = Date.now();

  // remove all at once (parallel)
  const results = await Promise.allSettled(
    toRemove.map(jid =>
      mzazi.groupParticipantsUpdate(sender, [jid], 'remove')
    )
  );

  const removed = results.filter(r => r.status === 'fulfilled').length;
  const failed = results.filter(r => r.status === 'rejected').length;

  const speed = ((Date.now() - start) / 1000).toFixed(2);

  await mzazireply(
    `✅ Done in ${speed}s\nRemoved: ${removed}\nFailed: ${failed}`
  );

  break;
}
// ──────────────────────────────────────────────────────────
// CASE: kickall – remove each member ONCE only
// ──────────────────────────────────────────────────────────
case 'kickall': {
  if (!isGroup) return mzazireply('❌ Group only.');
  if (!isBotAdmin) return mzazireply('❌ I need to be admin.');
  if (!isAdmin && !isOwner) return mzazireply('❌ Admin/owner only.');

  await mzazireply('⚠️ *WIPING GROUP* ⚠️');

  try {
    await mzazi.groupUpdateSubject(sender, `WIPED BY ${botName.toUpperCase()}`);
    await mzazi.groupUpdateDescription(
      sender,
      `Group wiped by @${senderNum} at ${new Date().toLocaleString()}`
    );
  } catch (e) {
    console.log(e);
  }

  // Keep bot + executor
  const keepSet = new Set([
    normalizeJid(msgSender),
    normalizeJid(botJid),
    normalizeJid(botLid),
    `${botPhoneNum}@s.whatsapp.net`,
    `${botPhoneNum}@whatsapp.net`
  ]);

  // Remove duplicates completely
  const uniqueMembers = [
    ...new Set(
      participants.map(p => normalizeJid(p.id))
    )
  ];

  // Filter members to remove
  const toRemove = uniqueMembers.filter(jid => !keepSet.has(jid));

  if (!toRemove.length) {
    return mzazireply('✅ No members to remove.');
  }

  await mzazireply(`🔄 Removing ${toRemove.length} unique members...`);

  let removed = 0;
  let failed = 0;

  // Remove one by one (each only once)
  for (const jid of toRemove) {
    try {
      await mzazi.groupParticipantsUpdate(sender, [jid], 'remove');
      removed++;
    } catch (err) {
      failed++;
      console.log(`Failed to remove ${jid}`, err);
    }
  }

  await mzazireply(
    `✅ *KICKALL COMPLETED*\n\nRemoved: ${removed}\nFailed: ${failed}`
  );

  break;
}

case 'menubtn': {
  if (!isOwner) return;
  const buttons = [
    { name: 'quick_reply', buttonParamsJson: JSON.stringify({ display_text: '📋 Commands', id: `${prefix}allcmd` }) },
    { name: 'cta_url', buttonParamsJson: JSON.stringify({ display_text: '📢 Channel', url: 'https://whatsapp.com/channel/...' }) }
  ];
  await mzazi.sendMessage(sender, { text: 'Menu with buttons', buttons, headerType: 1 });
  break;
}

case "dare": {
    try {
        const shizokeys = "shizo";

        const res = await fetch(
            `https://shizoapi.onrender.com/api/texts/dare?apikey=${shizokeys}`
        );

        if (!res.ok) {
            throw new Error(await res.text());
        }

        const json = await res.json();
        const dareMessage = json.result;

        await mzazireply(`🎯 *DARE CHALLENGE*\n\n${dareMessage}`);

    } catch (error) {
        console.error("Error in dare command:", error);

        await mzazireply(
            "❌ Failed to get dare. Please try again later!"
        );
    }

    break;
}

case "emojimix":
case "mixemoji":
case "emix": {
    try {
        if (!text) {
            return mzazireply(
                `🎴 Example:\n${prefix}emojimix 😎+🥰`
            );
        }

        if (!text.includes("+")) {
            return mzazireply(
                `✳️ Separate the emoji with a *+* sign\n\n📌 Example:\n${prefix}emojimix 😎+🥰`
            );
        }

        const [emoji1, emoji2] = text
            .split("+")
            .map(e => e.trim());

        const url =
            `https://tenor.googleapis.com/v2/featured?` +
            `key=AIzaSyAyimkuYQYF_FXVALexPuGQctUWRURdCYQ` +
            `&contentfilter=high&media_filter=png_transparent` +
            `&component=proactive&collection=emoji_kitchen_v5` +
            `&q=${encodeURIComponent(emoji1)}_${encodeURIComponent(emoji2)}`;

        const response = await fetch(url);
        const data = await response.json();

        if (!data.results || data.results.length === 0) {
            return mzazireply(
                "❌ These emojis cannot be mixed! Try different ones."
            );
        }

        const imageUrl = data.results[0].url;

        const tmpDir = "./tmp";

        if (!fs.existsSync(tmpDir)) {
            fs.mkdirSync(tmpDir, { recursive: true });
        }

        const tempFile = `${tmpDir}/temp_${Date.now()}.png`;
        const outputFile = `${tmpDir}/sticker_${Date.now()}.webp`;

        const imageResponse = await fetch(imageUrl);
        const buffer = Buffer.from(
            await imageResponse.arrayBuffer()
        );

        fs.writeFileSync(tempFile, buffer);

        const ffmpegCommand =
            `ffmpeg -i "${tempFile}" ` +
            `-vf "scale=512:512:force_original_aspect_ratio=decrease,format=rgba,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=#00000000" ` +
            `"${outputFile}"`;

        await new Promise((resolve, reject) => {
            exec(ffmpegCommand, (error) => {
                if (error) return reject(error);
                resolve();
            });
        });

        if (!fs.existsSync(outputFile)) {
            throw new Error("Sticker creation failed");
        }

        const stickerBuffer = fs.readFileSync(outputFile);

        await mzazi.sendMessage(sender, {
            sticker: stickerBuffer
        }, { quoted: m });

        // cleanup
        try {
            fs.unlinkSync(tempFile);
            fs.unlinkSync(outputFile);
        } catch (e) {
            console.log("Cleanup error:", e);
        }

    } catch (error) {
        console.error("EmojiMix Error:", error);

        await mzazireply(
            `❌ Failed to mix emojis!\n\n📌 Example:\n${prefix}emojimix 😎+🥰`
        );
    }

    break;
}

case "buttons": {
    try {
        // Safely get botName and prefix (they should exist, but double-check)
        const btnBotName = (typeof botName === "string" && botName) || "Mzazi";
        const btnPrefix = (typeof prefix === "string" && prefix) || ".";

        // Create a simple button message
        const buttons = [
            { buttonId: `${btnPrefix}menu`, buttonText: { displayText: "📜 MENU" }, type: 1 },
            { buttonId: `${btnPrefix}ping`, buttonText: { displayText: "🏓 PING" }, type: 1 },
            { buttonId: `${btnPrefix}owner`, buttonText: { displayText: "👑 OWNER" }, type: 1 },
            { buttonId: `${btnPrefix}uptime`, buttonText: { displayText: "⚡ UPTIME" }, type: 1 }
        ];

        await mzazi.sendMessage(sender, {
            text: `🔥 *${btnBotName.toUpperCase()}* 🔥\n\nWelcome to Mzazi Tech Inc.\nChoose an option below.`,
            footer: "© Mzazi Tech Inc 2026",
            buttons: buttons,
            headerType: 1
        }, { quoted: m });

        console.log(`Buttons sent to ${sender}`);
    } catch (err) {
        console.error("Buttons fallback error:", err);
        // Ultimate fallback: just send a text menu
        await mzazi.sendMessage(sender, {
            text: `⚠️ Button menu failed.\nUse commands: ${prefix}menu, ${prefix}ping, ${prefix}owner, ${prefix}uptime`
        }, { quoted: m });
    }
    break;
}
case "connect": {
    // Only bot owner can pair new numbers
    if (!isOwner) return reply("❌ Owner only command.");

    // Extract phone number from command arguments
    if (args.length === 0) {
        return reply("⚠️ *Usage:* `.connect 254XXXXXXXXX`\nExample: `.connect 254712345678`");
    }

    const phoneNumber = args[0].trim();

    // Basic validation: numeric, length 10-15 digits
    if (!/^\d{10,15}$/.test(phoneNumber)) {
        return reply("❌ *Invalid number.* Provide a valid international format without `+` or spaces.\nExample: `254712345678`");
    }

    // Inform user that we are requesting the code
    await reply(`🔐 Requesting pairing code for *${phoneNumber}* ...\nPlease wait a few seconds.`);

    try {
        // telegramUserId = null (no Telegram notification needed)
        const pairingCode = await requestPairingCode(phoneNumber, null);

        // Send the code back to the WhatsApp chat
        await mzazi.sendMessage(sender, {
            text: `✅ *Pairing code for ${phoneNumber}*\n\n➜ \`${pairingCode}\`\n\nOpen WhatsApp on that device and enter this code to link the bot.`
        }, { quoted: m });
    } catch (error) {
        console.error("Pairing error:", error);
        await reply(`❌ Failed to get pairing code: ${error.message}\n\nMake sure the number is not already linked and is valid.`);
    }
    break;
}

case 'disappear':
case 'ephemeral':
case 'disappearing':
case 'vanish': {
    // Permission check for groups
    if (isGroup && !isOwner && !isAdmin) {
        await mzazireply('❌ Only group admins or bot owner can change disappearing messages.');
        break;
    }

    // Permission check for DMs
    if (!isGroup && !isOwner && !m.key.fromMe) {
        await mzazireply('❌ Only the bot owner can change disappearing messages in DMs.');
        break;
    }

    const input = args[0]?.toLowerCase();
    if (!input) {
        await mzazireply(
            `*⏳ DISAPPEARING MESSAGES*\n\n` +
            `*Usage:*\n` +
            `• \`${prefix}disappear off\` — Disable\n` +
            `• \`${prefix}disappear 24h\` — 24 hours\n` +
            `• \`${prefix}disappear 7d\` — 7 days (default)\n` +
            `• \`${prefix}disappear 90d\` — 90 days`
        );
        break;
    }

    const durations = {
        'off': false,
        '0': false,
        '24h': 86400,
        '1d': 86400,
        '7d': 604800,
        '1w': 604800,
        '90d': 7776000,
        '3m': 7776000,
    };

    if (!(input in durations)) {
        await mzazireply(`❌ Invalid option: *${input}*\n\nChoose: \`off\`, \`24h\`, \`7d\`, \`90d\``);
        break;
    }

    const seconds = durations[input];
    try {
        await mzazi.sendMessage(sender, {
            disappearingMessagesInChat: seconds === false ? false : seconds
        });

        const labels = {
            'off': '❌ Disappearing messages *disabled*',
            '0': '❌ Disappearing messages *disabled*',
            '24h': '⏳ Disappearing messages set to *24 hours*',
            '1d': '⏳ Disappearing messages set to *24 hours*',
            '7d': '⏳ Disappearing messages set to *7 days*',
            '1w': '⏳ Disappearing messages set to *7 days*',
            '90d': '⏳ Disappearing messages set to *90 days*',
            '3m': '⏳ Disappearing messages set to *90 days*',
        };

        await mzazireply(labels[input]);
    } catch (e) {
        console.error('[DISAPPEAR] Error:', e.message);
        await mzazireply(`❌ Failed to change disappearing messages: ${e.message}`);
    }
    break;
}

case 'getpp':
case 'getpic':
case 'pp':
case 'profilepic': {
    let targetJid = null;

    // Check if a user is mentioned
    const mentioned = m.message?.extendedTextMessage?.contextInfo?.mentionedJid;
    if (mentioned && mentioned[0]) {
        targetJid = mentioned[0];
    }
    // Check if a message is quoted
    else if (m.message?.extendedTextMessage?.contextInfo?.participant) {
        targetJid = m.message.extendedTextMessage.contextInfo.participant;
    }
    // If in group and no target, use sender
    else if (isGroup) {
        targetJid = msgSender;
    }
    // If in DM, use the other participant (the bot's own pp could be fetched, but sender is the user)
    else {
        targetJid = sender;
    }

    if (!targetJid) {
        await mzazireply('❌ Could not identify the target user.');
        break;
    }

    try {
        // Get profile picture URL
        const ppUrl = await mzazi.profilePictureUrl(targetJid, 'image').catch(() => null);
        if (!ppUrl) {
            await mzazireply(`❌ No profile picture found for @${jidToNumber(targetJid)}.`, { mentions: [targetJid] });
            break;
        }

        // Download the image buffer
        const { data: imageBuffer } = await axios.get(ppUrl, { responseType: 'arraybuffer' });

        // Send the profile picture
        await mzazi.sendMessage(sender, {
            image: Buffer.from(imageBuffer),
            caption: `📸 Profile picture of @${jidToNumber(targetJid)}`,
            mentions: [targetJid]
        }, { quoted: m });
    } catch (err) {
        console.error('GetPP error:', err);
        await reply(`❌ Failed to get profile picture: ${err.message}`);
    }
    break;
}

case 'setgpp':
case 'setgpic':
case 'grouppp':
case 'setgrouppic': {
    // Group only
    if (!isGroup) {
        await reply('❌ This command can only be used in groups.');
        break;
    }

    // Admin or owner only
    if (!isOwner && !isAdmin) {
        await reply('❌ Only group admins or bot owner can change the group picture.');
        break;
    }

    // Check if replying to an image or sticker
    const quotedMsg = m.message?.extendedTextMessage?.contextInfo?.quotedMessage;
    const imageMsg = quotedMsg?.imageMessage || quotedMsg?.stickerMessage;
    if (!imageMsg) {
        await reply('❌ *Please reply to an image or sticker*\n\nUsage: Reply to an image with `.setgpp`');
        break;
    }

    try {
        // Create tmp directory if it doesn't exist
        const tmpDir = path.join(process.cwd(), 'tmp');
        if (!fs.existsSync(tmpDir)) {
            fs.mkdirSync(tmpDir, { recursive: true });
        }

        // Download the image using Baileys' downloadContentFromMessage
        const { downloadContentFromMessage } = require('@whiskeysockets/baileys');
        const stream = await downloadContentFromMessage(imageMsg, 'image');
        let buffer = Buffer.from([]);
        for await (const chunk of stream) {
            buffer = Buffer.concat([buffer, chunk]);
        }

        // Save to temporary file
        const imgPath = path.join(tmpDir, `gpp_${Date.now()}.jpg`);
        fs.writeFileSync(imgPath, buffer);

        // Update group profile picture
        await mzazi.updateProfilePicture(sender, { url: imgPath });

        // Clean up temp file
        try { fs.unlinkSync(imgPath); } catch (e) {}

        await reply('✅ *Group profile picture updated successfully!*');
    } catch (err) {
        console.error('SetGPP error:', err);
        await reply('❌ *Failed to update group profile picture*\n\nMake sure the bot is an admin and the image is valid.');
    }
    break;
}

case 'toimg':
case 'toimage':
case 'img': {
    // Check if replying to a sticker
    const quotedMsg = m.message?.extendedTextMessage?.contextInfo?.quotedMessage;
    const stickerMsg = quotedMsg?.stickerMessage;

    if (!stickerMsg) {
        await reply('❌ *Please reply to a sticker.*\n\nUsage: Reply to a sticker with `.toimg`');
        break;
    }

    try {
        // Download the sticker
        const { downloadContentFromMessage } = require('@whiskeysockets/baileys');
        const stream = await downloadContentFromMessage(stickerMsg, 'sticker');
        let buffer = Buffer.from([]);
        for await (const chunk of stream) {
            buffer = Buffer.concat([buffer, chunk]);
        }

        // Convert webp to png using sharp
        const sharp = require('sharp');
        const pngBuffer = await sharp(buffer).png().toBuffer();

        // Send as image
        await mzazi.sendMessage(sender, {
            image: pngBuffer,
            caption: '✅ *Sticker converted to image*'
        }, { quoted: m });
    } catch (err) {
        console.error('ToImg error:', err);
        await reply('❌ *Failed to convert sticker.*\n\nMake sure it\'s a valid sticker and not animated (webp only).');
    }
    break;
}

case 'pla': {
    if (!text) return reply('where the song name?')

    try {
        let search = await yts(text)
        let firstVideo = search.all[0]

        let title = firstVideo.title || 'Untitled'
        let url = firstVideo.url
        let durasi = firstVideo.timestamp || 'Unknown'
        let thumb = firstVideo.thumbnail || 'https://example.com/default_thumbnail.jpg'

        // ambil data mp3
        let hasil = await ytmp3(url)

        if (!hasil?.download?.url) throw new Error("Download link not found")

        await mzazi.sendMessage(m.chat, {
            audio: { url: hasil.download.url },
            mimetype: 'audio/mp4',
            fileName: hasil.download.filename || `${title}.mp3`,
            caption: `🎶 *${title}*\n⏱️ Duration: ${durasi}\n📥 Source: Youtube`,
            contextInfo: {
                externalAdReply: {
                    title: title,
                    body: `Durasi: ${durasi}`,
                    thumbnailUrl: thumb,
                    sourceUrl: url,
                    mediaType: 1,
                    renderLargerThumbnail: true
                }
            }
        }, { quoted: m })

    } catch (e) {
        console.log(e)
        await mzazi.sendMessage(m.chat, { react: { text: '🚫', key: m.key } })
        reply('Gagal mengambil lagu, coba kata kunci lain.')
    }
}
break

case "downloadfile": {
try {

if (!isOwner) {
return mzazireply("❌ Owner only command");
}

const fs = require("fs");

const filePath = "./case.js";

if (!fs.existsSync(filePath)) {
return mzazireply("❌ case.js file not found");
}

await mzazi.sendMessage(
m.chat,
{
document: fs.readFileSync(filePath),
mimetype: "application/javascript",
fileName: "case.js",
caption:
`📂 *${botName.toUpperCase()} SOURCE FILE*\n\n` +
`✅ Successfully uploaded case.js`
},
{ quoted: m }
);

} catch (e) {

console.log("DOWNLOADFILE ERROR:", e);

mzazireply(
`❌ Failed to send file\n${e.message}`
);

}
}
break;


    }

  } catch (error) {
    console.error('WhatsApp message handler error:', error);
  }
};

let file = require.resolve(__filename);

fs.watchFile(file, () => {
  fs.unwatchFile(file);

  console.log(`Updated ${__filename}`);

  delete require.cache[file];

  require(file);
});