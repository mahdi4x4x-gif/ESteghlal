require("dotenv").config();
const fs = require("fs");
const path = require("path");
const { Telegraf, Markup } = require("telegraf");

const BOT_TOKEN = process.env.BOT_TOKEN;
const CHANNEL_ID = process.env.TELEGRAM_CHANNEL || "@megaland4";
const COOLDOWN = 3 * 60 * 60 * 1000;
const DATA_FILE =
  process.env.BOT_DATA_FILE || path.join(process.cwd(), "data", "bot-data.json");
const MOD_CHANNELS = [
  { key: "mega", username: "megaland4", title: "مگالند" },
  { key: "partizan", username: "PARTIZAN_STUDIO", title: "پارتیزان" },
  { key: "iran", username: "rusted_warfar_iran", title: "راستد وارفار ایران" },
  { key: "faraz", username: "FARAZ_GAMES", title: "فراز گیمز" },
];

// The 7 mods added manually in an earlier version of this bot. Kept here only
// so any existing deployment can clean them out of its data file on upgrade.
const LEGACY_PRESET_MODS_TO_REMOVE = [
  { username: "rusted_warfar_iran", messageId: 21647 },
  { username: "FARAZ_GAMES", messageId: 645 },
  { username: "FARAZ_GAMES", messageId: 776 },
  { username: "PARTIZAN_STUDIO", messageId: 1841 },
  { username: "rusted_warfar_iran", messageId: 15502 },
  { username: "rusted_warfar_iran", messageId: 17311 },
  { username: "rusted_warfar_iran", messageId: 21462 },
];

if (!BOT_TOKEN) {
  console.error("BOT_TOKEN is not set. Add it to your hosting variables.");
  process.exit(1);
}

function loadStore() {
  try {
    if (fs.existsSync(DATA_FILE)) {
      const data = JSON.parse(fs.readFileSync(DATA_FILE, "utf8"));
      return {
        activities: Array.isArray(data.activities) ? data.activities : [],
        bannedUserIds: Array.isArray(data.bannedUserIds) ? data.bannedUserIds : [],
        collaboratorIds: Array.isArray(data.collaboratorIds)
          ? data.collaboratorIds
          : [],
        lastRoomCreatedAt: data.lastRoomCreatedAt || {},
        mods: Array.isArray(data.mods) ? data.mods : [],
        scheduled: Array.isArray(data.scheduled) ? data.scheduled : [],
        announcementImage: data.announcementImage || null,
      };
    }
  } catch (error) {
    console.warn("Could not read bot data file:", error.message);
  }
  return {
    activities: [],
    bannedUserIds: [],
    collaboratorIds: [],
    lastRoomCreatedAt: {},
    mods: [],
    scheduled: [],
    announcementImage: null,
  };
}

const store = loadStore();
const states = new Map();

function removeLegacyPresetMods() {
  const before = store.mods.length;
  store.mods = store.mods.filter(
    (mod) =>
      !LEGACY_PRESET_MODS_TO_REMOVE.some(
        (preset) =>
          mod.channelUsername &&
          mod.channelUsername.toLowerCase() === preset.username.toLowerCase() &&
          mod.messageId === preset.messageId
      )
  );
  if (store.mods.length !== before) saveStore();
}
removeLegacyPresetMods();

function saveStore() {
  try {
    fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
    fs.writeFileSync(DATA_FILE, JSON.stringify(store, null, 2), "utf8");
  } catch (error) {
    console.error("Could not save bot data file:", error.message);
  }
}

function configuredAdminIds() {
  return new Set(
    (process.env.ADMIN_IDS || "")
      .split(",")
      .map((value) => Number(value.trim()))
      .filter((value) => Number.isSafeInteger(value) && value > 0)
  );
}

function ownerId() {
  const configured = Number(process.env.OWNER_ADMIN_ID);
  return Number.isSafeInteger(configured) && configured > 0
    ? configured
    : [...configuredAdminIds()][0] || 0;
}

function isOwner(id) {
  return id === ownerId();
}

function isAdmin(id) {
  return (
    isOwner(id) ||
    configuredAdminIds().has(id) ||
    store.collaboratorIds.includes(id)
  );
}

function isBanned(id) {
  return store.bannedUserIds.includes(id);
}

function escapeHtml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

function displayName(user) {
  return (
    [user.first_name, user.last_name].filter(Boolean).join(" ").trim() ||
    user.username ||
    String(user.id)
  );
}

function mention(user) {
  return `<a href="tg://user?id=${user.id}">${escapeHtml(displayName(user))}</a>`;
}

function validateCode(code) {
  if (!code.startsWith("I")) return "wrong_prefix";
  if (!/^I\d{3}$/.test(code)) return "wrong_format";
  return "ok";
}

function validateTime(time) {
  return /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(time);
}

// If an actual server API is added later, it can enforce real in-game codes.
async function verifyRoomCode(code) {
  const endpoint = process.env.RUSTED_SERVER_API_URL;
  if (!endpoint) return { valid: true, checkedByServer: false };
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 8000);
  try {
    const response = await fetch(endpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code }),
      signal: controller.signal,
    });
    if (!response.ok) return { valid: false, checkedByServer: true };
    const result = await response.json();
    return {
      valid:
        result.valid === true || result.exists === true || result.ok === true,
      checkedByServer: true,
    };
  } catch (error) {
    console.warn("Room-code verification failed:", error.message);
    return { valid: false, checkedByServer: true };
  } finally {
    clearTimeout(timeout);
  }
}

function remainingCooldown(userId) {
  return Math.max(
    0,
    COOLDOWN -
      (Date.now() - (store.lastRoomCreatedAt[String(userId)] || 0))
  );
}

function cooldownMessage(ms) {
  const totalMinutes = Math.ceil(ms / 60000);
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  const waitText =
    hours > 0
      ? `${hours} ساعت${minutes ? ` و ${minutes} دقیقه` : ""}`
      : `${minutes} دقیقه`;
  return `⏳برای ساخت روم بعدی باید ${waitText} صبر کنید. هر کاربر فقط هر ۳ ساعت می‌تواند یک روم بسازد.`;
}

function recordActivity(kind, ctx, code, modFileName, time) {
  store.activities.unshift({
    kind,
    userId: ctx.from.id,
    displayName: displayName(ctx.from),
    code,
    modFileName,
    time,
    createdAt: new Date().toISOString(),
  });
  store.activities = store.activities.slice(0, 100);
  if (kind === "room") {
    store.lastRoomCreatedAt[String(ctx.from.id)] = Date.now();
  }
  saveStore();
}

function modKeyboard() {
  const rows = [["🚫 No Mod"]];
  rows.push(...store.mods.slice(0, 45).map((mod) => [mod.fileName.slice(0, 64)]));
  return Markup.keyboard(rows).resize();
}

function findModByFileName(fileName) {
  return store.mods.find((mod) => mod.fileName === fileName);
}

function parseModLink(text) {
  const match = text.trim().match(/^https?:\/\/t\.me\/([A-Za-z0-9_]+)\/(\d+)$/);
  if (!match) return null;
  return { username: match[1], messageId: Number(match[2]) };
}

// Forwards the linked post to `toChatId` just long enough to read the real
// file name (and file_id) off it, then deletes the forwarded copy.
async function fetchModFileFromForward(telegram, toChatId, username, messageId) {
  if (!toChatId) return null;
  let forwarded;
  try {
    forwarded = await telegram.forwardMessage(toChatId, `@${username}`, messageId, {
      disable_notification: true,
    });
  } catch (error) {
    console.warn(`Could not forward mod post @${username}/${messageId}:`, error.message);
    return null;
  }
  const fileName =
    forwarded.document?.file_name ||
    forwarded.video?.file_name ||
    forwarded.audio?.file_name ||
    null;
  const fileId =
    forwarded.document?.file_id ||
    forwarded.video?.file_id ||
    forwarded.audio?.file_id ||
    null;
  telegram.deleteMessage(toChatId, forwarded.message_id).catch(() => {});
  return { fileName, fileId };
}

// Reads the origin channel + message id off a forwarded message, if Telegram
// exposes it (public forwards only — forwards with hidden author give none).
function getForwardOrigin(message) {
  if (message.forward_origin?.type === "channel" && message.forward_origin.chat?.username) {
    return {
      username: message.forward_origin.chat.username,
      messageId: message.forward_origin.message_id,
    };
  }
  if (message.forward_from_chat?.username && message.forward_from_message_id) {
    return {
      username: message.forward_from_chat.username,
      messageId: message.forward_from_message_id,
    };
  }
  return null;
}

function addManualMod(username, messageId, fileName, fileId) {
  const channel = MOD_CHANNELS.find(
    (item) => item.username.toLowerCase() === username.toLowerCase()
  );
  const key = channel ? channel.key : username.toLowerCase();
  const existing = store.mods.find(
    (item) => item.key === key && item.messageId === messageId
  );
  if (existing) return { added: false, mod: existing };
  const mod = {
    key,
    channelUsername: username,
    channelTitle: channel ? channel.title : username,
    messageId,
    fileName,
    link: `https://t.me/${username}/${messageId}`,
    fileId: fileId || null,
    capturedAt: new Date().toISOString(),
    manual: true,
  };
  store.mods.unshift(mod);
  saveStore();
  return { added: true, mod };
}

// Used when an admin forwards the mod file itself and Telegram gives no
// public channel/message origin to link back to — the file is kept by its
// Telegram file_id instead, and gets re-sent to the channel as an attachment
// whenever it's picked (see sendModFileIfNeeded).
function addManualModFromFile(fileId, fileName) {
  const mod = {
    key: "file",
    channelUsername: null,
    channelTitle: null,
    messageId: Date.now(),
    fileName,
    link: null,
    fileId,
    capturedAt: new Date().toISOString(),
    manual: true,
  };
  store.mods.unshift(mod);
  saveStore();
  return { added: true, mod };
}

function adminKeyboard(userId) {
  const rows = [
    [Markup.button.callback("📊 مشاهده فعالیت‌ها", "admin:activity")],
    [Markup.button.callback("🚫 بن کردن کاربر", "admin:ban")],
    [Markup.button.callback("➕ افزودن ماد", "admin:addmod")],
    [Markup.button.callback("🖼 افزودن تصویر", "admin:image")],
  ];
  if (isOwner(userId)) {
    rows.push(
      [Markup.button.callback("👥 افزودن همکار", "admin:add")],
      [Markup.button.callback("➖ حذف همکار", "admin:remove")]
    );
  }
  return Markup.inlineKeyboard(rows);
}

function modLineFor(mod, label = "mode") {
  if (!mod) return `🎮<b>${label}:</b> No Mod\n\n`;
  if (mod.link) {
    return `🎮<b>${label}:</b> <a href="${escapeHtml(mod.link)}">${escapeHtml(
      mod.fileName
    )}</a>\n\n`;
  }
  return `🎮<b>${label}:</b> ${escapeHtml(mod.fileName)}\n\n`;
}

function buildTimeMessage(data, revealCode) {
  const codeLine = revealCode
    ? `🔑<b>Announcement Code:</b> <code>${escapeHtml(data.code)}</code>\n\n`
    : "";
  const modLine = modLineFor(data.mod);
  return (
    `🟢🎮 <b>Room Time</b>\n\n` +
    `🌐<b>server:</b> rusted.ir\n\n` +
    codeLine +
    modLine +
    `⏰<b>Announcement Time:</b> ${escapeHtml(data.time)}\n\n` +
    `👤<b>Created by:</b> ${data.creator}\n\n` +
    `<b>#Room_Time_Announcement</b>`
  );
}

function buildCancelledTimeMessage(item) {
  const creator = `<a href="tg://user?id=${item.userId}">${escapeHtml(
    item.displayName
  )}</a>`;
  const modLine = modLineFor(item.mod);
  return (
    `🟢🎮 <b>Room Time</b>\n\n` +
    `🌐<b>server:</b> rusted.ir\n\n` +
    `🔑<b>Announcement Code:</b> <code><s>${escapeHtml(item.code)}</s></code>\n\n` +
    modLine +
    `⏰<b>Announcement Time:</b> ${escapeHtml(item.time)}\n\n` +
    `👤<b>Created by:</b> ${creator}\n\n` +
    `<b>#Room_Time_Announcement</b>\n\n` +
    `لغو شد❌`
  );
}

// Sends a message to the channel — as a photo with caption if an admin has
// set an announcement image, otherwise as plain text. Returns the sent
// message plus whether it went out as a photo, since photo messages need
// editMessageCaption later instead of editMessageText.
async function sendChannelMessage(telegram, message) {
  if (store.announcementImage) {
    const sent = await telegram.sendPhoto(CHANNEL_ID, store.announcementImage, {
      caption: message,
      parse_mode: "HTML",
    });
    return { sent, hasImage: true };
  }
  const sent = await telegram.sendMessage(CHANNEL_ID, message, {
    parse_mode: "HTML",
    link_preview_options: { is_disabled: true },
  });
  return { sent, hasImage: false };
}

async function editChannelMessage(telegram, item, message) {
  if (item.hasImage) {
    return telegram.editMessageCaption(CHANNEL_ID, item.messageId, undefined, message, {
      parse_mode: "HTML",
    });
  }
  return telegram.editMessageText(CHANNEL_ID, item.messageId, undefined, message, {
    parse_mode: "HTML",
    link_preview_options: { is_disabled: true },
  });
}

// Mods added by forwarding the raw file (no public channel post to link to)
// get sent to the channel as an actual file, since there's no URL to point to.
async function sendModFileIfNeeded(telegram, mod) {
  if (!mod || mod.link || !mod.fileId) return;
  try {
    await telegram.sendDocument(CHANNEL_ID, mod.fileId, {
      caption: `🎮 ${escapeHtml(mod.fileName)}`,
      parse_mode: "HTML",
    });
  } catch (error) {
    console.warn("Could not send mod file to channel:", error.message);
  }
}

function nextOccurrence(time) {
  const [hours, minutes] = time.split(":").map(Number);
  const date = new Date();
  date.setHours(hours, minutes, 0, 0);
  if (date.getTime() <= Date.now()) date.setDate(date.getDate() + 1);
  return date;
}

// item.id -> setTimeout handle, so a cancellation can stop a pending publish.
const scheduledTimers = new Map();

async function publishScheduled(telegram, item) {
  scheduledTimers.delete(item.id);
  const creator = `<a href="tg://user?id=${item.userId}">${escapeHtml(
    item.displayName
  )}</a>`;
  const message = buildTimeMessage(
    { code: item.code, time: item.time, mod: item.mod, creator },
    true
  );
  try {
    await editChannelMessage(telegram, item, message);
  } catch (error) {
    console.warn("Could not edit scheduled message:", error.message);
    await telegram.sendMessage(
      CHANNEL_ID,
      `🔑 <b>Announcement Code:</b> <code>${escapeHtml(item.code)}</code>`,
      { parse_mode: "HTML" }
    );
  }
  store.scheduled = store.scheduled.filter((entry) => entry.id !== item.id);
  saveStore();
}

// item.id -> setTimeout handle, so a cancellation can stop a pending publish.
function scheduleAnnouncement(telegram, item) {
  const delay = Math.max(0, new Date(item.publishAt).getTime() - Date.now());
  if (delay > 2147000000) {
    const handle = setTimeout(() => scheduleAnnouncement(telegram, item), 2147000000);
    scheduledTimers.set(item.id, handle);
    return;
  }
  const handle = setTimeout(() => void publishScheduled(telegram, item), delay);
  scheduledTimers.set(item.id, handle);
}

function cancelScheduledAnnouncement(item) {
  const handle = scheduledTimers.get(item.id);
  if (handle) {
    clearTimeout(handle);
    scheduledTimers.delete(item.id);
  }
  store.scheduled = store.scheduled.filter((entry) => entry.id !== item.id);
  saveStore();
}

async function createScheduledAnnouncement(ctx, code, time, mod) {
  const initialMessage = buildTimeMessage(
    { code, time, mod, creator: mention(ctx.from) },
    false
  );
  const { sent, hasImage } = await sendChannelMessage(ctx.telegram, initialMessage);
  await sendModFileIfNeeded(ctx.telegram, mod);
  const item = {
    id: `${Date.now()}-${ctx.from.id}-${sent.message_id}`,
    messageId: sent.message_id,
    code,
    time,
    publishAt: nextOccurrence(time).toISOString(),
    userId: ctx.from.id,
    displayName: displayName(ctx.from),
    mod,
    hasImage,
  };
  store.scheduled.push(item);
  saveStore();
  recordActivity("time", ctx, code, mod?.fileName || "No Mod", time);
  scheduleAnnouncement(ctx.telegram, item);
}

async function cancelScheduledByForward(ctx, origin) {
  const item = store.scheduled.find((entry) => entry.messageId === origin.messageId);
  if (!item) {
    return ctx.reply(
      "❌ این اعلام زمان‌بندی پیدا نشد یا قبلاً منتشر/لغو شده است.",
      mainKeyboard
    );
  }
  if (item.userId !== ctx.from.id) {
    return ctx.reply("⛔ این زمان‌بندی مال شما نیست.", mainKeyboard);
  }
  cancelScheduledAnnouncement(item);
  try {
    await editChannelMessage(ctx.telegram, item, buildCancelledTimeMessage(item));
  } catch (error) {
    console.warn("Could not edit cancelled message:", error.message);
  }
  return ctx.reply("✅ زمان‌بندی شما با موفقیت لغو شد.", mainKeyboard);
}

async function handleModSelected(ctx, state, mod) {
  if (state.step === "room_awaiting_mod_selection") {
    states.set(ctx.from.id, { step: "room_awaiting_code", mod });
    return ctx.reply(
      `${mod ? `✅ ماد انتخاب شد: ${mod.fileName}` : "✅ بدون ماد"}\n\n🔑🔵اکنون کد روم را ارسال کنید`,
      Markup.removeKeyboard()
    );
  }
  try {
    await createScheduledAnnouncement(ctx, state.code, state.time, mod);
    states.set(ctx.from.id, { step: "idle" });
    return ctx.reply(
      `✅زمان‌بندی برای ساعت ${state.time} ثبت شد.\nکد اتاق تا زمان تعیین‌شده در کانال نمایش داده نمی‌شود.`,
      mainKeyboard
    );
  } catch (error) {
    console.error("Could not create scheduled announcement:", error.message);
    return ctx.reply(
      "❌ارسال زمان‌بندی به کانال انجام نشد. دوباره تلاش کنید.",
      mainKeyboard
    );
  }
}

const mainKeyboard = Markup.keyboard([
  ["🏠 ساخت اتاق"],
  ["⏰ اعلام زمان بندی اتاق"],
  ["❌ لغو اعلام زمان بندی"],
]).resize();

const bot = new Telegraf(BOT_TOKEN);

bot.use(async (ctx, next) => {
  if (ctx.from && isBanned(ctx.from.id) && !isAdmin(ctx.from.id)) {
    if (ctx.callbackQuery) {
      await ctx.answerCbQuery("⛔ دسترسی شما به ربات مسدود شده است.", {
        show_alert: true,
      });
    } else {
      await ctx.reply(
        "⛔ دسترسی شما به این ربات مسدود شده است. برای پیگیری با مدیر مجموعه تماس بگیرید."
      );
    }
    return;
  }
  return next();
});

// The Bot API sends new channel posts to channel admins. These become the
// automatic mod buttons; old posts cannot be discovered through Bot API history.
bot.on("channel_post", (ctx) => {
  const post = ctx.channelPost;
  const channel = MOD_CHANNELS.find(
    (item) =>
      item.username.toLowerCase() ===
      (post.chat.username || "").toLowerCase()
  );
  const document = post.document;
  if (!channel || !document?.file_name) return;
  const mod = {
    key: channel.key,
    channelUsername: channel.username,
    channelTitle: channel.title,
    messageId: post.message_id,
    fileName: document.file_name,
    link: `https://t.me/${channel.username}/${post.message_id}`,
    capturedAt: new Date().toISOString(),
  };
  store.mods = [
    mod,
    ...store.mods.filter(
      (item) => !(item.key === mod.key && item.messageId === mod.messageId)
    ),
  ].slice(0, 100);
  saveStore();
});

bot.start((ctx) => {
  states.set(ctx.from.id, { step: "idle" });
  ctx.reply(
    `سلام ${ctx.from.first_name || "کاربر"}\n\n` +
      `🔵شما با استفاده از ربات ما میتوانید کد اتاق و بتلروم های خود را در راستد وارفار رو مستقیما در چنل مجموعه ما به اشتراک همگان بگذارید جهت اقدام لطفا مراحل خواسته شده توسط ربات را یکی یکی انجام دهید\n\n` +
      `🔺 این ربات متعلق به چنل @megaland4 و مجموعه میباشد`,
    mainKeyboard
  );
});

bot.command("admin", (ctx) => {
  if (!isAdmin(ctx.from.id)) return ctx.reply("⛔ شما دسترسی به پنل مدیریت ندارید.");
  ctx.reply(
    isOwner(ctx.from.id)
      ? "⚙️ پنل مدیریت مالک\n\nاز این بخش می‌توانید همکارها را مدیریت و کاربران غیرمجاز را بن کنید:"
      : "⚙️ پنل مدیریت همکار\n\nیکی از گزینه‌ها را انتخاب کنید:",
    adminKeyboard(ctx.from.id)
  );
});

bot.command("unban", (ctx) => {
  if (!isAdmin(ctx.from.id)) return ctx.reply("⛔ شما دسترسی ندارید.");
  const targetId = Number(ctx.message.text.trim().split(/\s+/)[1]);
  if (!Number.isSafeInteger(targetId) || targetId <= 0) {
    return ctx.reply("فرمت صحیح: /unban 123456789");
  }
  store.bannedUserIds = store.bannedUserIds.filter((id) => id !== targetId);
  saveStore();
  ctx.reply(`✅ کاربر ${targetId} از لیست بن خارج شد.`);
});

bot.on("callback_query", async (ctx) => {
  if (!ctx.from || !("data" in ctx.callbackQuery)) {
    await ctx.answerCbQuery();
    return;
  }
  const data = ctx.callbackQuery.data;

  if (data.startsWith("admin:")) {
    if (!isAdmin(ctx.from.id)) {
      await ctx.answerCbQuery("⛔ دسترسی ندارید.", { show_alert: true });
      return;
    }
    await ctx.answerCbQuery();
    if (data === "admin:activity") {
      const activities = store.activities.slice(0, 20);
      if (!activities.length) return ctx.reply("📊 هنوز فعالیتی ثبت نشده است.");
      const text = activities
        .map((item, index) => {
          const time = item.time ? `\n⏰ زمان: ${escapeHtml(item.time)}` : "";
          return (
            `${index + 1}. ${item.kind === "room" ? "ساخت اتاق" : "زمان‌بندی"}` +
            `\n👤 کاربر: <a href="tg://user?id=${item.userId}">${escapeHtml(
              item.displayName
            )}</a>` +
            `\n🔑 کد: <code>${escapeHtml(item.code)}</code>` +
            `\n🎮 ماد: ${escapeHtml(item.modFileName)}` +
            time +
            `\n🕘 ${escapeHtml(new Date(item.createdAt).toLocaleString("fa-IR"))}`
          );
        })
        .join("\n\n");
      return ctx.reply(`📊 <b>آخرین فعالیت‌ها</b>\n\n${text}`, {
        parse_mode: "HTML",
      });
    }
    if (data === "admin:ban") {
      states.set(ctx.from.id, { step: "admin_awaiting_ban_id" });
      return ctx.reply(
        "🚫 آیدی عددی کاربر را ارسال کنید.\n\nمثال: 123456789\nکاربر پس از بن دیگر نمی‌تواند از ربات استفاده کند."
      );
    }
    if (data === "admin:addmod") {
      states.set(ctx.from.id, { step: "admin_awaiting_mod_link" });
      return ctx.reply(
        "➕ برای افزودن ماد یکی از این‌ها را انجام دهید:\n\n1) لینک پست ماد را بفرستید، مثال:\nhttps://t.me/rusted_warfar_iran/21647\n\n2) یا خودِ فایل ماد را فوروارد یا مستقیم ارسال کنید.\n\nنیازی به فرستادن اسم ماد نیست، ربات خودش می‌خواند."
      );
    }
    if (data === "admin:image") {
      states.set(ctx.from.id, { step: "admin_awaiting_image" });
      const status = store.announcementImage
        ? "✅ در حال حاضر یک تصویر فعال است."
        : "❌ در حال حاضر تصویری تنظیم نشده.";
      return ctx.reply(
        `🖼 ${status}\n\nاین تصویر همراه پیام‌های ساخت اتاق، اعلام زمان‌بندی و لغو زمان‌بندی در کانال ارسال می‌شود.\n\nبرای تنظیم تصویر جدید، یک عکس ارسال کنید.\nبرای حذف تصویر فعلی، بنویسید: حذف`
      );
    }
    if (!isOwner(ctx.from.id)) {
      return ctx.reply("⛔ فقط مالک اصلی می‌تواند همکارها را مدیریت کند.");
    }
    if (data === "admin:add") {
      states.set(ctx.from.id, { step: "admin_awaiting_add_id" });
      return ctx.reply("👥 آیدی عددی همکار جدید را ارسال کنید.");
    }
    if (data === "admin:remove") {
      states.set(ctx.from.id, { step: "admin_awaiting_remove_id" });
      return ctx.reply("➖ آیدی عددی همکار برای حذف را ارسال کنید.");
    }
  }

});

bot.hears("🏠 ساخت اتاق", (ctx) => {
  const remaining = remainingCooldown(ctx.from.id);
  if (remaining > 0) return ctx.reply(cooldownMessage(remaining));
  states.set(ctx.from.id, { step: "room_awaiting_mod_selection" });
  ctx.reply("🎮 ماد موردنظر را از کیبورد زیر انتخاب کنید:", modKeyboard());
});

bot.hears("⏰ اعلام زمان بندی اتاق", (ctx) => {
  states.set(ctx.from.id, { step: "time_awaiting_time" });
  ctx.reply(
    "لطفا زمان موردنظر را به شکل ساعت ۲۴ ساعته ارسال فرمایید\nمثال: 14:20"
  );
});

bot.hears("❌ لغو اعلام زمان بندی", (ctx) => {
  states.set(ctx.from.id, { step: "cancel_awaiting_forward" });
  ctx.reply(
    "لطفا همان پیام «Room Time» که ربات برایتان در کانال فرستاده را از کانال فوروارد کنید.\n\nفقط فوروارد کنید، نیازی به نوشتن چیزی نیست."
  );
});

// Lets an admin set the shared announcement image for channel posts.
bot.on("photo", async (ctx) => {
  const userId = ctx.from?.id;
  if (!userId) return;
  const state = states.get(userId) || { step: "idle" };
  if (state.step !== "admin_awaiting_image") return;
  if (!isAdmin(userId)) return;
  const photos = ctx.message.photo;
  const fileId = photos[photos.length - 1].file_id;
  store.announcementImage = fileId;
  saveStore();
  states.set(userId, { step: "idle" });
  return ctx.reply(
    "✅ تصویر با موفقیت ثبت شد و از این پس همراه پیام‌های کانال ارسال می‌شود.",
    adminKeyboard(userId)
  );
});

// Lets an admin add a mod by forwarding the actual file instead of a link.
bot.on(["document", "video", "audio"], async (ctx) => {
  const userId = ctx.from?.id;
  if (!userId) return;
  const state = states.get(userId) || { step: "idle" };
  if (state.step !== "admin_awaiting_mod_link") return;
  if (!isAdmin(userId)) return;

  const message = ctx.message;
  const fileName =
    message.document?.file_name ||
    message.video?.file_name ||
    message.audio?.file_name ||
    null;
  const fileId =
    message.document?.file_id || message.video?.file_id || message.audio?.file_id;
  if (!fileId) {
    return ctx.reply("❌ فایلی پیدا نشد. لطفا فایل ماد را دوباره ارسال کنید.");
  }
  const origin = getForwardOrigin(message);
  if (!fileName) {
    states.set(userId, {
      step: "admin_awaiting_mod_name",
      pendingFile: { fileId, origin },
    });
    return ctx.reply(
      "⚠️ این فایل اسم مشخصی ندارد. لطفا اسم دقیق فایل ماد را ارسال کنید:"
    );
  }
  const result = origin
    ? addManualMod(origin.username, origin.messageId, fileName, fileId)
    : addManualModFromFile(fileId, fileName);
  states.set(userId, { step: "idle" });
  return ctx.reply(
    result.added
      ? `✅ ماد با موفقیت به لیست اضافه شد: ${result.mod.fileName}`
      : `ℹ️ این ماد قبلاً در لیست وجود دارد: ${result.mod.fileName}`,
    adminKeyboard(userId)
  );
});

bot.on("text", async (ctx) => {
  const userId = ctx.from.id;
  const state = states.get(userId) || { step: "idle" };
  const text = ctx.message.text.trim();
  if (
    text === "🏠 ساخت اتاق" ||
    text === "⏰ اعلام زمان بندی اتاق" ||
    text === "❌ لغو اعلام زمان بندی"
  )
    return;

  if (state.step === "cancel_awaiting_forward") {
    const origin = getForwardOrigin(ctx.message);
    const channelUsername = CHANNEL_ID.replace(/^@/, "").toLowerCase();
    if (!origin || origin.username.toLowerCase() !== channelUsername) {
      return ctx.reply(
        "❌ لطفا خودِ پیام زمان‌بندی را از کانال فوروارد کنید (نه کپی یا تایپ متن)."
      );
    }
    states.set(userId, { step: "idle" });
    return cancelScheduledByForward(ctx, origin);
  }

  if (state.step === "admin_awaiting_image") {
    if (!isAdmin(userId)) return;
    if (text === "حذف") {
      store.announcementImage = null;
      saveStore();
      states.set(userId, { step: "idle" });
      return ctx.reply(
        "✅ تصویر حذف شد. پیام‌های بعدی بدون تصویر ارسال می‌شوند.",
        adminKeyboard(userId)
      );
    }
    return ctx.reply("لطفا یک عکس ارسال کنید یا برای حذف تصویر فعلی بنویسید: حذف");
  }

  if (
    state.step === "admin_awaiting_ban_id" ||
    state.step === "admin_awaiting_add_id" ||
    state.step === "admin_awaiting_remove_id"
  ) {
    if (!isAdmin(userId)) return;
    const targetId = Number(text);
    if (!/^\d+$/.test(text) || !Number.isSafeInteger(targetId) || targetId <= 0) {
      return ctx.reply("❌ آیدی صحیح نیست. فقط آیدی عددی کاربر را ارسال کنید.");
    }
    if (state.step === "admin_awaiting_ban_id") {
      if (isAdmin(targetId)) return ctx.reply("❌ نمی‌توان یک مدیر را بن کرد.");
      if (!store.bannedUserIds.includes(targetId)) store.bannedUserIds.push(targetId);
      saveStore();
      states.set(userId, { step: "idle" });
      return ctx.reply(
        `✅ کاربر با آیدی ${targetId} بن شد.\nاز این لحظه امکان استفاده از ربات را ندارد.`,
        adminKeyboard(userId)
      );
    }
    if (!isOwner(userId)) return ctx.reply("⛔ فقط مالک اصلی دسترسی دارد.");
    if (state.step === "admin_awaiting_add_id") {
      if (!store.collaboratorIds.includes(targetId)) store.collaboratorIds.push(targetId);
      store.bannedUserIds = store.bannedUserIds.filter((id) => id !== targetId);
      saveStore();
      states.set(userId, { step: "idle" });
      return ctx.reply(`✅ کاربر ${targetId} به‌عنوان همکار اضافه شد.`, adminKeyboard(userId));
    }
    store.collaboratorIds = store.collaboratorIds.filter((id) => id !== targetId);
    saveStore();
    states.set(userId, { step: "idle" });
    return ctx.reply(`✅ دسترسی همکاری کاربر ${targetId} حذف شد.`, adminKeyboard(userId));
  }

  if (state.step === "admin_awaiting_mod_link") {
    if (!isAdmin(userId)) return;
    const parsed = parseModLink(text);
    if (!parsed) {
      return ctx.reply(
        "❌ لینک صحیح نیست. لینک پست ماد را به همین شکل ارسال کنید:\nhttps://t.me/channel_username/12345"
      );
    }
    await ctx.reply("⏳ در حال خواندن اسم فایل از پیام...");
    const fetched = await fetchModFileFromForward(
      ctx.telegram,
      ctx.chat.id,
      parsed.username,
      parsed.messageId
    );
    if (!fetched?.fileName) {
      states.set(userId, {
        step: "admin_awaiting_mod_name",
        pendingLink: parsed,
      });
      return ctx.reply(
        "⚠️ نتوانستم اسم فایل را خودکار از پیام بخوانم (شاید ربات در آن کانال ادمین نیست یا فوروارد آن پیام محدود شده).\n\nلطفا اسم دقیق فایل ماد را ارسال کنید:"
      );
    }
    const result = addManualMod(
      parsed.username,
      parsed.messageId,
      fetched.fileName,
      fetched.fileId
    );
    states.set(userId, { step: "idle" });
    return ctx.reply(
      result.added
        ? `✅ ماد با موفقیت به لیست اضافه شد: ${result.mod.fileName}`
        : `ℹ️ این ماد قبلاً در لیست وجود دارد: ${result.mod.fileName}`,
      adminKeyboard(userId)
    );
  }

  if (state.step === "admin_awaiting_mod_name") {
    if (!isAdmin(userId)) return;
    let result;
    if (state.pendingFile) {
      const { fileId, origin } = state.pendingFile;
      result = origin
        ? addManualMod(origin.username, origin.messageId, text, fileId)
        : addManualModFromFile(fileId, text);
    } else {
      const { pendingLink } = state;
      result = addManualMod(pendingLink.username, pendingLink.messageId, text);
    }
    states.set(userId, { step: "idle" });
    return ctx.reply(
      result.added
        ? `✅ ماد با موفقیت به لیست اضافه شد: ${result.mod.fileName}`
        : `ℹ️ این ماد قبلاً در لیست وجود دارد: ${result.mod.fileName}`,
      adminKeyboard(userId)
    );
  }

  if (
    state.step === "room_awaiting_mod_selection" ||
    state.step === "time_awaiting_mod_selection"
  ) {
    if (text === "🚫 No Mod") {
      return handleModSelected(ctx, state, undefined);
    }
    const mod = findModByFileName(text);
    if (!mod) {
      return ctx.reply(
        "لطفا یکی از مادهای کیبورد را انتخاب کنید.",
        modKeyboard()
      );
    }
    return handleModSelected(ctx, state, mod);
  }

  if (state.step === "time_awaiting_time") {
    if (!validateTime(text)) {
      return ctx.reply(
        "❌ساعت وارد شده صحیح نیست. لطفا ساعت را به شکل 14:20 وارد کنید."
      );
    }
    states.set(userId, { step: "time_awaiting_code", time: text });
    return ctx.reply("🔑🔵اکنون کد اعلان را ارسال کنید");
  }

  if (state.step === "time_awaiting_code") {
    const validation = validateCode(text);
    if (validation === "wrong_prefix") {
      return ctx.reply("❌کد اشتباه میباشد لطفا دوباره تلاش کنید");
    }
    if (validation === "wrong_format") {
      return ctx.reply("❌فرمت وارد شده صحیح نیست.دوباره تلاش کنید");
    }
    const check = await verifyRoomCode(text);
    if (!check.valid) {
      return ctx.reply(
        "❌کد روم در سرور راستد وارفار ایران پیدا نشد یا امکان بررسی آن وجود ندارد."
      );
    }
    states.set(userId, {
      step: "time_awaiting_mod_selection",
      time: state.time,
      code: text,
    });
    return ctx.reply(
      `${check.checkedByServer ? "✅کد در سرور تأیید شد." : "⚠️کد از نظر فرمت تأیید شد؛ API سرور برای بررسی واقعی تنظیم نشده است."}\n\n🎮 ماد را انتخاب کنید:`,
      modKeyboard()
    );
  }

  if (state.step === "room_awaiting_code") {
    const validation = validateCode(text);
    if (validation === "wrong_prefix") {
      return ctx.reply("❌کد اشتباه میباشد لطفا دوباره تلاش کنید");
    }
    if (validation === "wrong_format") {
      return ctx.reply("❌فرمت وارد شده صحیح نیست.دوباره تلاش کنید");
    }
    const remaining = remainingCooldown(userId);
    if (remaining > 0) {
      states.set(userId, { step: "idle" });
      return ctx.reply(cooldownMessage(remaining), mainKeyboard);
    }
    const check = await verifyRoomCode(text);
    if (!check.valid) {
      return ctx.reply(
        "❌کد روم در سرور راستد وارفار ایران پیدا نشد یا امکان بررسی آن وجود ندارد."
      );
    }
    const modLine = modLineFor(state.mod, "Mod");
    const message =
      `🟢 🎮 <b>Room Creation Notification</b>\n\n` +
      `🌐<b>Server:</b> rusted.ir\n\n` +
      `🔑<b>Room Code:</b> <code>${escapeHtml(text)}</code>\n\n` +
      modLine +
      `👤<b>Created by:</b> ${mention(ctx.from)}\n\n` +
      `<b>#Room_Code_Announcement</b>`;
    await sendChannelMessage(ctx.telegram, message);
    await sendModFileIfNeeded(ctx.telegram, state.mod);
    recordActivity("room", ctx, text, state.mod?.fileName || "No Mod");
    states.set(userId, { step: "idle" });
    return ctx.reply("✅کد بتلروم شما با موفقیت به چنل ارسال شد", mainKeyboard);
  }

  return ctx.reply("لطفا یکی از گزینه‌های زیر را انتخاب کنید:", mainKeyboard);
});

for (const item of store.scheduled) scheduleAnnouncement(bot.telegram, item);

bot
  .launch({ dropPendingUpdates: true })
  .then(() => console.log("Telegram bot launched successfully"))
  .catch((error) => {
    console.error(
      "Telegram bot could not start. Check that no other instance uses this BOT_TOKEN.",
      error.message
    );
  });

process.once("SIGINT", () => bot.stop("SIGINT"));
process.once("SIGTERM", () => bot.stop("SIGTERM"));