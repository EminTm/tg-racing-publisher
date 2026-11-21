const DEFAULT_CONFIG = {
  ownerId: null,
  targetChatId: null,
  targetChatTitle: "",
  autoSendEnabled: true,
  scheduleTime: "09:00",
  lastSentDate: "",
  sites: [
    {
      id: "asbdavani",
      name: "مسابقات ایران (AsbDavani)",
      url: "https://asbdavani.app/racecards"
    },
    {
      id: "tjk",
      name: "مسابقات ترکیه (TJK)",
      url: "https://www.tjk.org/TR/YarisSever/Info/Page/GunlukYarisProgrami"
    },
    {
      id: "unibet",
      name: "مسابقات اروپا (Unibet)",
      url: "https://www.unibet.nl/betting/racing"
    }
  ]
};

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (request.method === "GET" && url.pathname === "/") {
      const cfg = await getConfig(env);
      return jsonRes({
        ok: true,
        bot: "Horse Racing Auto-Publisher v1.2",
        kvConnected: Boolean(env.BOT_KV),
        tokenSet: Boolean(env.BOT_TOKEN),
        aiReady: hasAiKey(env),
        sitesCount: cfg.sites.length,
        targetGroupSet: Boolean(cfg.targetChatId),
        scheduleTime: cfg.scheduleTime
      });
    }

    if (request.method === "GET" && url.pathname === "/setup") {
      return handleSetup(env, url);
    }

    if (request.method === "POST" && (url.pathname === "/webhook" || url.pathname === "/")) {
      if (env.WEBHOOK_SECRET) {
        const hdr = request.headers.get("X-Telegram-Bot-Api-Secret-Token");
        if (hdr !== env.WEBHOOK_SECRET) return new Response("Unauthorized", { status: 401 });
      }
      try {
        const update = await request.json();
        if (update.callback_query) {
          await handleCallback(env, ctx, update.callback_query);
        } else if (update.message) {
          await handleMessage(env, update.message);
        }
      } catch (err) {
        console.error("Update error:", err);
      }
      return new Response("OK", { status: 200 });
    }

    return new Response("Not Found", { status: 404 });
  },

  async scheduled(controller, env, ctx) {
    if (!env.BOT_TOKEN || !env.BOT_KV) return;
    const cfg = await getConfig(env);
    if (!cfg.autoSendEnabled || !cfg.targetChatId) return;

    const { hhmm, dateStr } = getTehranNow();
    if (cfg.scheduleTime === hhmm && cfg.lastSentDate !== dateStr) {
      cfg.lastSentDate = dateStr;
      await saveConfig(env, cfg);
      ctx.waitUntil(publishAllSites(env, cfg, cfg.targetChatId, null));
    }
  }
};

async function handleSetup(env, url) {
  if (!env.BOT_TOKEN) return textRes("خطا: متغیر BOT_TOKEN ثبت نشده است.", 400);
  const expected = env.SETUP_KEY || "1234";
  if (url.searchParams.get("key") !== expected) return textRes("کلید راه‌اندازی اشتباه است.", 403);

  const webhookUrl = `${url.origin}/webhook`;
  const payload = {
    url: webhookUrl,
    allowed_updates: ["message", "callback_query"],
    drop_pending_updates: true
  };
  if (env.WEBHOOK_SECRET) payload.secret_token = env.WEBHOOK_SECRET;

  const res = await tg(env.BOT_TOKEN, "setWebhook", payload);
  return textRes(
    res.ok ? `✅ ربات کورس‌ها به تلگرام متصل شد!\nآدرس: ${webhookUrl}` : `❌ خطا: ${JSON.stringify(res)}`
  );
}

async function handleMessage(env, msg) {
  const chat = msg.chat;
  if (!chat || !msg.from) return;
  const text = (msg.text || "").trim();
  const cfg = await getConfig(env);

  if (chat.type === "group" || chat.type === "supergroup") {
    if (text === "/setgroup" || text === "ثبت گروه") {
      const allowed = await isOwnerOrGroupAdmin(env, cfg, chat.id, msg.from.id);
      if (!allowed) return;
      cfg.targetChatId = chat.id;
      cfg.targetChatTitle = chat.title || "گروه اسبدوانی";
      if (!cfg.ownerId) cfg.ownerId = msg.from.id;
      await saveConfig(env, cfg);
      await sendText(
        env.BOT_TOKEN,
        chat.id,
        `✅ این گروه (<b>${escapeHtml(cfg.targetChatTitle)}</b>) به عنوان گروه مقصد ارسال کورس‌ها ثبت شد!`
      );
    }
    return;
  }

  if (chat.type !== "private") return;

  if (!cfg.ownerId && !env.OWNER_ID) {
    cfg.ownerId = msg.from.id;
    await saveConfig(env, cfg);
  }
  const realOwner = env.OWNER_ID ? String(env.OWNER_ID) : String(cfg.ownerId);
  if (String(msg.from.id) !== realOwner) {
    await sendText(env.BOT_TOKEN, chat.id, "⛔ این ربات خصوصی است و فقط توسط مالک مدیریت می‌شود.");
    return;
  }

  const pendingState = env.BOT_KV ? await env.BOT_KV.get(`state:${msg.from.id}`) : null;
  if (pendingState === "await_site" && !text.startsWith("/")) {
    await env.BOT_KV.delete(`state:${msg.from.id}`);
    const parsed = parseSiteInput(text);
    if (!parsed) {
      await sendText(env.BOT_TOKEN, chat.id, "❌ لینک معتبر نیست! مثال:\n<code>کورس ایران | https://asbdavani.app/racecards</code>");
      return;
    }
    cfg.sites.push({ id: `s_${Date.now()}`, name: parsed.name, url: parsed.url });
    await saveConfig(env, cfg);
    await sendText(env.BOT_TOKEN, chat.id, `✅ سایت <b>${escapeHtml(parsed.name)}</b> اضافه شد.`);
    await sendMainPanel(env, chat.id, cfg);
    return;
  }

  if (pendingState === "await_time" && !text.startsWith("/")) {
    await env.BOT_KV.delete(`state:${msg.from.id}`);
    const norm = normalizeTimeStr(text);
    if (!norm) {
      await sendText(env.BOT_TOKEN, chat.id, "❌ فرمت ساعت اشتباه است! مثال درست: <code>09:30</code> یا <code>11:00</code>");
      return;
    }
    cfg.scheduleTime = norm;
    await saveConfig(env, cfg);
    await sendText(env.BOT_TOKEN, chat.id, `✅ ساعت ارسال خودکار روی <b>${norm}</b> به وقت ایران تنظیم شد.`);
    await sendMainPanel(env, chat.id, cfg);
    return;
  }

  if (text.startsWith("/start") || text === "پنل" || text === "/panel") {
    await sendMainPanel(env, chat.id, cfg);
  }
}

async function handleCallback(env, ctx, cb) {
  const data = cb.data || "";
  const msg = cb.message;
  if (!msg || msg.chat.type !== "private") return;

  const cfg = await getConfig(env);
  const realOwner = env.OWNER_ID ? String(env.OWNER_ID) : String(cfg.ownerId);
  if (String(cb.from.id) !== realOwner) {
    await tg(env.BOT_TOKEN, "answerCallbackQuery", { callback_query_id: cb.id, text: "مجاز نیست!", show_alert: true });
    return;
  }

  if (data === "panel_refresh") {
    await tg(env.BOT_TOKEN, "answerCallbackQuery", { callback_query_id: cb.id });
    await sendMainPanel(env, msg.chat.id, cfg);
    return;
  }

  if (data === "toggle_auto") {
    cfg.autoSendEnabled = !cfg.autoSendEnabled;
    await saveConfig(env, cfg);
    await tg(env.BOT_TOKEN, "answerCallbackQuery", { callback_query_id: cb.id, text: "به‌روزرسانی شد ✅" });
    await editMainPanel(env, msg.chat.id, msg.message_id, cfg);
    return;
  }

  if (data === "add_site") {
    if (env.BOT_KV) await env.BOT_KV.put(`state:${cb.from.id}`, "await_site", { expirationTtl: 300 });
    await tg(env.BOT_TOKEN, "answerCallbackQuery", { callback_query_id: cb.id });
    await sendText(
      env.BOT_TOKEN,
      msg.chat.id,
      "🌐 آدرس سایت جدید را بفرستید:\n<code>کورس دبی | https://example.com/races</code>\nیا فقط لینک:\n<code>https://example.com/races</code>"
    );
    return;
  }

  if (data === "set_time") {
    if (env.BOT_KV) await env.BOT_KV.put(`state:${cb.from.id}`, "await_time", { expirationTtl: 300 });
    await tg(env.BOT_TOKEN, "answerCallbackQuery", { callback_query_id: cb.id });
    await sendText(
      env.BOT_TOKEN,
      msg.chat.id,
      "🕒 ساعت ارسال روزانه به وقت ایران را بنویسید (دقیقه <code>00</code> یا <code>30</code> باشد).\nمثال: <code>09:00</code> یا <code>10:30</code>"
    );
    return;
  }

  if (data === "manage_sites") {
    await tg(env.BOT_TOKEN, "answerCallbackQuery", { callback_query_id: cb.id });
    await sendSitesPanel(env, msg.chat.id, cfg);
    return;
  }

  if (data.startsWith("del_site:")) {
    const id = data.split(":")[1];
    cfg.sites = cfg.sites.filter((s) => s.id !== id);
    await saveConfig(env, cfg);
    await tg(env.BOT_TOKEN, "answerCallbackQuery", { callback_query_id: cb.id, text: "سایت حذف شد 🗑" });
    await sendSitesPanel(env, msg.chat.id, cfg);
    return;
  }

  if (data.startsWith("run_site:")) {
    const id = data.split(":")[1];
    const site = cfg.sites.find((s) => s.id === id);
    if (!site) return;
    await tg(env.BOT_TOKEN, "answerCallbackQuery", { callback_query_id: cb.id, text: "در حال استخراج..." });
    const dest = cfg.targetChatId || msg.chat.id;
    ctx.waitUntil(publishSingleSite(env, site, dest, msg.chat.id, 0));
    return;
  }

  if (data === "run_all_now") {
    await tg(env.BOT_TOKEN, "answerCallbackQuery", { callback_query_id: cb.id, text: "شروع پردازش..." });
    const dest = cfg.targetChatId || msg.chat.id;
    ctx.waitUntil(publishAllSites(env, cfg, dest, msg.chat.id));
  }
}

async function publishAllSites(env, cfg, targetChatId, notifyOwnerChatId) {
  if (cfg.sites.length === 0) {
    if (notifyOwnerChatId) await sendText(env.BOT_TOKEN, notifyOwnerChatId, "❌ هیچ سایتی تعریف نشده است.");
    return;
  }
  if (notifyOwnerChatId) {
    await sendText(env.BOT_TOKEN, notifyOwnerChatId, `⏳ در حال بررسی ${cfg.sites.length} سایت و استخراج کورس‌ها با هوش مصنوعی...`);
  }
  for (let i = 0; i < cfg.sites.length; i++) {
    await publishSingleSite(env, cfg.sites[i], targetChatId, notifyOwnerChatId, i);
  }
}

async function publishSingleSite(env, site, targetChatId, notifyOwnerChatId, siteIndex = 0) {
  const scraped = await fetchSiteContent(site.url);
  if (!scraped.ok) {
    const errTxt = `⚠️ <b>${escapeHtml(site.name)}</b>\n${escapeHtml(scraped.error)}`;
    if (notifyOwnerChatId) await sendText(env.BOT_TOKEN, notifyOwnerChatId, errTxt);
    return;
  }

  if (!hasAiKey(env)) {
    const msg = "❌ کلید هوش مصنوعی (GEMINI_API_KEY یا GROQ_API_KEY) در کلودفلر ثبت نشده است.";
    if (notifyOwnerChatId) await sendText(env.BOT_TOKEN, notifyOwnerChatId, msg);
    return;
  }

  const aiRes = await extractStructuredRaces(env, site, scraped.text, siteIndex);
  if (!aiRes.data) {
    if (notifyOwnerChatId) {
      await sendText(
        env.BOT_TOKEN,
        notifyOwnerChatId,
        `❌ خطای هوش مصنوعی برای ${escapeHtml(site.name)}: ${escapeHtml(aiRes.error || "نامشخص")}`
      );
    }
    return;
  }

  const data = aiRes.data;
  const races = Array.isArray(data.races) ? data.races : [];

  if (races.length === 0) {
    const fallbackNote = data.note || "اطلاعات کامل کورس‌ها و اسب‌ها در صفحه اول سایت یافت نشد.";
    await sendText(
      env.BOT_TOKEN,
      targetChatId,
      `🐎 <b>${escapeHtml(site.name)}</b>\n🔗 ${escapeHtml(site.url)}\n\n${escapeHtml(fallbackNote)}`
    );
    if (notifyOwnerChatId && String(notifyOwnerChatId) !== String(targetChatId)) {
      await sendText(env.BOT_TOKEN, notifyOwnerChatId, `⚠️ برای <b>${escapeHtml(site.name)}</b> جدول اسب‌ها یافت نشد (پیام توضیحی ارسال شد).`);
    }
    return;
  }

  // ارسال هر دور به صورت یک پیام جداگانه
  for (let i = 0; i < races.length; i++) {
    const msgText = formatRaceMessage(data.eventTitle || site.name, site.url, races[i]);
    await sendLongText(env.BOT_TOKEN, targetChatId, msgText);
    if (i < races.length - 1) {
      await sleep(450);
    }
  }

  if (notifyOwnerChatId && String(notifyOwnerChatId) !== String(targetChatId)) {
    await sendText(
      env.BOT_TOKEN,
      notifyOwnerChatId,
      `✅ تعداد <b>${races.length} دور</b> از <b>${escapeHtml(site.name)}</b> به صورت جداگانه به گروه ارسال شد.`
    );
  }
}

function formatRaceMessage(eventTitle, siteUrl, race) {
  const roundNum = race.roundNumber || "؟";
  const metaParts = [race.title, race.distance, race.time ? `ساعت ${race.time}` : ""]
    .map((x) => String(x || "").trim())
    .filter(Boolean);

  const lines = [];
  lines.push(`🏁 <b>${escapeHtml(eventTitle)} — دور ${escapeHtml(roundNum)}</b>`);
  if (metaParts.length > 0) {
    lines.push(`📌 ${escapeHtml(metaParts.join(" | "))}`);
  }
  lines.push("");

  const horses = Array.isArray(race.horses) ? race.horses : [];
  if (horses.length === 0) {
    lines.push("⏳ لیست اسب‌های این دور هنوز در سایت باز نشده یا در صفحه اول نبود.");
  } else {
    horses.forEach((h, idx) => {
      const numLabel = h.number ? `پیراهن ${h.number}` : "";
      const gateLabel = h.gate ? `دپار ${h.gate}` : "";
      const tags = [numLabel, gateLabel].filter(Boolean).join(" / ");
      const tagText = tags ? ` (${escapeHtml(tags)})` : "";

      const name = h.name || "نامشخص";
      const owner = h.owner || "نامشخص";
      const trainer = h.trainer || "نامشخص";
      const jockey = h.jockey || "نامشخص";

      lines.push(`<b>${idx + 1}. ${escapeHtml(name)}</b>${tagText}`);
      lines.push(`👤 مالک: ${escapeHtml(owner)}`);
      lines.push(`🧑‍🏫 مربی: ${escapeHtml(trainer)}`);
      lines.push(`🏇 چابکسوار: ${escapeHtml(jockey)}`);
      lines.push("");
    });
  }

  lines.push(`🔗 <a href="${escapeHtml(siteUrl)}">مشاهده در سایت</a>`);
  return lines.join("\n").trim();
}

async function fetchSiteContent(url) {
  try {
    const res = await fetch(url, {
      redirect: "follow",
      headers: {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36",
        "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "Accept-Language": "fa-IR,fa;q=0.9,tr-TR;q=0.8,en-US;q=0.7"
      }
    });

    if (!res.ok) {
      return {
        ok: false,
        error: `سایت اجازه دسترسی مستقیم نداد (کد ${res.status}). این سایت به فاز ۲ (مرورگر Playwright) نیاز دارد.`
      };
    }

    const html = await res.text();
    const nextData = extractNextDataText(html);
    const cleaned = htmlToReadableText(html);

    const combined = nextData ? `${cleaned}\n\n--- NEXT_DATA ---\n${nextData}` : cleaned;

    if (
      combined.length < 220 ||
      /just a moment|enable javascript|attention required|cloudflare/i.test(cleaned.slice(0, 500))
    ) {
      return {
        ok: false,
        error: "محتوای این سایت با جاوااسکریپت لود می‌شود و با دریافت ساده خالی است؛ برای این سایت به فاز ۲ (مرورگر Playwright) نیاز داریم."
      };
    }

    return { ok: true, text: combined.slice(0, 42000) };
  } catch (err) {
    return { ok: false, error: `خطای شبکه: ${err.message}` };
  }
}

function extractNextDataText(html) {
  const m = /<script[^>]*id=["']__NEXT_DATA__["'][^>]*>([\s\S]*?)<\/script>/i.exec(html);
  if (m && m[1]) {
    try {
      const parsed = JSON.parse(m[1]);
      if (parsed?.props?.pageProps) {
        return JSON.stringify(parsed.props.pageProps).slice(0, 25000);
      }
    } catch {}
  }
  const chunks = [];
  const rscRegex = /self\.__next_f\.push\(\[1,"([\s\S]*?)"\]\)/g;
  let match;
  while ((match = rscRegex.exec(html)) !== null) {
    const chunk = match[1]
      .replace(/\\"/g, "\"")
      .replace(/\\n/g, "\n");
    if (/دور|مالک|مربی|چابکسوار|race|jockey|trainer/i.test(chunk)) {
      chunks.push(chunk);
    }
    if (chunks.join("\n").length > 22000) break;
  }
  return chunks.join("\n").slice(0, 22000);
}

function htmlToReadableText(html) {
  return html
    .replace(/<(script|style|noscript|svg|nav|footer|header)[\s\S]*?<\/\1>/gi, " ")
    .replace(/<\/tr>/gi, "\n")
    .replace(/<\/(td|th)>/gi, " || ")
    .replace(/<\/(a|span|div|p|li|h1|h2|h3|h4|section|article|strong|b|small)>/gi, " · ")
    .replace(/<br\s*\/?>/gi, " · ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/[ \t]+/g, " ")
    .replace(/(?:·\s*){2,}/g, "· ")
    .replace(/\n\s*\n+/g, "\n")
    .trim();
}

async function extractStructuredRaces(env, site, rawText, siteIndex = 0) {
  const sys = `تو متخصص استخراج دقیق داده‌های مسابقات اسبدوانی هستی.
متن زیر از سایت ${site.url} گرفته شده است.
تمامی کورس‌ها (دورها / Race / Yarış) را از متن استخراج کن و دقیقاً فقط یک JSON معتبر مطابق ساختار زیر برگردان (هیچ متن اضافه‌ای قبل یا بعد از JSON ننویس):
{
  "eventTitle": "عنوان رویداد و پیست و تاریخ (به فارسی)",
  "races": [
    {
      "roundNumber": 1,
      "title": "عنوان یا کلاس و نژاد کورس",
      "distance": "مثلاً 1200 متر",
      "time": "ساعت شروع کورس یا خالی",
      "horses": [
        {
          "number": "شماره پیراهن یا ردیف",
          "gate": "شماره دپار یا خالی",
          "name": "فقط نام اسب (بدون نام پدر و مادر اگر جداست)",
          "owner": "نام مالک",
          "trainer": "نام مربی",
          "jockey": "نام چابکسوار"
        }
      ]
    }
  ],
  "note": "اگر جدول اسب‌ها در این صفحه نبود، توضیح کوتاه به فارسی بنویس"
}
قوانین مهم:
1. ستون «مالک / مربی / چابکسوار» در سایت asbdavani.app با جداکننده · از هم جدا شده است؛ به ترتیب اول مالک، دوم مربی و سوم چابکسوار است. آن‌ها را دقیق تفکیک کن و با هم قاطی نکن.
2. هیچ اسب، مالک، مربی یا چابکسواری را از خودت حدس نزن و نساز؛ اگر در متن نبود مقدارش را "" بگذار.
3. اگر چندین دور در متن هست، همه را به ترتیب در آرایه races قرار بده.`;

  const user = `نام منبع: ${site.name}\nآدرس: ${site.url}\n\nداده‌های استخراج‌شده:\n${rawText}`;
  const res = await callBestAi(env, sys, user, 8192, siteIndex, true);
  if (!res.text) return { data: null, error: res.error };

  try {
    const pure = extractPureJson(res.text);
    const parsed = JSON.parse(pure);
    return { data: parsed, error: null };
  } catch (err) {
    return { data: null, error: `خطا در خواندن JSON خروجی هوش مصنوعی: ${err.message}` };
  }
}

function extractPureJson(raw) {
  const fence = "\u0060\u0060\u0060";
  let text = String(raw || "").trim();
  if (text.startsWith(fence)) {
    text = text.replace(/^\u0060\u0060\u0060(?:json)?/i, "").replace(/\u0060\u0060\u0060$/, "").trim();
  }
  const first = text.indexOf("{");
  const last = text.lastIndexOf("}");
  return first >= 0 && last > first ? text.slice(first, last + 1) : text;
}

async function callBestAi(env, systemPrompt, userPrompt, maxTokens, siteIndex = 0, jsonMode = false) {
  let lastError = null;

  if (env.GEMINI_API_KEY) {
    const url = "https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent";
    const res = await fetch(url, {
      method: "POST",
      headers: {
        "x-goog-api-key": env.GEMINI_API_KEY.trim(),
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        system_instruction: { parts: [{ text: systemPrompt }] },
        contents: [{ role: "user", parts: [{ text: userPrompt }] }],
        generationConfig: {
          maxOutputTokens: maxTokens,
          ...(jsonMode ? { responseMimeType: "application/json" } : {})
        }
      })
    });
    if (res.ok) {
      const data = await res.json();
      const parts = data?.candidates?.[0]?.content?.parts || [];
      const text = parts.filter((p) => !p.thought && p.text).map((p) => p.text).join("\n").trim();
      if (text) return { text, error: null };
    } else {
      lastError = `Gemini (${res.status})`;
    }
  }

  if (env.COHERE_API_KEY) {
    const res = await fetch("https://api.cohere.ai/compatibility/v1/chat/completions", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${env.COHERE_API_KEY.trim()}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        model: "command-a-plus-05-2026",
        temperature: 0.1,
        max_tokens: Math.min(maxTokens, 4096),
        ...(jsonMode ? { response_format: { type: "json_object" } } : {}),
        messages: [
          { role: "system", content: systemPrompt },
          { role: "user", content: userPrompt.slice(0, 24000) }
        ]
      })
    });
    if (res.ok) {
      const data = await res.json();
      const text = data?.choices?.[0]?.message?.content?.trim();
      if (text) return { text, error: null };
    } else {
      lastError = `Cohere (${res.status})`;
    }
  }

  if (env.GROQ_API_KEY) {
    const baseModels = [
      { id: "qwen/qwen3.8-27b", effort: "none" },
      { id: "openai/gpt-oss-120b", effort: "low" },
      { id: "openai/gpt-oss-20b", effort: "low" }
    ];
    const shift = siteIndex % baseModels.length;
    const rotated = [...baseModels.slice(shift), ...baseModels.slice(0, shift)];

    for (const m of rotated) {
      const res = await fetch("https://api.groq.com/openai/v1/chat/completions", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${env.GROQ_API_KEY.trim()}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          model: m.id,
          reasoning_effort: m.effort,
          temperature: 0.1,
          max_tokens: Math.min(maxTokens, 4096),
          ...(jsonMode ? { response_format: { type: "json_object" } } : {}),
          messages: [
            { role: "system", content: systemPrompt },
            { role: "user", content: userPrompt.slice(0, 6500) }
          ]
        })
      });
      if (res.ok) {
        const data = await res.json();
        const text = data?.choices?.[0]?.message?.content?.trim();
        if (text) return { text, error: null };
      } else {
        lastError = `Groq ${m.id} (${res.status})`;
        if (res.status !== 429) break;
      }
    }
  }

  return { text: null, error: lastError || "خطای نامشخص" };
}

async function sendMainPanel(env, chatId, cfg) {
  await tg(env.BOT_TOKEN, "sendMessage", {
    chat_id: chatId,
    text: buildPanelText(cfg),
    parse_mode: "HTML",
    reply_markup: buildMainPanelMarkup(cfg)
  });
}

async function editMainPanel(env, chatId, msgId, cfg) {
  await tg(env.BOT_TOKEN, "editMessageText", {
    chat_id: chatId,
    message_id: msgId,
    text: buildPanelText(cfg),
    parse_mode: "HTML",
    reply_markup: buildMainPanelMarkup(cfg)
  });
}

function buildPanelText(cfg) {
  const groupStatus = cfg.targetChatId
    ? `✅ ${escapeHtml(cfg.targetChatTitle)} (<code>${cfg.targetChatId}</code>)`
    : "❌ هنوز ثبت نشده (ربات را در گروه ادمین کنید و <b>/setgroup</b> بفرستید)";
  return (
    "🐎 <b>پنل ربات ارسال خودکار کورس‌های اسبدوانی</b>\n\n" +
    `👥 <b>گروه مقصد:</b> ${groupStatus}\n` +
    `🌐 <b>تعداد سایت‌ها:</b> ${cfg.sites.length}\n` +
    `⏰ <b>ساعت ارسال روزانه (ایران):</b> ${cfg.scheduleTime}\n` +
    `🔄 <b>ارسال خودکار:</b> ${cfg.autoSendEnabled ? "روشن ✅" : "خاموش ❌"}`
  );
}

function buildMainPanelMarkup(cfg) {
  return {
    inline_keyboard: [
      [{ text: "🚀 ارسال کورس‌ها همین الان", callback_data: "run_all_now" }],
      [
        { text: "🌐 مدیریت / تست سایت‌ها", callback_data: "manage_sites" },
        { text: "➕ افزودن سایت جدید", callback_data: "add_site" }
      ],
      [
        { text: `🕒 تغییر ساعت (${cfg.scheduleTime})`, callback_data: "set_time" },
        { text: cfg.autoSendEnabled ? "⏸ خاموش کردن خودکار" : "▶️ روشن کردن خودکار", callback_data: "toggle_auto" }
      ],
      [{ text: "🔄 بروزرسانی پنل", callback_data: "panel_refresh" }]
    ]
  };
}

async function sendSitesPanel(env, chatId, cfg) {
  if (cfg.sites.length === 0) {
    await sendText(env.BOT_TOKEN, chatId, "لیست سایت‌ها خالی است. از دکمه «➕ افزودن سایت جدید» استفاده کنید.");
    return;
  }
  const rows = cfg.sites.map((s) => [
    { text: `🚀 تست/ارسال: ${s.name.slice(0, 22)}`, callback_data: `run_site:${s.id}` },
    { text: "🗑 حذف", callback_data: `del_site:${s.id}` }
  ]);
  await tg(env.BOT_TOKEN, "sendMessage", {
    chat_id: chatId,
    text: "🌐 <b>لیست سایت‌های تعریف‌شده:</b>\nمی‌توانید تک‌تک تست کنید یا حذف نمایید:",
    parse_mode: "HTML",
    reply_markup: { inline_keyboard: rows }
  });
}

function parseSiteInput(text) {
  let name = "";
  let url = text.trim();
  if (text.includes("|")) {
    const parts = text.split("|");
    name = parts[0].trim();
    url = parts.slice(1).join("|").trim();
  }
  if (!/^https?:\/\//i.test(url)) url = `https://${url}`;
  try {
    const u = new URL(url);
    if (!name) name = u.hostname.replace(/^www\./, "");
    return { name, url: u.toString() };
  } catch {
    return null;
  }
}

function normalizeTimeStr(raw) {
  const m = /^(\d{1,2})(?::(\d{2}))?$/.exec(raw.trim());
  if (!m) return null;
  const h = parseInt(m[1], 10);
  const min = m[2] !== undefined ? parseInt(m[2], 10) : 0;
  if (h < 0 || h > 23 || min < 0 || min > 59) return null;
  const roundedMin = min >= 30 ? 30 : 0;
  return `${String(h).padStart(2, "0")}:${String(roundedMin).padStart(2, "0")}`;
}

function getTehranNow() {
  const d = new Date(Date.now() + 3.5 * 60 * 60 * 1000);
  const hh = String(d.getUTCHours()).padStart(2, "0");
  const mm = d.getUTCMinutes() >= 30 ? "30" : "00";
  const dateStr = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`;
  return { hhmm: `${hh}:${mm}`, dateStr };
}

function hasAiKey(env) {
  return Boolean(env.GEMINI_API_KEY || env.COHERE_API_KEY || env.GROQ_API_KEY);
}

async function isOwnerOrGroupAdmin(env, cfg, chatId, userId) {
  if (env.OWNER_ID && String(userId) === String(env.OWNER_ID)) return true;
  if (cfg.ownerId && String(userId) === String(cfg.ownerId)) return true;
  const res = await tg(env.BOT_TOKEN, "getChatMember", { chat_id: chatId, user_id: userId });
  const status = res?.result?.status;
  return status === "creator" || status === "administrator";
}

async function getConfig(env) {
  const base = { ...DEFAULT_CONFIG, sites: [...DEFAULT_CONFIG.sites] };
  if (!env.BOT_KV) return base;
  const raw = await env.BOT_KV.get("config:main");
  if (!raw) return base;
  try {
    const parsed = JSON.parse(raw);
    return {
      ...base,
      ...parsed,
      sites: Array.isArray(parsed.sites) ? parsed.sites : base.sites
    };
  } catch {
    return base;
  }
}

async function saveConfig(env, cfg) {
  if (!env.BOT_KV) return;
  await env.BOT_KV.put("config:main", JSON.stringify(cfg));
}

async function sendLongText(token, chatId, fullText) {
  const MAX = 3800;
  if (fullText.length <= MAX) {
    await sendText(token, chatId, fullText);
    return;
  }
  const lines = fullText.split("\n");
  let chunk = "";
  for (const line of lines) {
    if ((chunk + "\n" + line).length > MAX) {
      if (chunk.trim()) await sendText(token, chatId, chunk.trim());
      chunk = line;
    } else {
      chunk = chunk ? `${chunk}\n${line}` : line;
    }
  }
  if (chunk.trim()) await sendText(token, chatId, chunk.trim());
}

async function sendText(token, chatId, text) {
  return tg(token, "sendMessage", {
    chat_id: chatId,
    text,
    parse_mode: "HTML",
    disable_web_page_preview: true
  });
}

async function tg(token, method, body) {
  const res = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body)
  });
  return res.json();
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function escapeHtml(str) {
  return String(str || "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function textRes(text, status = 200) {
  return new Response(text, {
    status,
    headers: { "Content-Type": "text/plain; charset=utf-8" }
  });
}

function jsonRes(data, status = 200) {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8" }
  });
}
