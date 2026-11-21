const DEFAULT_CONFIG = {
  ownerId: null,
  targetChatId: null,
  targetChatTitle: "",
  autoSendEnabled: true,
  scheduleTime: "09:00",
  lastSentDate: "",
  asbdavaniUrl: "https://asbdavani.app/racecards"
};

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (request.method === "GET" && url.pathname === "/") {
      const cfg = await getConfig(env);
      const cache = await getSiteCache(env, "asbdavani");
      return jsonRes({
        ok: true,
        bot: "AsbDavani Interactive Bot v2.1",
        kvConnected: Boolean(env.BOT_KV),
        tokenSet: Boolean(env.BOT_TOKEN),
        aiReady: hasAiKey(env),
        cachedRoundsCount: cache?.races?.length || 0,
        targetGroupSet: Boolean(cfg.targetChatId),
        scheduleTime: cfg.scheduleTime
      });
    }

    if (request.method === "GET" && url.pathname === "/setup") {
      return handleSetup(env, url);
    }

    if (request.method === "GET" && url.pathname === "/debug-asb") {
      const expected = env.SETUP_KEY || "1234";
      if (url.searchParams.get("key") !== expected) return textRes("Unauthorized", 403);
      const cfg = await getConfig(env);
      const scraped = await fetchSiteContent(cfg.asbdavaniUrl);
      const cache = await getSiteCache(env, "asbdavani");
      const rawRounds = [...new Set((scraped.text || "").match(/دور\s*\(?\d+\)?/g) || [])];
      return jsonRes({
        fetchOk: scraped.ok,
        textLength: scraped.text?.length || 0,
        rawRoundsFoundInHtml: rawRounds,
        cachedRounds: (cache?.races || []).map((r) => r.roundNumber),
        sampleStart: (scraped.text || "").slice(0, 600)
      });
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
    if (!cfg.autoSendEnabled) return;

    const { hhmm, dateStr } = getTehranNow();
    if (cfg.scheduleTime === hhmm && cfg.lastSentDate !== dateStr) {
      cfg.lastSentDate = dateStr;
      await saveConfig(env, cfg);
      ctx.waitUntil(
        (async () => {
          const res = await refreshAsbdavaniCache(env, cfg);
          if (res.ok && cfg.targetChatId) {
            await sendPublicSitesMenu(env, cfg.targetChatId);
          }
        })()
      );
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
    res.ok ? `✅ ربات به تلگرام متصل شد!\nآدرس: ${webhookUrl}` : `❌ خطا: ${JSON.stringify(res)}`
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
        `✅ گروه <b>${escapeHtml(cfg.targetChatTitle)}</b> ثبت شد!\nحالا با دستور <b>کورس</b> یا <b>/races</b> منوی دورها را باز کنید.`
      );
      return;
    }

    if (text === "کورس" || text === "کورس ها" || text === "/races") {
      await sendPublicSitesMenu(env, chat.id);
    }
    return;
  }

  if (chat.type !== "private") return;

  if (!cfg.ownerId && !env.OWNER_ID) {
    cfg.ownerId = msg.from.id;
    await saveConfig(env, cfg);
  }
  const isOwner = isBotOwner(env, cfg, msg.from.id);

  if (isOwner) {
    const pending = env.BOT_KV ? await env.BOT_KV.get(`state:${msg.from.id}`) : null;
    if (pending === "await_time" && !text.startsWith("/")) {
      await env.BOT_KV.delete(`state:${msg.from.id}`);
      const norm = normalizeTimeStr(text);
      if (!norm) {
        await sendText(env.BOT_TOKEN, chat.id, "❌ فرمت ساعت اشتباه است! مثال: <code>09:00</code> یا <code>10:30</code>");
        return;
      }
      cfg.scheduleTime = norm;
      await saveConfig(env, cfg);
      await sendText(env.BOT_TOKEN, chat.id, `✅ ساعت بروزرسانی و ارسال منوی روزانه روی <b>${norm}</b> تنظیم شد.`);
      await sendOwnerPanel(env, chat.id, cfg);
      return;
    }

    if (pending === "await_url" && !text.startsWith("/")) {
      await env.BOT_KV.delete(`state:${msg.from.id}`);
      let newUrl = text.trim();
      if (!/^https?:\/\//i.test(newUrl)) newUrl = `https://${newUrl}`;
      try {
        new URL(newUrl);
        cfg.asbdavaniUrl = newUrl;
        await saveConfig(env, cfg);
        await sendText(env.BOT_TOKEN, chat.id, `✅ لینک سایت تغییر کرد به:\n<code>${escapeHtml(newUrl)}</code>`);
        await sendOwnerPanel(env, chat.id, cfg);
      } catch {
        await sendText(env.BOT_TOKEN, chat.id, "❌ لینک واردشده معتبر نیست.");
      }
      return;
    }
  }

  if (text.startsWith("/start") || text === "پنل" || text === "/panel" || text === "کورس" || text === "/races") {
    if (isOwner) {
      await sendOwnerPanel(env, chat.id, cfg);
    } else {
      await sendPublicSitesMenu(env, chat.id);
    }
  }
}

async function handleCallback(env, ctx, cb) {
  const data = cb.data || "";
  const msg = cb.message;
  if (!msg || !msg.chat) return;

  const chatId = msg.chat.id;
  const cfg = await getConfig(env);
  const isOwner = isBotOwner(env, cfg, cb.from.id);

  if (data === "site:asbdavani") {
    await tg(env.BOT_TOKEN, "answerCallbackQuery", { callback_query_id: cb.id });
    let cache = await getSiteCache(env, "asbdavani");

    if (!cache || !Array.isArray(cache.races) || cache.races.length === 0) {
      await tg(env.BOT_TOKEN, "editMessageText", {
        chat_id: chatId,
        message_id: msg.message_id,
        text: "⏳ در حال دریافت لیست دورها از سایت <b>asbdavani.app</b>...",
        parse_mode: "HTML"
      });
      const res = await refreshAsbdavaniCache(env, cfg);
      if (!res.ok) {
        await tg(env.BOT_TOKEN, "editMessageText", {
          chat_id: chatId,
          message_id: msg.message_id,
          text: `⚠️ خطا در دریافت اطلاعات:\n${escapeHtml(res.error)}`,
          parse_mode: "HTML",
          reply_markup: { inline_keyboard: [[{ text: "🔙 بازگشت", callback_data: "back_sites" }]] }
        });
        return;
      }
      cache = res.cache;
    }

    await editToRoundsMenu(env, chatId, msg.message_id, cache, isOwner && msg.chat.type === "private");
    return;
  }

  if (data.startsWith("round:asbdavani:")) {
    const idx = parseInt(data.split(":")[2], 10);
    const cache = await getSiteCache(env, "asbdavani");
    const race = cache?.races?.[idx];
    if (!race) {
      await tg(env.BOT_TOKEN, "answerCallbackQuery", {
        callback_query_id: cb.id,
        text: "اطلاعات این دور قدیمی شده؛ لطفاً دکمه بروزرسانی را بزنید.",
        show_alert: true
      });
      return;
    }
    await tg(env.BOT_TOKEN, "answerCallbackQuery", { callback_query_id: cb.id });
    const msgText = formatRaceMessage(cache.eventTitle || "مسابقات اسبدوانی ایران", cfg.asbdavaniUrl, race);
    await sendLongText(env.BOT_TOKEN, chatId, msgText);
    return;
  }

  if (data === "back_sites") {
    await tg(env.BOT_TOKEN, "answerCallbackQuery", { callback_query_id: cb.id });
    if (isOwner && msg.chat.type === "private") {
      await editToOwnerPanel(env, chatId, msg.message_id, cfg);
    } else {
      await editToPublicSitesMenu(env, chatId, msg.message_id);
    }
    return;
  }

  if (!isOwner) {
    await tg(env.BOT_TOKEN, "answerCallbackQuery", {
      callback_query_id: cb.id,
      text: "این بخش فقط برای مدیر ربات است!",
      show_alert: true
    });
    return;
  }

  if (data === "admin_refresh:asbdavani") {
    await tg(env.BOT_TOKEN, "answerCallbackQuery", { callback_query_id: cb.id, text: "در حال بروزرسانی..." });
    await tg(env.BOT_TOKEN, "editMessageText", {
      chat_id: chatId,
      message_id: msg.message_id,
      text: "⏳ در حال دریافت جدیدترین جدول و دورها از <b>asbdavani.app</b>...",
      parse_mode: "HTML"
    });
    const res = await refreshAsbdavaniCache(env, cfg);
    if (!res.ok) {
      await tg(env.BOT_TOKEN, "editMessageText", {
        chat_id: chatId,
        message_id: msg.message_id,
        text: `❌ خطا در بروزرسانی:\n${escapeHtml(res.error)}`,
        parse_mode: "HTML",
        reply_markup: { inline_keyboard: [[{ text: "🔙 بازگشت", callback_data: "back_sites" }]] }
      });
      return;
    }
    await editToRoundsMenu(env, chatId, msg.message_id, res.cache, msg.chat.type === "private");
    return;
  }

  if (data === "admin_send_group") {
    if (!cfg.targetChatId) {
      await tg(env.BOT_TOKEN, "answerCallbackQuery", {
        callback_query_id: cb.id,
        text: "ابتدا ربات را در گروه ببرید و /setgroup بفرستید!",
        show_alert: true
      });
      return;
    }
    await tg(env.BOT_TOKEN, "answerCallbackQuery", { callback_query_id: cb.id, text: "ارسال شد ✅" });
    await sendPublicSitesMenu(env, cfg.targetChatId);
    await sendText(env.BOT_TOKEN, chatId, `✅ منوی دکمه‌ای کورس‌ها به گروه <b>${escapeHtml(cfg.targetChatTitle)}</b> ارسال شد.`);
    return;
  }

  if (data === "admin_set_time") {
    if (env.BOT_KV) await env.BOT_KV.put(`state:${cb.from.id}`, "await_time", { expirationTtl: 300 });
    await tg(env.BOT_TOKEN, "answerCallbackQuery", { callback_query_id: cb.id });
    await sendText(
      env.BOT_TOKEN,
      chatId,
      "🕒 ساعت بروزرسانی و ارسال خودکار روزانه (به وقت ایران) را بفرستید:\nمثال: <code>09:00</code> یا <code>10:30</code>"
    );
    return;
  }

  if (data === "admin_set_url") {
    if (env.BOT_KV) await env.BOT_KV.put(`state:${cb.from.id}`, "await_url", { expirationTtl: 300 });
    await tg(env.BOT_TOKEN, "answerCallbackQuery", { callback_query_id: cb.id });
    await sendText(
      env.BOT_TOKEN,
      chatId,
      `🔗 لینک فعلی:\n<code>${escapeHtml(cfg.asbdavaniUrl)}</code>\n\nلینک جدید را بفرستید:`
    );
    return;
  }

  if (data === "admin_toggle_auto") {
    cfg.autoSendEnabled = !cfg.autoSendEnabled;
    await saveConfig(env, cfg);
    await tg(env.BOT_TOKEN, "answerCallbackQuery", { callback_query_id: cb.id, text: "تغییر کرد ✅" });
    await editToOwnerPanel(env, chatId, msg.message_id, cfg);
  }
}

async function refreshAsbdavaniCache(env, cfg) {
  if (!hasAiKey(env)) {
    return { ok: false, error: "کلید هوش مصنوعی (GEMINI_API_KEY یا GROQ_API_KEY) در کلودفلر ثبت نشده است." };
  }
  const scraped = await fetchSiteContent(cfg.asbdavaniUrl);
  if (!scraped.ok) {
    return { ok: false, error: scraped.error };
  }
  const aiRes = await extractStructuredRaces(env, cfg.asbdavaniUrl, scraped.text);
  if (!aiRes.data) {
    return { ok: false, error: aiRes.error || "خطا در تحلیل داده‌های سایت" };
  }
  const races = Array.isArray(aiRes.data.races) ? aiRes.data.races : [];
  if (races.length === 0) {
    return { ok: false, error: aiRes.data.note || "هیچ دوری در صفحه پیدا نشد." };
  }
  races.sort((a, b) => (Number(a.roundNumber) || 0) - (Number(b.roundNumber) || 0));
  const cacheObj = {
    updatedAt: getTehranNow().fullStr,
    eventTitle: aiRes.data.eventTitle || "مسابقات اسبدوانی ایران",
    siteUrl: cfg.asbdavaniUrl,
    races
  };
  await saveSiteCache(env, "asbdavani", cacheObj);
  return { ok: true, cache: cacheObj };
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
    lines.push("⏳ لیست اسب‌های این دور هنوز در سایت ثبت نشده است.");
  } else {
    horses.forEach((h, idx) => {
      const numLabel = h.number ? `پیراهن ${h.number}` : "";
      const gateLabel = h.gate ? `دپار ${h.gate}` : "";
      const tags = [numLabel, gateLabel].filter(Boolean).join(" / ");
      const tagText = tags ? ` (${escapeHtml(tags)})` : "";

      lines.push(`<b>${idx + 1}. ${escapeHtml(h.name || "نامشخص")}</b>${tagText}`);
      lines.push(`👤 مالک: ${escapeHtml(h.owner || "نامشخص")}`);
      lines.push(`🧑‍🏫 مربی: ${escapeHtml(h.trainer || "نامشخص")}`);
      lines.push(`🏇 چابکسوار: ${escapeHtml(h.jockey || "نامشخص")}`);
      lines.push("");
    });
  }

  lines.push(`🔗 <a href="${escapeHtml(siteUrl)}">مشاهده در سایت</a>`);
  return lines.join("\n").trim();
}

async function editToRoundsMenu(env, chatId, msgId, cache, showRefreshBtn) {
  const rows = [];
  const races = cache.races || [];
  for (let i = 0; i < races.length; i += 2) {
    const row = [];
    const r1 = races[i];
    row.push({
      text: `🏁 دور ${r1.roundNumber || i + 1}${r1.time ? ` (${r1.time})` : ""}`,
      callback_data: `round:asbdavani:${i}`
    });
    if (i + 1 < races.length) {
      const r2 = races[i + 1];
      row.push({
        text: `🏁 دور ${r2.roundNumber || i + 2}${r2.time ? ` (${r2.time})` : ""}`,
        callback_data: `round:asbdavani:${i + 1}`
      });
    }
    rows.push(row);
  }

  if (showRefreshBtn) {
    rows.push([{ text: "🔄 بروزرسانی مجدد از سایت", callback_data: "admin_refresh:asbdavani" }]);
  }
  rows.push([{ text: "🔙 بازگشت", callback_data: "back_sites" }]);

  const text =
    `🇮🇷 <b>${escapeHtml(cache.eventTitle)}</b>\n` +
    `🕒 آخرین بروزرسانی: ${escapeHtml(cache.updatedAt || "امروز")}\n\n` +
    "👇 برای دریافت لیست اسب‌ها، روی شماره <b>دور</b> موردنظر بزنید:";

  await tg(env.BOT_TOKEN, "editMessageText", {
    chat_id: chatId,
    message_id: msgId,
    text,
    parse_mode: "HTML",
    reply_markup: { inline_keyboard: rows }
  });
}

async function sendPublicSitesMenu(env, chatId) {
  await tg(env.BOT_TOKEN, "sendMessage", {
    chat_id: chatId,
    text: "🐎 <b>برنامه کورس‌های اسبدوانی</b>\n\nبرای دیدن دورها، سایت موردنظر را انتخاب کنید:",
    parse_mode: "HTML",
    reply_markup: buildPublicSitesMarkup()
  });
}

async function editToPublicSitesMenu(env, chatId, msgId) {
  await tg(env.BOT_TOKEN, "editMessageText", {
    chat_id: chatId,
    message_id: msgId,
    text: "🐎 <b>برنامه کورس‌های اسبدوانی</b>\n\nبرای دیدن دورها، سایت موردنظر را انتخاب کنید:",
    parse_mode: "HTML",
    reply_markup: buildPublicSitesMarkup()
  });
}

function buildPublicSitesMarkup() {
  return {
    inline_keyboard: [
      [{ text: "🇮🇷 مسابقات ایران (asbdavani.app)", callback_data: "site:asbdavani" }]
    ]
  };
}

async function sendOwnerPanel(env, chatId, cfg) {
  const cache = await getSiteCache(env, "asbdavani");
  await tg(env.BOT_TOKEN, "sendMessage", {
    chat_id: chatId,
    text: buildOwnerPanelText(cfg, cache),
    parse_mode: "HTML",
    reply_markup: buildOwnerPanelMarkup(cfg)
  });
}

async function editToOwnerPanel(env, chatId, msgId, cfg) {
  const cache = await getSiteCache(env, "asbdavani");
  await tg(env.BOT_TOKEN, "editMessageText", {
    chat_id: chatId,
    message_id: msgId,
    text: buildOwnerPanelText(cfg, cache),
    parse_mode: "HTML",
    reply_markup: buildOwnerPanelMarkup(cfg)
  });
}

function buildOwnerPanelText(cfg, cache) {
  const groupText = cfg.targetChatId
    ? `✅ ${escapeHtml(cfg.targetChatTitle)}`
    : "❌ ثبت نشده (در گروه <b>/setgroup</b> بفرستید)";
  const cacheText = cache?.races?.length
    ? `✅ ${cache.races.length} دور ذخیره شده (${escapeHtml(cache.updatedAt)})`
    : "خالی (دکمه بروزرسانی را بزنید)";
  return (
    "🐎 <b>پنل مدیریت ربات کورس‌ها</b>\n\n" +
    `👥 <b>گروه مقصد:</b> ${groupText}\n` +
    `📦 <b>وضعیت کش ایران:</b> ${cacheText}\n` +
    `⏰ <b>ساعت خودکار روزانه:</b> ${cfg.scheduleTime} (${cfg.autoSendEnabled ? "روشن ✅" : "خاموش ❌"})`
  );
}

function buildOwnerPanelMarkup(cfg) {
  return {
    inline_keyboard: [
      [{ text: "🇮🇷 ورود به دورهای asbdavani.app", callback_data: "site:asbdavani" }],
      [
        { text: "🔄 بروزرسانی از سایت", callback_data: "admin_refresh:asbdavani" },
        { text: "📢 ارسال منو به گروه", callback_data: "admin_send_group" }
      ],
      [
        { text: `🕒 ساعت (${cfg.scheduleTime})`, callback_data: "admin_set_time" },
        { text: cfg.autoSendEnabled ? "⏸ خاموش خودکار" : "▶️ روشن خودکار", callback_data: "admin_toggle_auto" }
      ],
      [{ text: "🔗 تغییر لینک asbdavani", callback_data: "admin_set_url" }]
    ]
  };
}

async function fetchSiteContent(url) {
  try {
    const res = await fetch(url, {
      redirect: "follow",
      headers: {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36",
        "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "Accept-Language": "fa-IR,fa;q=0.9,en-US;q=0.7"
      }
    });
    if (!res.ok) {
      return { ok: false, error: `سایت پاسخ نداد (کد ${res.status})` };
    }
    const html = await res.text();
    const nextData = extractNextDataText(html);
    const cleaned = htmlToReadableText(html);
    const combined = nextData
      ? `--- STRUCTURED_NEXT_DATA ---\n${nextData.slice(0, 45000)}\n\n--- HTML_TEXT ---\n${cleaned.slice(0, 15000)}`
      : cleaned;

    if (combined.length < 220) {
      return { ok: false, error: "صفحه خالی است یا با جاوااسکریپت لود می‌شود." };
    }
    return { ok: true, text: combined.slice(0, 60000) };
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
        return JSON.stringify(parsed.props.pageProps);
      }
    } catch {}
  }

  const chunks = [];
  const marker = 'self.__next_f.push([1,"';
  let pos = 0;
  while (true) {
    const start = html.indexOf(marker, pos);
    if (start === -1) break;
    let i = start + marker.length;
    let escaped = false;
    while (i < html.length) {
      const ch = html[i];
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        break;
      }
      i++;
    }
    const rawLiteral = html.slice(start + marker.length, i);
    pos = i + 1;
    try {
      const decoded = JSON.parse(`"${rawLiteral}"`);
      if (/دور|مالک|مربی|چابکسوار|اسبدوانی|race|horse|jockey|trainer|owner/i.test(decoded)) {
        chunks.push(decoded);
      }
    } catch {}
  }
  return chunks.join("\n");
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

async function extractStructuredRaces(env, siteUrl, rawText) {
  const sys = `تو متخصص استخراج دقیق داده‌های مسابقات اسبدوانی ایران از سایت asbdavani.app هستی.
تمامی کورس‌ها (دور ۱، دور ۲، دور ۳، دور ۴، دور ۵، دور ۶ و هر تعداد که وجود دارد) را کامل از متن استخراج کن و هیچ دوری را جا نینداز!
دقیقاً فقط یک JSON معتبر مطابق ساختار زیر برگردان:
{
  "eventTitle": "عنوان رویداد، هفته، پیست و تاریخ (به فارسی)",
  "races": [
    {
      "roundNumber": 1,
      "title": "عنوان یا کلاس و نژاد کورس",
      "distance": "مثلاً 1200 متر",
      "time": "ساعت شروع یا خالی",
      "horses": [
        {
          "number": "شماره پیراهن یا ردیف",
          "gate": "شماره دپار یا خالی",
          "name": "نام اسب",
          "owner": "نام مالک",
          "trainer": "نام مربی",
          "jockey": "نام چابکسوار"
        }
      ]
    }
  ],
  "note": "اگر جدول اسب‌ها نبود توضیح کوتاه"
}
قوانین مهم:
1. ستون «مالک / مربی / چابکسوار» با جداکننده · از هم جدا شده است؛ به ترتیب اول مالک، دوم مربی و سوم چابکسوار است.
2. هیچ اسب یا اسمی را از خودت نساز؛ اگر در متن نبود مقدارش را "" بگذار.
3. تک‌تک دورهای موجود (مثل ۱ تا ۶ یا ۷) را کامل در آرایه races قرار بده.`;

  const user = `آدرس: ${siteUrl}\n\nداده‌های صفحه:\n${rawText}`;
  const res = await callBestAi(env, sys, user, 8192, true);
  if (!res.text) return { data: null, error: res.error };

  try {
    return { data: JSON.parse(extractPureJson(res.text)), error: null };
  } catch (err) {
    return { data: null, error: `خطای JSON: ${err.message}` };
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

async function callBestAi(env, systemPrompt, userPrompt, maxTokens, jsonMode = false) {
  let lastError = null;

  if (env.GEMINI_API_KEY) {
    const geminiModels = ["gemini-4-hydrogen", "gemini-3.5-flash-lite"];
    for (const model of geminiModels) {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;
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
        lastError = `Gemini ${model} (${res.status})`;
      }
    }
  }

  if (env.GROQ_API_KEY) {
    const res = await fetch("https://api.groq.com/openai/v1/chat/completions", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${env.GROQ_API_KEY.trim()}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        model: "qwen/qwen3.8-27b",
        reasoning_effort: "none",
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
      lastError = `Groq (${res.status})`;
    }
  }

  return { text: null, error: lastError || "خطای نامشخص" };
}

function isBotOwner(env, cfg, userId) {
  if (env.OWNER_ID) return String(userId) === String(env.OWNER_ID);
  if (cfg.ownerId) return String(userId) === String(cfg.ownerId);
  return false;
}

async function isOwnerOrGroupAdmin(env, cfg, chatId, userId) {
  if (isBotOwner(env, cfg, userId)) return true;
  const res = await tg(env.BOT_TOKEN, "getChatMember", { chat_id: chatId, user_id: userId });
  const status = res?.result?.status;
  return status === "creator" || status === "administrator";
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
  const realMm = String(d.getUTCMinutes()).padStart(2, "0");
  const dateStr = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`;
  return { hhmm: `${hh}:${mm}`, dateStr, fullStr: `${dateStr} ${hh}:${realMm}` };
}

function hasAiKey(env) {
  return Boolean(env.GEMINI_API_KEY || env.GROQ_API_KEY);
}

async function getConfig(env) {
  const base = { ...DEFAULT_CONFIG };
  if (!env.BOT_KV) return base;
  const raw = await env.BOT_KV.get("config:main");
  if (!raw) return base;
  try {
    return { ...base, ...JSON.parse(raw) };
  } catch {
    return base;
  }
}

async function saveConfig(env, cfg) {
  if (!env.BOT_KV) return;
  await env.BOT_KV.put("config:main", JSON.stringify(cfg));
}

async function getSiteCache(env, key) {
  if (!env.BOT_KV) return null;
  const raw = await env.BOT_KV.get(`cache:${key}`);
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

async function saveSiteCache(env, key, data) {
  if (!env.BOT_KV) return;
  await env.BOT_KV.put(`cache:${key}`, JSON.stringify(data));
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
