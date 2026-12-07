import { Bot, webhookCallback, InlineKeyboard, Keyboard, InputFile } from "grammy";
import { createClient } from "@supabase/supabase-js";

// ---- Env ----
const token = process.env.BOT_TOKEN!;
const supabaseUrl = process.env.SUPABASE_URL!;
const supabaseKey = process.env.SUPABASE_SERVICE_ROLE_KEY!;
const cronSecret = process.env.CRON_SECRET || "";
const adminIds = (process.env.ADMIN_IDS || "")
  .split(",")
  .map((s) => Number(s.trim()))
  .filter((n) => Number.isFinite(n) && n !== 0);

if (!token) throw new Error("BOT_TOKEN is unset");
if (!supabaseUrl || !supabaseKey)
  throw new Error("SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY is unset");

// ---- Clients ----
const bot = new Bot(token);
const supabase = createClient(supabaseUrl, supabaseKey, {
  auth: { persistSession: false },
});

// ---- Helpers ----
const isAdmin = (id: number) => adminIds.includes(id);

const fmtDate = (iso: string) =>
  new Date(iso).toLocaleString("fa-IR", {
    dateStyle: "full",
    timeStyle: "short",
  });

const D = "━━━━━━━━━━━━━━";

const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
function generateCode(len = 8): string {
  let out = "";
  const bytes = new Uint8Array(len);
  crypto.getRandomValues(bytes);
  for (let i = 0; i < len; i++) out += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
  return out;
}

function normalizePhone(raw: string): string | null {
  const cleaned = raw.replace(/[\s\-()]/g, "");
  if (!/^\+?\d{8,15}$/.test(cleaned)) return null;
  return cleaned;
}

async function setState(telegramId: number, state: string, data: any = {}) {
  await supabase
    .from("admin_states")
    .upsert({ telegram_id: telegramId, state, data, updated_at: new Date().toISOString() });
}
async function getState(telegramId: number) {
  const { data } = await supabase.from("admin_states").select("*").eq("telegram_id", telegramId).maybeSingle();
  return data;
}
async function clearState(telegramId: number) {
  await supabase.from("admin_states").delete().eq("telegram_id", telegramId);
}

async function getEventWithCount(eventId: string) {
  const { data: event } = await supabase.from("events").select("*").eq("id", eventId).maybeSingle();
  if (!event) return null;
  const { count } = await supabase
    .from("event_registrations")
    .select("*", { count: "exact", head: true })
    .eq("event_id", eventId);
  return { ...event, registered_count: count ?? 0 };
}

// ---- Menus ----
function mainMenu(admin = false) {
  const kb = new InlineKeyboard()
    .text("📅 ایونت‌ها", "list_events")
    .text("📋 ثبت‌نام‌های من", "my_events")
    .row()
    .text("ℹ️ راهنما", "menu_help");
  if (admin) kb.row().text("👑 پنل ادمین", "menu_admin");
  return kb;
}

function adminMenu() {
  return new InlineKeyboard()
    .text("➕ ایونت جدید", "new_event")
    .text("📊 آمار کلی", "admin_stats")
    .row()
    .text("📤 خروجی CSV", "admin_export")
    .text("🗑 حذف ایونت", "admin_delete")
    .row()
    .text("🏠 منوی اصلی", "menu_main");
}

const backMain = () => new InlineKeyboard().text("🏠 منوی اصلی", "menu_main");
const backAdmin = () => new InlineKeyboard().text("↩️ پنل ادمین", "menu_admin");
const cancelBtn = () => new InlineKeyboard().text("❌ لغو", "cancel_create");

// ---- Card ----
function eventCard(e: any) {
  const full = e.capacity > 0 && e.registered_count >= e.capacity;
  const remaining = e.capacity > 0 ? e.capacity - e.registered_count : null;
  const capStr =
    e.capacity > 0
      ? `${e.registered_count}/${e.capacity}${full ? " 🔴 تکمیل" : remaining !== null ? ` (${remaining} جا)` : ""}`
      : `${e.registered_count} (نامحدود)`;

  return (
    `📌 <b>${e.title}</b>\n${D}\n` +
    (e.description ? `📝 ${e.description}\n\n` : "") +
    `🗓 <b>زمان:</b> ${fmtDate(e.event_date)}\n` +
    (e.location ? `📍 <b>مکان:</b> ${e.location}\n` : "") +
    `👥 <b>ظرفیت:</b> ${capStr}`
  );
}

async function sendEventCard(ctx: any, ev: any, kb: InlineKeyboard) {
  const caption = eventCard(ev);
  if (ev.photo_file_id) {
    try {
      return await ctx.replyWithPhoto(ev.photo_file_id, {
        caption,
        parse_mode: "HTML",
        reply_markup: kb,
      });
    } catch (e) {
      console.error("Photo send failed:", e);
    }
  }
  return ctx.reply(caption, { parse_mode: "HTML", reply_markup: kb });
}

// ---- Register completion (shared) ----
async function completeRegistration(ctx: any, eventId: string, phone: string) {
  const full = await getEventWithCount(eventId);
  await clearState(ctx.from.id);

  const removeKb = { remove_keyboard: true } as const;

  if (!full) return ctx.reply("❌ ایونت پیدا نشد.", { reply_markup: removeKb });
  if (!full.is_active) return ctx.reply("❌ این ایونت غیرفعاله.", { reply_markup: removeKb });
  if (full.capacity > 0 && full.registered_count >= full.capacity)
    return ctx.reply("❌ ظرفیت تکمیل شده.", { reply_markup: removeKb });

  // تلاش برای ساخت کد یونیک (با retry در صورت برخورد)
  let lastError: any = null;
  for (let attempt = 0; attempt < 5; attempt++) {
    const code = generateCode(8);
    const { data, error } = await supabase
      .from("event_registrations")
      .insert({
        event_id: eventId,
        telegram_id: ctx.from.id,
        first_name: ctx.from.first_name,
        username: ctx.from.username ?? null,
        phone,
        code,
        reminded: false,
      })
      .select()
      .single();

    if (!error) {
      return ctx.reply(
        `✅ <b>ثبت‌نام موفق!</b>\n${D}\n\n` +
          `📌 <b>${full.title}</b>\n` +
          `🗓 ${fmtDate(full.event_date)}\n` +
          `📱 شماره: <code>${phone}</code>\n` +
          `🔐 کد ثبت‌نام: <code>${code}</code>\n\n` +
          `این کد رو برای ورود به ایونت نگه‌دار.`,
        { parse_mode: "HTML", reply_markup: removeKb }
      );
    }

    if (error.code === "23505") {
      const msg = (error.message || "") + " " + (error.details || "");
      if (msg.toLowerCase().includes("code")) {
        lastError = error;
        continue; // برخورد کد — دوباره تلاش
      }
      // برخورد (event_id, telegram_id)
      return ctx.reply("ℹ️ قبلاً توی این ایونت ثبت‌نام کردی.", { reply_markup: removeKb });
    }

    lastError = error;
    break;
  }

  return ctx.reply("❌ خطا: " + (lastError?.message ?? "unknown"), { reply_markup: removeKb });
}

// ---- Global middleware: فرم چندمرحله‌ای ----
bot.on("message:text", async (ctx, next) => {
  if (!ctx.from) return next();
  if (ctx.message.text.startsWith("/")) return next();

  const st = await getState(ctx.from.id);
  if (!st) return next();

  const data = st.data || {};
  const s = st.state;
  const text = ctx.message.text.trim();

  try {
    // ========== user state: دریافت شماره تلفن ==========
    if (s === "reg_phone") {
      if (!data.event_id) {
        await clearState(ctx.from.id);
        return next();
      }
      const phone = normalizePhone(text);
      if (!phone) {
        return ctx.reply("❌ شماره نامعتبره. لطفاً یک شماره معتبر بفرست یا از دکمه زیر استفاده کن.", {
          reply_markup: new Keyboard().requestContact("📱 ارسال شماره من").resized().oneTime(),
        });
      }
      return completeRegistration(ctx, data.event_id, phone);
    }

    // ========== admin states ==========
    if (!isAdmin(ctx.from.id)) return next();

    if (s === "new_event_title") {
      data.title = text;
      await setState(ctx.from.id, "new_event_description", data);
      return ctx.reply("✅ عنوان ثبت شد.\n\n📝 توضیحات رو بفرست (یا «-» برای رد کردن):", { reply_markup: cancelBtn() });
    }
    if (s === "new_event_description") {
      data.description = text === "-" ? null : text;
      await setState(ctx.from.id, "new_event_date", data);
      return ctx.reply("✅ ثبت شد.\n\n🗓 تاریخ و ساعت رو بفرست.\nمثال: <code>2026-05-01 18:30</code>", {
        parse_mode: "HTML",
        reply_markup: cancelBtn(),
      });
    }
    if (s === "new_event_date") {
      const d = new Date(text);
      if (isNaN(d.getTime()))
        return ctx.reply("❌ تاریخ نامعتبره. دوباره بفرست (مثال: 2026-05-01 18:30)", { reply_markup: cancelBtn() });
      data.event_date = d.toISOString();
      await setState(ctx.from.id, "new_event_location", data);
      return ctx.reply("✅ ثبت شد.\n\n📍 مکان رو بفرست (یا «-» برای رد کردن):", { reply_markup: cancelBtn() });
    }
    if (s === "new_event_location") {
      data.location = text === "-" ? null : text;
      await setState(ctx.from.id, "new_event_photo", data);
      return ctx.reply(
        "✅ ثبت شد.\n\n📸 حالا عکس ایونت رو بفرست.\n(یا لینک عکس، یا «-» برای رد کردن)",
        { reply_markup: cancelBtn() }
      );
    }
    if (s === "new_event_photo") {
      if (text === "-") {
        data.photo_file_id = null;
      } else if (/^https?:\/\//i.test(text)) {
        data.photo_file_id = text;
      } else {
        return ctx.reply("❌ لطفاً یک عکس، لینک عکس، یا «-» برای رد کردن بفرست.", { reply_markup: cancelBtn() });
      }
      await setState(ctx.from.id, "new_event_capacity", data);
      return ctx.reply("✅ ثبت شد.\n\n👥 ظرفیت رو بفرست (عدد). برای نامحدود بنویس <code>0</code>:", {
        parse_mode: "HTML",
        reply_markup: cancelBtn(),
      });
    }
    if (s === "new_event_capacity") {
      const cap = parseInt(text, 10);
      if (isNaN(cap) || cap < 0) return ctx.reply("❌ عدد نامعتبره. دوباره بفرست:", { reply_markup: cancelBtn() });
      data.capacity = cap;

      const { data: ins, error } = await supabase
        .from("events")
        .insert({
          title: data.title,
          description: data.description,
          event_date: data.event_date,
          location: data.location,
          capacity: cap,
          photo_file_id: data.photo_file_id ?? null,
          created_by: ctx.from.id,
        })
        .select()
        .single();

      await clearState(ctx.from.id);
      if (error) {
        console.error(error);
        return ctx.reply("❌ خطا: " + error.message);
      }
      const full = await getEventWithCount(ins.id);
      return sendEventCard(
        ctx,
        full,
        backAdmin()
      );
    }
  } catch (e: any) {
    console.error(e);
    return ctx.reply("❌ خطا: " + (e?.message ?? "unknown"));
  }
  return next();
});

// ---- دریافت عکس برای ایونت ----
bot.on("message:photo", async (ctx, next) => {
  if (!ctx.from || !isAdmin(ctx.from.id)) return next();
  const st = await getState(ctx.from.id);
  if (!st || st.state !== "new_event_photo") return next();

  const data = st.data || {};
  const photos = ctx.message.photo;
  const best = photos[photos.length - 1]; // بزرگ‌ترین سایز
  data.photo_file_id = best.file_id;
  await setState(ctx.from.id, "new_event_capacity", data);

  return ctx.reply("✅ عکس ثبت شد.\n\n👥 ظرفیت رو بفرست (عدد). برای نامحدود بنویس <code>0</code>:", {
    parse_mode: "HTML",
    reply_markup: cancelBtn(),
  });
});

// ---- دریافت شماره از دکمه contact ----
bot.on("message:contact", async (ctx, next) => {
  if (!ctx.from) return next();
  const st = await getState(ctx.from.id);
  if (!st || st.state !== "reg_phone") return next();
  const data = st.data || {};
  if (!data.event_id) {
    await clearState(ctx.from.id);
    return next();
  }
  const phone = normalizePhone(ctx.message.contact.phone_number);
  if (!phone) {
    return ctx.reply("❌ شماره نامعتبره. دوباره تلاش کن.");
  }
  return completeRegistration(ctx, data.event_id, phone);
});

// ---- List events (shared) ----
async function sendEventList(ctx: any) {
  const { data: events, error } = await supabase
    .from("events")
    .select("*")
    .eq("is_active", true)
    .order("event_date", { ascending: true });

  if (error) return ctx.reply("❌ خطا: " + error.message);
  if (!events || events.length === 0) {
    return ctx.reply("📭 هنوز هیچ ایونتی نیست.\nادمین می‌تونه از پنل، ایونت بسازه.", {
      reply_markup: backMain(),
    });
  }

  for (const ev of events) {
    const full = await getEventWithCount(ev.id);
    const isFull = full!.capacity > 0 && full!.registered_count >= full!.capacity;
    const kb = new InlineKeyboard();
    if (isFull) kb.text("🔴 ظرفیت تکمیل", "noop");
    else kb.text("✍️ ثبت‌نام", `reg_${ev.id}`);
    kb.row().text("🏠 منوی اصلی", "menu_main");
    await sendEventCard(ctx, full, kb);
  }
}

// ---- Callbacks ----
bot.callbackQuery("noop", (ctx) => ctx.answerCallbackQuery({ text: "ظرفیت تکمیل شده ❌" }));

bot.callbackQuery("menu_main", async (ctx) => {
  await ctx.answerCallbackQuery();
  const admin = ctx.from ? isAdmin(ctx.from.id) : false;
  await ctx
    .editMessageText(`🏠 <b>منوی اصلی</b>\n${D}\n\nاز گزینه‌های زیر انتخاب کن:`, {
      parse_mode: "HTML",
      reply_markup: mainMenu(admin),
    })
    .catch(() => ctx.reply("منوی اصلی", { reply_markup: mainMenu(admin) }));
});

bot.callbackQuery("menu_help", async (ctx) => {
  await ctx.answerCallbackQuery();
  const txt =
    `ℹ️ <b>راهنما</b>\n${D}\n\n` +
    `📅 <b>ایونت‌ها</b> — دیدن ایونت‌های فعال\n` +
    `📋 <b>ثبت‌نام‌های من</b> — ایونت‌هایی که ثبت‌نام کردی\n\n` +
    `👑 <b>دستورات ادمین:</b>\n` +
    `/admin — پنل ادمین\n` +
    `/new_event — ساخت ایونت\n` +
    `/cancel — لغو فرم در جریان`;
  await ctx
    .editMessageText(txt, { parse_mode: "HTML", reply_markup: backMain() })
    .catch(() => ctx.reply(txt, { parse_mode: "HTML", reply_markup: backMain() }));
});

bot.callbackQuery("menu_admin", async (ctx) => {
  await ctx.answerCallbackQuery();
  if (!ctx.from || !isAdmin(ctx.from.id)) return;
  await ctx
    .editMessageText(`👑 <b>پنل ادمین</b>\n${D}\n\nیه گزینه انتخاب کن:`, {
      parse_mode: "HTML",
      reply_markup: adminMenu(),
    })
    .catch(() => ctx.reply("پنل ادمین", { reply_markup: adminMenu() }));
});

bot.callbackQuery("list_events", async (ctx) => {
  await ctx.answerCallbackQuery();
  await sendEventList(ctx);
});

bot.callbackQuery("my_events", async (ctx) => {
  await ctx.answerCallbackQuery();
  if (!ctx.from) return;

  const { data, error } = await supabase
    .from("event_registrations")
    .select("event_id, code, phone, events(id, title, event_date, location, photo_file_id)")
    .eq("telegram_id", ctx.from.id);

  if (error) return ctx.reply("❌ " + error.message);
  if (!data || data.length === 0) {
    return ctx
      .editMessageText("📭 هنوز توی هیچ ایونتی ثبت‌نام نکردی.", { reply_markup: backMain() })
      .catch(() => ctx.reply("📭 هنوز توی هیچ ایونتی ثبت‌نام نکردی."));
  }

  await ctx
    .editMessageText(`📋 <b>ثبت‌نام‌های تو (${data.length})</b>\n${D}`, {
      parse_mode: "HTML",
      reply_markup: backMain(),
    })
    .catch(() => {});

  for (const r of data as any[]) {
    const ev = r.events;
    if (!ev) continue;
    const kb = new InlineKeyboard()
      .text("❌ لغو ثبت‌نام", `unreg_${ev.id}`)
      .row()
      .text("🏠 منوی اصلی", "menu_main");

    const caption =
      `📌 <b>${ev.title}</b>\n${D}\n` +
      `🗓 ${fmtDate(ev.event_date)}` +
      (ev.location ? `\n📍 ${ev.location}` : "") +
      (r.code ? `\n🔐 کد: <code>${r.code}</code>` : "") +
      (r.phone ? `\n📱 شماره: <code>${r.phone}</code>` : "");

    if (ev.photo_file_id) {
      await ctx
        .replyWithPhoto(ev.photo_file_id, { caption, parse_mode: "HTML", reply_markup: kb })
        .catch(() => ctx.reply(caption, { parse_mode: "HTML", reply_markup: kb }));
    } else {
      await ctx.reply(caption, { parse_mode: "HTML", reply_markup: kb });
    }
  }
});

// ثبت‌نام — شروع با گرفتن شماره
bot.callbackQuery(/^reg_(.+)$/, async (ctx) => {
  await ctx.answerCallbackQuery();
  if (!ctx.from) return;
  const eventId = ctx.match![1];

  const full = await getEventWithCount(eventId);
  if (!full) return ctx.reply("❌ ایونت پیدا نشد.");
  if (!full.is_active) return ctx.reply("❌ این ایونت غیرفعاله.");
  if (full.capacity > 0 && full.registered_count >= full.capacity)
    return ctx.reply("❌ ظرفیت تکمیل شده.");

  const { data: existing } = await supabase
    .from("event_registrations")
    .select("id")
    .eq("event_id", eventId)
    .eq("telegram_id", ctx.from.id)
    .maybeSingle();
  if (existing) return ctx.reply("ℹ️ قبلاً توی این ایونت ثبت‌نام کردی.");

  await setState(ctx.from.id, "reg_phone", { event_id: eventId });
  const kb = new Keyboard().requestContact("📱 ارسال شماره من").resized().oneTime();
  return ctx.reply(
    `📱 برای تکمیل ثبت‌نام در «${full.title}»، شماره تماست رو بفرست:\n\n(می‌تونی دکمه زیر رو بزنی یا خودت تایپ کنی)`,
    { reply_markup: kb }
  );
});

// لغو ثبت‌نام
bot.callbackQuery(/^unreg_(.+)$/, async (ctx) => {
  await ctx.answerCallbackQuery();
  if (!ctx.from) return;
  const eventId = ctx.match![1];
  const { error } = await supabase
    .from("event_registrations")
    .delete()
    .eq("event_id", eventId)
    .eq("telegram_id", ctx.from.id);
  if (error) return ctx.reply("❌ " + error.message);
  return ctx.reply("✅ ثبت‌نام لغو شد.");
});

// پنل ادمین — شروع ساخت ایونت
bot.callbackQuery("new_event", async (ctx) => {
  await ctx.answerCallbackQuery();
  if (!ctx.from || !isAdmin(ctx.from.id)) return;
  await clearState(ctx.from.id);
  await setState(ctx.from.id, "new_event_title", {});
  await ctx.reply("📝 <b>مرحله 1/6 — عنوان</b>\n\nعنوان ایونت رو بفرست:", {
    parse_mode: "HTML",
    reply_markup: cancelBtn(),
  });
});

bot.callbackQuery("cancel_create", async (ctx) => {
  await ctx.answerCallbackQuery();
  if (!ctx.from) return;
  await clearState(ctx.from.id);
  await ctx.reply("❌ ساخت ایونت لغو شد.", { reply_markup: adminMenu() });
});

// آمار
bot.callbackQuery("admin_stats", async (ctx) => {
  await ctx.answerCallbackQuery();
  if (!ctx.from || !isAdmin(ctx.from.id)) return;

  const { count: evCount } = await supabase.from("events").select("*", { count: "exact", head: true });
  const { count: regCount } = await supabase
    .from("event_registrations")
    .select("*", { count: "exact", head: true });
  const { data: recent } = await supabase
    .from("event_registrations")
    .select("registered_at")
    .gte("registered_at", new Date(Date.now() - 7 * 24 * 3600 * 1000).toISOString());

  const txt =
    `📊 <b>آمار کلی</b>\n${D}\n\n` +
    `📅 تعداد ایونت‌ها: <b>${evCount ?? 0}</b>\n` +
    `👥 کل ثبت‌نام‌ها: <b>${regCount ?? 0}</b>\n` +
    `🔥 ثبت‌نام‌های ۷ روز اخیر: <b>${recent?.length ?? 0}</b>`;

  await ctx
    .editMessageText(txt, { parse_mode: "HTML", reply_markup: backAdmin() })
    .catch(() => ctx.reply(txt, { parse_mode: "HTML", reply_markup: backAdmin() }));
});

// ---- CSV Export ----
function csvEscape(v: any): string {
  if (v == null) return "";
  const s = String(v);
  if (s.includes(",") || s.includes('"') || s.includes("\n") || s.includes("\r")) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

bot.callbackQuery("admin_export", async (ctx) => {
  await ctx.answerCallbackQuery({ text: "در حال ساخت فایل..." });
  if (!ctx.from || !isAdmin(ctx.from.id)) return;

  const { data, error } = await supabase
    .from("event_registrations")
    .select(
      "id, telegram_id, first_name, username, phone, code, registered_at, events(id, title, event_date)"
    )
    .order("registered_at", { ascending: false });

  if (error) return ctx.reply("❌ " + error.message);

  const headers = [
    "event_id",
    "event_title",
    "event_date",
    "telegram_id",
    "first_name",
    "username",
    "phone",
    "reg_code",
    "registered_at",
  ];

  const lines: string[] = [headers.join(",")];
  for (const r of (data as any[]) ?? []) {
    const ev = r.events || {};
    lines.push(
      [
        csvEscape(ev.id ?? ""),
        csvEscape(ev.title ?? ""),
        csvEscape(ev.event_date ?? ""),
        csvEscape(r.telegram_id),
        csvEscape(r.first_name),
        csvEscape(r.username ?? ""),
        csvEscape(r.phone ?? ""),
        csvEscape(r.code ?? ""),
        csvEscape(r.registered_at ?? ""),
      ].join(",")
    );
  }

  // BOM برای نمایش صحیح فارسی در Excel
  const csv = "\uFEFF" + lines.join("\r\n");
  const bytes = new TextEncoder().encode(csv);

  return ctx.replyWithDocument(new InputFile(bytes, `registrations_${Date.now()}.csv`), {
    caption: `📤 خروجی CSV — ${(data?.length ?? 0)} ردیف`,
    reply_markup: backAdmin(),
  });
});

// لیست حذف
bot.callbackQuery("admin_delete", async (ctx) => {
  await ctx.answerCallbackQuery();
  if (!ctx.from || !isAdmin(ctx.from.id)) return;

  const { data: events } = await supabase
    .from("events")
    .select("id, title, event_date")
    .order("event_date", { ascending: true });
  if (!events || events.length === 0) {
    return ctx
      .editMessageText("📭 ایونتی برای حذف نیست.", { reply_markup: backAdmin() })
      .catch(() => ctx.reply("📭 ایونتی نیست."));
  }

  await ctx
    .editMessageText(`🗑 <b>حذف ایونت</b>\n${D}\n\nروی ایونت بزن تا حذف شه:`, {
      parse_mode: "HTML",
      reply_markup: backAdmin(),
    })
    .catch(() => {});

  for (const ev of events) {
    const kb = new InlineKeyboard().text(`❌ حذف: ${ev.title.slice(0, 25)}`, `del_${ev.id}`);
    await ctx.reply(`📌 <b>${ev.title}</b>\n🗓 ${fmtDate(ev.event_date)}`, {
      parse_mode: "HTML",
      reply_markup: kb,
    });
  }
});

bot.callbackQuery(/^del_(.+)$/, async (ctx) => {
  await ctx.answerCallbackQuery();
  if (!ctx.from || !isAdmin(ctx.from.id)) return;
  const id = ctx.match![1];
  const { error } = await supabase.from("events").delete().eq("id", id);
  if (error) return ctx.reply("❌ " + error.message);
  return ctx
    .editMessageText("✅ ایونت حذف شد.", { reply_markup: backAdmin() })
    .catch(() => ctx.reply("✅ حذف شد."));
});

// ---- Commands ----
bot.command("start", async (ctx) => {
  const admin = ctx.from ? isAdmin(ctx.from.id) : false;
  const name = ctx.from?.first_name ?? "دوست عزیز";
  const txt =
    `👋 سلام <b>${name}</b>!\n${D}\n\n` +
    `به ربات <b>ثبت‌نام ایونت</b> خوش اومدی 🎉\n\n` +
    `از منوی زیر انتخاب کن:`;
  await ctx.reply(txt, { parse_mode: "HTML", reply_markup: mainMenu(admin) });
});

bot.command("menu", (ctx) => {
  const admin = ctx.from ? isAdmin(ctx.from.id) : false;
  return ctx.reply("🏠 منوی اصلی", { reply_markup: mainMenu(admin) });
});

bot.command("events", (ctx) => sendEventList(ctx));

bot.command("myevents", async (ctx) => {
  if (!ctx.from) return;
  const { data } = await supabase
    .from("event_registrations")
    .select("event_id, code, phone, events(id, title, event_date)")
    .eq("telegram_id", ctx.from.id);
  if (!data || data.length === 0) return ctx.reply("📭 هنوز ثبت‌نام نکردی.");
  let msg = `📋 <b>ثبت‌نام‌های تو (${data.length})</b>\n${D}\n\n`;
  (data as any[]).forEach((r, i) => {
    if (r.events) {
      msg += `${i + 1}. <b>${r.events.title}</b> — ${fmtDate(r.events.event_date)}`;
      if (r.code) msg += `\n   🔐 <code>${r.code}</code>`;
      msg += `\n\n`;
    }
  });
  await ctx.reply(msg, { parse_mode: "HTML", reply_markup: backMain() });
});

bot.command("admin", async (ctx) => {
  if (!ctx.from || !isAdmin(ctx.from.id)) return ctx.reply("⛔ دسترسی نداری.");
  await ctx.reply(`👑 <b>پنل ادمین</b>\n${D}`, { parse_mode: "HTML", reply_markup: adminMenu() });
});

bot.command("cancel", async (ctx) => {
  if (!ctx.from) return;
  await clearState(ctx.from.id);
  await ctx.reply("✅ لغو شد.", {
    reply_markup: { remove_keyboard: true },
  });
});

bot.command("new_event", async (ctx) => {
  if (!ctx.from || !isAdmin(ctx.from.id)) return;
  await clearState(ctx.from.id);
  await setState(ctx.from.id, "new_event_title", {});
  await ctx.reply("📝 <b>مرحله 1/6 — عنوان</b>\n\nعنوان ایونت رو بفرست:", {
    parse_mode: "HTML",
    reply_markup: cancelBtn(),
  });
});

// ---- Automatic reminders ----
async function runReminders() {
  const now = new Date();
  const in24h = new Date(now.getTime() + 24 * 3600 * 1000);

  const { data: events } = await supabase
    .from("events")
    .select("id, title, event_date, location")
    .eq("is_active", true)
    .gte("event_date", now.toISOString())
    .lte("event_date", in24h.toISOString());

  if (!events || events.length === 0) return { events: 0, sent: 0, failed: 0 };

  let sent = 0;
  let failed = 0;

  for (const ev of events) {
    const { data: regs } = await supabase
      .from("event_registrations")
      .select("id, telegram_id, code")
      .eq("event_id", ev.id)
      .eq("reminded", false);

    for (const r of regs ?? []) {
      try {
        await bot.api.sendMessage(
          r.telegram_id,
          `⏰ <b>یادآوری ایونت</b>\n${D}\n\n` +
            `📌 <b>${ev.title}</b>\n` +
            `🗓 ${fmtDate(ev.event_date)}` +
            (ev.location ? `\n📍 ${ev.location}` : "") +
            (r.code ? `\n\n🔐 کد ثبت‌نام: <code>${r.code}</code>` : "") +
            `\n\nمنتظرتیم! 👋`,
          { parse_mode: "HTML" }
        );
        await supabase.from("event_registrations").update({ reminded: true }).eq("id", r.id);
        sent++;
      } catch (e) {
        console.error("Reminder failed for", r.telegram_id, e);
        failed++;
      }
    }
  }

  return { events: events.length, sent, failed };
}

// ---- Exports ----
export const POST = webhookCallback(bot, "std/http");

// برای cron (Vercel / Deno / Cloudflare با پشتیبانی از GET)
// ?secret=... را ست کن و از cron-job.org یا pg_cron صدا بزن.
export const GET = async (req: Request) => {
  try {
    const url = new URL(req.url);
    const secret = url.searchParams.get("secret") ?? req.headers.get("x-cron-secret");
    if (!cronSecret || secret !== cronSecret) {
      return new Response("unauthorized", { status: 401 });
    }
    const result = await runReminders();
    return new Response(JSON.stringify(result), {
      headers: { "content-type": "application/json" },
    });
  } catch (e: any) {
    return new Response(JSON.stringify({ error: e?.message ?? "unknown" }), {
      status: 500,
      headers: { "content-type": "application/json" },
    });
  }
};