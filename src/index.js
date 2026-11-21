const DEFAULT_CONFIG = {
  ownerId: null,
  targetChatId: null,
  targetChatTitle: "",
  autoSendEnabled: true,
  scheduleTime: "09:00",
  lastSentDate: "",
  asbdavaniUrl: "https://asbdavani.app/racecards",
  tjkUrl: "https://www.tjk.org/TR/YarisSever/Info/Page/GunlukYarisProgrami"
};

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (request.method === "GET" && url.pathname === "/") {
      const cfg = await getConfig(env);
      const asbCache = await getJsonKv(env, "cache:asbdavani");
      const tjkCities = await getJsonKv(env, "cache:tjk_cities");
      return jsonRes({
        ok: true,
        bot: "Racing Interactive Bot v3.0 (Iran + Turkey)",
        kvConnected: Boolean(env.BOT_KV),
        tokenSet: Boolean(env.BOT_TOKEN),
        aiReady: hasAiKey(env),
        iranCachedRounds: asbCache?.races?.length || 0,
        turkeyCachedCities: tjkCities?.cities?.length || 0,
        targetGroupSet: Boolean(cfg.targetChatId),
        scheduleTime: cfg.scheduleTime
      });
    }

    if (request.method === "GET" && url.pathname === "/setup") {
      return handleSetup(env, url);
    }

    if (request.method === "GET" && url.pathname === "/debug-tjk") {
      const expected = env.SETUP_KEY || "1234";
      if (url.searchParams.get("key") !== expected) return textRes("Unauthorized", 403);
      const cfg = await getConfig(env);
      const res = await fetchTjkCities(cfg.tjkUrl);
      let firstCityRaces = 0;
      let firstCitySample = "";
      if (res.ok && res.cities.length > 0) {
        const cityHtmlRes = await fetchRawHtml(res.cities[0].url);
        if (cityHtmlRes.ok) {
          const parsed = parseTjkHtmlTables(cityHtmlRes.html, res.cities[0].name);
          firstCityRaces = parsed.length;
          firstCitySample = htmlToReadableText(cityHtmlRes.html).slice(0, 500);
        }
      }
      return jsonRes({
        ok: res.ok,
        error: res.error || null,
        citiesCount: res.cities?.length || 0,
        cities: res.cities || [],
        firstCityParsedRaces: firstCityRaces,
        firstCitySample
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
          await refreshAsbdavaniCache(env, cfg);
          await refreshTjkCitiesCache(env, cfg);
          if (cfg.targetChatId) {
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
        `✅ گروه <b>${escapeHtml(cfg.targetChatTitle)}</b> ثبت شد!\nبا دستور <b>کورس</b> یا <b>/races</b> منوی دورها را باز کنید.`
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
      await sendText(env.BOT_TOKEN, chat.id, `✅ ساعت بروزرسانی روزانه روی <b>${norm}</b> تنظیم شد.`);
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
        await sendText(env.BOT_TOKEN, chat.id, `✅ لینک ایران تغییر کرد به:\n<code>${escapeHtml(newUrl)}</code>`);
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
  const isPrivateOwner = isOwner && msg.chat.type === "private";

  // --- بخش ایران (asbdavani.app) ---
  if (data === "site:asbdavani") {
    await tg(env.BOT_TOKEN, "answerCallbackQuery", { callback_query_id: cb.id });
    let cache = await getJsonKv(env, "cache:asbdavani");

    if (!cache || !Array.isArray(cache.races) || cache.races.length === 0) {
      await editMsg(env.BOT_TOKEN, chatId, msg.message_id, "⏳ در حال دریافت لیست دورها از <b>asbdavani.app</b>...");
      const res = await refreshAsbdavaniCache(env, cfg);
      if (!res.ok) {
        await editMsg(env.BOT_TOKEN, chatId, msg.message_id, `⚠️ خطا:\n${escapeHtml(res.error)}`, {
          inline_keyboard: [[{ text: "🔙 بازگشت", callback_data: "back_sites" }]]
        });
        return;
      }
      cache = res.cache;
    }

    await editToIranRoundsMenu(env, chatId, msg.message_id, cache, isPrivateOwner);
    return;
  }

  if (data.startsWith("round:asbdavani:")) {
    const idx = parseInt(data.split(":")[2], 10);
    const cache = await getJsonKv(env, "cache:asbdavani");
    const race = cache?.races?.[idx];
    if (!race) {
      await tg(env.BOT_TOKEN, "answerCallbackQuery", { callback_query_id: cb.id, text: "اطلاعات قدیمی است؛ بروزرسانی کنید.", show_alert: true });
      return;
    }
    await tg(env.BOT_TOKEN, "answerCallbackQuery", { callback_query_id: cb.id });
    const msgText = formatRaceMessage(cache.eventTitle || "مسابقات ایران", cfg.asbdavaniUrl, race);
    await sendLongText(env.BOT_TOKEN, chatId, msgText);
    return;
  }

  // --- بخش ترکیه (tjk.org) ---
  if (data === "site:tjk" || data === "back_tjk_cities") {
    await tg(env.BOT_TOKEN, "answerCallbackQuery", { callback_query_id: cb.id });
    const today = getTehranNow().dateStr;
    let tjkCache = await getJsonKv(env, "cache:tjk_cities");

    if (!tjkCache || tjkCache.dateStr !== today || !tjkCache.cities?.length) {
      await editMsg(env.BOT_TOKEN, chatId, msg.message_id, "⏳ در حال دریافت لیست پیست‌های امروز ترکیه از <b>tjk.org</b>...");
      const res = await refreshTjkCitiesCache(env, cfg);
      if (!res.ok) {
        await editMsg(env.BOT_TOKEN, chatId, msg.message_id, `⚠️ خطا در دریافت ترکیه:\n${escapeHtml(res.error)}`, {
          inline_keyboard: [[{ text: "🔙 بازگشت", callback_data: "back_sites" }]]
        });
        return;
      }
      tjkCache = res.cache;
    }

    await editToTjkCitiesMenu(env, chatId, msg.message_id, tjkCache, isPrivateOwner);
    return;
  }

  if (data.startsWith("tjk_city:")) {
    const cityIdx = parseInt(data.split(":")[1], 10);
    await tg(env.BOT_TOKEN, "answerCallbackQuery", { callback_query_id: cb.id });
    const citiesCache = await getJsonKv(env, "cache:tjk_cities");
    const city = citiesCache?.cities?.[cityIdx];
    if (!city) {
      await editMsg(env.BOT_TOKEN, chatId, msg.message_id, "⚠️ لیست شهرها بروز نیست؛ لطفاً بروزرسانی بزنید.", {
        inline_keyboard: [[{ text: "🔙 بازگشت", callback_data: "back_sites" }]]
      });
      return;
    }

    const today = getTehranNow().dateStr;
    let cityCache = await getJsonKv(env, `cache:tjk_city:${cityIdx}`);
    if (!cityCache || cityCache.dateStr !== today || cityCache.cityName !== city.name || !cityCache.races?.length) {
      await editMsg(env.BOT_TOKEN, chatId, msg.message_id, `⏳ در حال دریافت کورس‌های <b>${escapeHtml(city.name)}</b>...`);
      const res = await refreshTjkCityRaces(env, cityIdx, city);
      if (!res.ok) {
        await editMsg(env.BOT_TOKEN, chatId, msg.message_id, `⚠️ خطا در ${escapeHtml(city.name)}:\n${escapeHtml(res.error)}`, {
          inline_keyboard: [[{ text: "🔙 بازگشت به شهرها", callback_data: "back_tjk_cities" }]]
        });
        return;
      }
      cityCache = res.cache;
    }

    await editToTjkRoundsMenu(env, chatId, msg.message_id, cityIdx, cityCache, isPrivateOwner);
    return;
  }

  if (data.startsWith("tjk_round:")) {
    const parts = data.split(":");
    const cityIdx = parseInt(parts[1], 10);
    const roundIdx = parseInt(parts[2], 10);
    const cityCache = await getJsonKv(env, `cache:tjk_city:${cityIdx}`);
    const race = cityCache?.races?.[roundIdx];
    if (!race) {
      await tg(env.BOT_TOKEN, "answerCallbackQuery", { callback_query_id: cb.id, text: "اطلاعات این دور قدیمی است؛ شهر را بروزرسانی کنید.", show_alert: true });
      return;
    }
    await tg(env.BOT_TOKEN, "answerCallbackQuery", { callback_query_id: cb.id });
    const msgText = formatRaceMessage(cityCache.eventTitle, cityCache.siteUrl, race);
    await sendLongText(env.BOT_TOKEN, chatId, msgText);
    return;
  }

  if (data === "back_sites") {
    await tg(env.BOT_TOKEN, "answerCallbackQuery", { callback_query_id: cb.id });
    if (isPrivateOwner) {
      await editToOwnerPanel(env, chatId, msg.message_id, cfg);
    } else {
      await editToPublicSitesMenu(env, chatId, msg.message_id);
    }
    return;
  }

  // --- دکمه‌های مدیریتی مالک ---
  if (!isOwner) {
    await tg(env.BOT_TOKEN, "answerCallbackQuery", { callback_query_id: cb.id, text: "فقط برای مدیر ربات!", show_alert: true });
    return;
  }

  if (data === "admin_refresh:asbdavani") {
    await tg(env.BOT_TOKEN, "answerCallbackQuery", { callback_query_id: cb.id, text: "در حال بروزرسانی ایران..." });
    await editMsg(env.BOT_TOKEN, chatId, msg.message_id, "⏳ در حال دریافت کورس‌های جدید از <b>asbdavani.app</b>...");
    const res = await refreshAsbdavaniCache(env, cfg);
    if (!res.ok) {
      await editMsg(env.BOT_TOKEN, chatId, msg.message_id, `❌ خطا:\n${escapeHtml(res.error)}`, {
        inline_keyboard: [[{ text: "🔙 بازگشت", callback_data: "back_sites" }]]
      });
      return;
    }
    await editToIranRoundsMenu(env, chatId, msg.message_id, res.cache, isPrivateOwner);
    return;
  }

  if (data === "admin_refresh:tjk") {
    await tg(env.BOT_TOKEN, "answerCallbackQuery", { callback_query_id: cb.id, text: "در حال بروزرسانی ترکیه..." });
    await editMsg(env.BOT_TOKEN, chatId, msg.message_id, "⏳ در حال دریافت پیست‌های امروز از <b>tjk.org</b>...");
    const res = await refreshTjkCitiesCache(env, cfg);
    if (!res.ok) {
      await editMsg(env.BOT_TOKEN, chatId, msg.message_id, `❌ خطا:\n${escapeHtml(res.error)}`, {
        inline_keyboard: [[{ text: "🔙 بازگشت", callback_data: "back_sites" }]]
      });
      return;
    }
    await editToTjkCitiesMenu(env, chatId, msg.message_id, res.cache, isPrivateOwner);
    return;
  }

  if (data.startsWith("admin_refresh_tjk_city:")) {
    const cityIdx = parseInt(data.split(":")[1], 10);
    const citiesCache = await getJsonKv(env, "cache:tjk_cities");
    const city = citiesCache?.cities?.[cityIdx];
    if (!city) return;
    await tg(env.BOT_TOKEN, "answerCallbackQuery", { callback_query_id: cb.id, text: "در حال بروزرسانی شهر..." });
    await editMsg(env.BOT_TOKEN, chatId, msg.message_id, `⏳ در حال دریافت جدیدترین دورهای <b>${escapeHtml(city.name)}</b>...`);
    const res = await refreshTjkCityRaces(env, cityIdx, city);
    if (!res.ok) {
      await editMsg(env.BOT_TOKEN, chatId, msg.message_id, `❌ خطا:\n${escapeHtml(res.error)}`, {
        inline_keyboard: [[{ text: "🔙 بازگشت به شهرها", callback_data: "back_tjk_cities" }]]
      });
      return;
    }
    await editToTjkRoundsMenu(env, chatId, msg.message_id, cityIdx, res.cache, isPrivateOwner);
    return;
  }

  if (data === "admin_send_group") {
    if (!cfg.targetChatId) {
      await tg(env.BOT_TOKEN, "answerCallbackQuery", { callback_query_id: cb.id, text: "اول در گروه /setgroup بفرستید!", show_alert: true });
      return;
    }
    await tg(env.BOT_TOKEN, "answerCallbackQuery", { callback_query_id: cb.id, text: "ارسال شد ✅" });
    await sendPublicSitesMenu(env, cfg.targetChatId);
    await sendText(env.BOT_TOKEN, chatId, `✅ منوی دکمه‌ای (ایران + ترکیه) به گروه <b>${escapeHtml(cfg.targetChatTitle)}</b> ارسال شد.`);
    return;
  }

  if (data === "admin_set_time") {
    if (env.BOT_KV) await env.BOT_KV.put(`state:${cb.from.id}`, "await_time", { expirationTtl: 300 });
    await tg(env.BOT_TOKEN, "answerCallbackQuery", { callback_query_id: cb.id });
    await sendText(env.BOT_TOKEN, chatId, "🕒 ساعت بروزرسانی روزانه (به وقت ایران) را بفرستید:\nمثال: <code>09:00</code> یا <code>10:30</code>");
    return;
  }

  if (data === "admin_set_url") {
    if (env.BOT_KV) await env.BOT_KV.put(`state:${cb.from.id}`, "await_url", { expirationTtl: 300 });
    await tg(env.BOT_TOKEN, "answerCallbackQuery", { callback_query_id: cb.id });
    await sendText(env.BOT_TOKEN, chatId, `🔗 لینک فعلی ایران:\n<code>${escapeHtml(cfg.asbdavaniUrl)}</code>\n\nلینک جدید را بفرستید:`);
    return;
  }

  if (data === "admin_toggle_auto") {
    cfg.autoSendEnabled = !cfg.autoSendEnabled;
    await saveConfig(env, cfg);
    await tg(env.BOT_TOKEN, "answerCallbackQuery", { callback_query_id: cb.id, text: "تغییر کرد ✅" });
    await editToOwnerPanel(env, chatId, msg.message_id, cfg);
  }
}

// ================= منطق سایت ترکیه (TJK) =================

async function refreshTjkCitiesCache(env, cfg) {
  const res = await fetchTjkCities(cfg.tjkUrl);
  if (!res.ok) return res;
  const now = getTehranNow();
  const cacheObj = {
    dateStr: now.dateStr,
    updatedAt: now.fullStr,
    cities: res.cities
  };
  await setJsonKv(env, "cache:tjk_cities", cacheObj);
  return { ok: true, cache: cacheObj };
}

async function fetchTjkCities(tjkMainUrl) {
  const page = await fetchRawHtml(tjkMainUrl);
  if (!page.ok) return page;

  const html = page.html;
  const cities = [];
  const seenIds = new Set();

  // جستجوی لینک‌های شهرهای فعال امروز در صفحه اصلی برنامه روزانه TJK
  const linkRegex = /<a[^>]+href=["']([^"']*\/TR\/YarisSever\/Info\/Sehir\/GunlukYarisProgrami[^"']*)["'][^>]*>([\s\S]*?)<\/a>/gi;
  let m;
  while ((m = linkRegex.exec(html)) !== null) {
    const rawHref = m[1].replace(/&amp;/g, "&");
    const fullUrl = rawHref.startsWith("http") ? rawHref : `https://www.tjk.org${rawHref.startsWith("/") ? "" : "/"}${rawHref}`;
    try {
      const u = new URL(fullUrl);
      const sehirId = u.searchParams.get("SehirId") || "";
      const sehirAdi = u.searchParams.get("SehirAdi") || "";
      const innerText = m[2].replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
      const cityName = (sehirAdi || innerText || `پیست ${cities.length + 1}`).trim();
      const dedupKey = sehirId || cityName;
      if (dedupKey && !seenIds.has(dedupKey)) {
        seenIds.add(dedupKey);
        cities.push({ id: sehirId, name: cityName, url: u.toString() });
      }
    } catch {}
  }

  // اگر لینک با regex دیگر توی onclick یا مسیر نسبی بود
  if (cities.length === 0) {
    const urlOnlyRegex = /\/TR\/YarisSever\/Info\/Sehir\/GunlukYarisProgrami\?[^"'\s<>]+/gi;
    let uMatch;
    while ((uMatch = urlOnlyRegex.exec(html)) !== null) {
      const cleanPath = uMatch[0].replace(/&amp;/g, "&");
      const fullUrl = `https://www.tjk.org${cleanPath}`;
      try {
        const u = new URL(fullUrl);
        const sehirId = u.searchParams.get("SehirId") || "";
        const sehirAdi = u.searchParams.get("SehirAdi") || `پیست ${cities.length + 1}`;
        if (!seenIds.has(sehirId || sehirAdi)) {
          seenIds.add(sehirId || sehirAdi);
          cities.push({ id: sehirId, name: sehirAdi, url: u.toString() });
        }
      } catch {}
    }
  }

  // اگر صفحه مستقیم فقط یک پیست داشت
  if (cities.length === 0 && parseTjkHtmlTables(html, "مسابقات ترکیه").length > 0) {
    cities.push({ id: "main", name: "مسابقات امروز ترکیه", url: tjkMainUrl });
  }

  if (cities.length === 0) {
    return { ok: false, error: "امروز مسابقه‌ای در صفحه برنامه روزانه TJK پیدا نشد (یا ساختار صفحه دسترسی نداد)." };
  }

  return { ok: true, cities };
}

async function refreshTjkCityRaces(env, cityIdx, city) {
  const page = await fetchRawHtml(city.url);
  if (!page.ok) return page;

  let races = parseTjkHtmlTables(page.html, city.name);

  if (races.length === 0 && hasAiKey(env)) {
    const readable = htmlToReadableText(page.html).slice(0, 40000);
    const aiRes = await extractStructuredRaces(env, city.url, readable, `ترکیه — ${city.name}`);
    if (aiRes.data?.races?.length) {
      races = aiRes.data.races;
    }
  }

  if (races.length === 0) {
    return { ok: false, error: `هیچ دور و اسبی برای ${city.name} استخراج نشد.` };
  }

  races.sort((a, b) => (Number(a.roundNumber) || 0) - (Number(b.roundNumber) || 0));
  const now = getTehranNow();
  const cacheObj = {
    dateStr: now.dateStr,
    updatedAt: now.fullStr,
    cityName: city.name,
    eventTitle: `ترکیه — پیست ${city.name}`,
    siteUrl: city.url,
    races
  };
  await setJsonKv(env, `cache:tjk_city:${cityIdx}`, cacheObj);
  return { ok: true, cache: cacheObj };
}

function parseTjkHtmlTables(html, cityName) {
  const races = [];
  const tableRegex = /<table\b[^>]*>([\s\S]*?)<\/table>/gi;
  let match;
  let autoRound = 1;

  while ((match = tableRegex.exec(html)) !== null) {
    const tableHtml = match[1];
    const rowMatches = [...tableHtml.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)];
    if (rowMatches.length < 2) continue;

    let idxName = -1;
    let idxOwner = -1;
    let idxTrainer = -1;
    let idxJockey = -1;
    let idxGate = -1;
    let headerRowIdx = -1;

    for (let r = 0; r < Math.min(rowMatches.length, 3); r++) {
      const cells = [...rowMatches[r][1].matchAll(/<t[hd]\b[^>]*>([\s\S]*?)<\/t[hd]>/gi)]
        .map((c) => cleanCellText(c[1]));
      if (cells.length < 4) continue;

      const foundName = cells.findIndex((c) => /at\s*[iİı]sm[iİı]/i.test(c));
      const foundJockey = cells.findIndex((c) => /jokey/i.test(c));
      const foundOwner = cells.findIndex((c) => /sah[iİı]p/i.test(c));
      const foundTrainer = cells.findIndex((c) => /antren[oö]r/i.test(c));
      const foundGate = cells.findIndex((c) => /^st\.?$/i.test(c));

      if (foundName !== -1 && (foundJockey !== -1 || foundOwner !== -1)) {
        idxName = foundName;
        idxOwner = foundOwner;
        idxTrainer = foundTrainer;
        idxJockey = foundJockey;
        idxGate = foundGate;
        headerRowIdx = r;
        break;
      }
    }

    if (headerRowIdx === -1) continue;

    // استخراج عنوان و ساعت و مسافت کورس از بخش قبل از جدول
    const preHtml = html.slice(Math.max(0, match.index - 2800), match.index);
    const preText = cleanCellText(preHtml);
    const roundMatches = [...preText.matchAll(/(\d+)\.\s*Ko[sş]u/gi)];
    const roundNum = roundMatches.length > 0
      ? parseInt(roundMatches[roundMatches.length - 1][1], 10)
      : autoRound;

    const timeMatches = [...preText.matchAll(/Saat\s*[:：]?\s*(\d{1,2}[:.]\d{2})/gi)];
    const raceTime = timeMatches.length > 0
      ? timeMatches[timeMatches.length - 1][1].replace(".", ":")
      : "";

    const distMatches = [...preText.matchAll(/(\d{3,4})\s*(?:m\.?\s*)?(Çim|Kum|Sentetik)/gi)];
    let distance = "";
    if (distMatches.length > 0) {
      const lastD = distMatches[distMatches.length - 1];
      const surf = lastD[2].toLowerCase();
      const surfFa = surf.includes("çim") ? "چمن" : surf.includes("kum") ? "خاکی" : "سنتتیک";
      distance = `${lastD[1]} متر ${surfFa}`;
    }

    const horses = [];
    for (let r = headerRowIdx + 1; r < rowMatches.length; r++) {
      const cells = [...rowMatches[r][1].matchAll(/<t[hd]\b[^>]*>([\s\S]*?)<\/t[hd]>/gi)]
        .map((c) => cleanCellText(c[1]));
      if (cells.length <= idxName) continue;

      const rawHorse = cells[idxName] || "";
      if (!rawHorse || /toplam|koşmaz/i.test(rawHorse)) continue;

      const numAndName = /^(\d+)\s*[.\-)]\s*(.+)$/.exec(rawHorse);
      const horseNum = numAndName ? numAndName[1] : String(horses.length + 1);
      const horseName = numAndName ? numAndName[2].trim() : rawHorse;

      horses.push({
        number: horseNum,
        gate: idxGate >= 0 && cells[idxGate] ? cells[idxGate] : "",
        name: horseName,
        owner: idxOwner >= 0 && cells[idxOwner] ? cells[idxOwner] : "",
        trainer: idxTrainer >= 0 && cells[idxTrainer] ? cells[idxTrainer] : "",
        jockey: idxJockey >= 0 && cells[idxJockey] ? cells[idxJockey] : ""
      });
    }

    if (horses.length > 0) {
      races.push({
        roundNumber: roundNum,
        title: `پیست ${cityName}`,
        distance,
        time: raceTime,
        horses
      });
      autoRound = roundNum + 1;
    }
  }

  return races;
}

function cleanCellText(fragment) {
  return String(fragment || "")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/\s+/g, " ")
    .trim();
}

// ================= منطق سایت ایران (AsbDavani) =================

async function refreshAsbdavaniCache(env, cfg) {
  if (!hasAiKey(env)) {
    return { ok: false, error: "کلید هوش مصنوعی (GEMINI_API_KEY یا GROQ_API_KEY) ثبت نشده است." };
  }
  const page = await fetchRawHtml(cfg.asbdavaniUrl);
  if (!page.ok) return page;

  const nextData = extractNextDataText(page.html);
  const cleaned = htmlToReadableText(page.html);
  const combined = nextData
    ? `--- STRUCTURED_NEXT_DATA ---\n${nextData.slice(0, 45000)}\n\n--- HTML_TEXT ---\n${cleaned.slice(0, 15000)}`
    : cleaned;

  if (combined.length < 220) {
    return { ok: false, error: "صفحه خالی است یا با جاوااسکریپت لود می‌شود." };
  }

  const aiRes = await extractStructuredRaces(env, cfg.asbdavaniUrl, combined.slice(0, 60000), "مسابقات اسبدوانی ایران");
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
  await setJsonKv(env, "cache:asbdavani", cacheObj);
  return { ok: true, cache: cacheObj };
}

// ================= منوها و فرمت نمایش =================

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
    lines.push("⏳ لیست اسب‌های این دور هنوز ثبت نشده است.");
  } else {
    horses.forEach((h, idx) => {
      const numLabel = h.number ? `شماره ${h.number}` : "";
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

async function editToIranRoundsMenu(env, chatId, msgId, cache, showRefreshBtn) {
  const rows = buildRoundRows(cache.races || [], "round:asbdavani:");
  if (showRefreshBtn) {
    rows.push([{ text: "🔄 بروزرسانی مجدد ایران", callback_data: "admin_refresh:asbdavani" }]);
  }
  rows.push([{ text: "🔙 بازگشت", callback_data: "back_sites" }]);

  const text =
    `🇮🇷 <b>${escapeHtml(cache.eventTitle)}</b>\n` +
    `🕒 آخرین بروزرسانی: ${escapeHtml(cache.updatedAt || "امروز")}\n\n` +
    "👇 روی شماره <b>دور</b> موردنظر بزنید:";
  await editMsg(env.BOT_TOKEN, chatId, msgId, text, { inline_keyboard: rows });
}

async function editToTjkCitiesMenu(env, chatId, msgId, tjkCache, showRefreshBtn) {
  const rows = [];
  const cities = tjkCache.cities || [];
  for (let i = 0; i < cities.length; i += 2) {
    const row = [{ text: `🏟 ${cities[i].name}`, callback_data: `tjk_city:${i}` }];
    if (i + 1 < cities.length) {
      row.push({ text: `🏟 ${cities[i + 1].name}`, callback_data: `tjk_city:${i + 1}` });
    }
    rows.push(row);
  }
  if (showRefreshBtn) {
    rows.push([{ text: "🔄 بروزرسانی شهرهای ترکیه", callback_data: "admin_refresh:tjk" }]);
  }
  rows.push([{ text: "🔙 بازگشت", callback_data: "back_sites" }]);

  const text =
    `🇹🇷 <b>مسابقات امروز ترکیه (TJK)</b>\n` +
    `🕒 بروزرسانی: ${escapeHtml(tjkCache.updatedAt || "امروز")}\n\n` +
    "👇 پیست / شهر موردنظر را انتخاب کنید:";
  await editMsg(env.BOT_TOKEN, chatId, msgId, text, { inline_keyboard: rows });
}

async function editToTjkRoundsMenu(env, chatId, msgId, cityIdx, cityCache, showRefreshBtn) {
  const rows = buildRoundRows(cityCache.races || [], `tjk_round:${cityIdx}:`);
  if (showRefreshBtn) {
    rows.push([{ text: `🔄 بروزرسانی ${cityCache.cityName}`, callback_data: `admin_refresh_tjk_city:${cityIdx}` }]);
  }
  rows.push([{ text: "🔙 بازگشت به شهرهای ترکیه", callback_data: "back_tjk_cities" }]);

  const text =
    `🇹🇷 <b>${escapeHtml(cityCache.eventTitle)}</b>\n` +
    `🕒 بروزرسانی: ${escapeHtml(cityCache.updatedAt || "امروز")}\n\n` +
    "👇 روی شماره <b>دور</b> موردنظر بزنید:";
  await editMsg(env.BOT_TOKEN, chatId, msgId, text, { inline_keyboard: rows });
}

function buildRoundRows(races, prefix) {
  const rows = [];
  for (let i = 0; i < races.length; i += 2) {
    const row = [];
    const r1 = races[i];
    row.push({
      text: `🏁 دور ${r1.roundNumber || i + 1}${r1.time ? ` (${r1.time})` : ""}`,
      callback_data: `${prefix}${i}`
    });
    if (i + 1 < races.length) {
      const r2 = races[i + 1];
      row.push({
        text: `🏁 دور ${r2.roundNumber || i + 2}${r2.time ? ` (${r2.time})` : ""}`,
        callback_data: `${prefix}${i + 1}`
      });
    }
    rows.push(row);
  }
  return rows;
}

async function sendPublicSitesMenu(env, chatId) {
  await tg(env.BOT_TOKEN, "sendMessage", {
    chat_id: chatId,
    text: "🐎 <b>برنامه کورس‌های اسبدوانی</b>\n\nکشور / سایت موردنظر را انتخاب کنید:",
    parse_mode: "HTML",
    reply_markup: buildPublicSitesMarkup()
  });
}

async function editToPublicSitesMenu(env, chatId, msgId) {
  await editMsg(
    env.BOT_TOKEN,
    chatId,
    msgId,
    "🐎 <b>برنامه کورس‌های اسبدوانی</b>\n\nکشور / سایت موردنظر را انتخاب کنید:",
    buildPublicSitesMarkup()
  );
}

function buildPublicSitesMarkup() {
  return {
    inline_keyboard: [
      [{ text: "🇮🇷 مسابقات ایران (asbdavani.app)", callback_data: "site:asbdavani" }],
      [{ text: "🇹🇷 مسابقات ترکیه (tjk.org)", callback_data: "site:tjk" }]
    ]
  };
}

async function sendOwnerPanel(env, chatId, cfg) {
  const asbCache = await getJsonKv(env, "cache:asbdavani");
  const tjkCache = await getJsonKv(env, "cache:tjk_cities");
  await tg(env.BOT_TOKEN, "sendMessage", {
    chat_id: chatId,
    text: buildOwnerPanelText(cfg, asbCache, tjkCache),
    parse_mode: "HTML",
    reply_markup: buildOwnerPanelMarkup(cfg)
  });
}

async function editToOwnerPanel(env, chatId, msgId, cfg) {
  const asbCache = await getJsonKv(env, "cache:asbdavani");
  const tjkCache = await getJsonKv(env, "cache:tjk_cities");
  await editMsg(env.BOT_TOKEN, chatId, msgId, buildOwnerPanelText(cfg, asbCache, tjkCache), buildOwnerPanelMarkup(cfg));
}

function buildOwnerPanelText(cfg, asbCache, tjkCache) {
  const groupText = cfg.targetChatId
    ? `✅ ${escapeHtml(cfg.targetChatTitle)}`
    : "❌ ثبت نشده (در گروه <b>/setgroup</b> بفرستید)";
  const iranText = asbCache?.races?.length ? `✅ ${asbCache.races.length} دور` : "خالی";
  const trText = tjkCache?.cities?.length ? `✅ ${tjkCache.cities.length} شهر` : "خالی";
  return (
    "🐎 <b>پنل مدیریت ربات کورس‌ها</b>\n\n" +
    `👥 <b>گروه مقصد:</b> ${groupText}\n` +
    `🇮🇷 <b>کش ایران:</b> ${iranText}  |  🇹🇷 <b>کش ترکیه:</b> ${trText}\n` +
    `⏰ <b>ساعت خودکار:</b> ${cfg.scheduleTime} (${cfg.autoSendEnabled ? "روشن ✅" : "خاموش ❌"})`
  );
}

function buildOwnerPanelMarkup(cfg) {
  return {
    inline_keyboard: [
      [
        { text: "🇮🇷 دورهای ایران", callback_data: "site:asbdavani" },
        { text: "🇹🇷 پیست‌های ترکیه", callback_data: "site:tjk" }
      ],
      [
        { text: "🔄 آپدیت ایران", callback_data: "admin_refresh:asbdavani" },
        { text: "🔄 آپدیت ترکیه", callback_data: "admin_refresh:tjk" }
      ],
      [{ text: "📢 ارسال منو به گروه", callback_data: "admin_send_group" }],
      [
        { text: `🕒 ساعت (${cfg.scheduleTime})`, callback_data: "admin_set_time" },
        { text: cfg.autoSendEnabled ? "⏸ خاموش خودکار" : "▶️ روشن خودکار", callback_data: "admin_toggle_auto" }
      ],
      [{ text: "🔗 تغییر لینک ایران", callback_data: "admin_set_url" }]
    ]
  };
}

// ================= ابزارهای دریافت و هوش مصنوعی =================

async function fetchRawHtml(url) {
  try {
    const res = await fetch(url, {
      redirect: "follow",
      headers: {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36",
        "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "Accept-Language": "tr-TR,tr;q=0.9,fa-IR,fa;q=0.8,en-US;q=0.7"
      }
    });
    if (!res.ok) return { ok: false, error: `سایت پاسخ نداد (کد ${res.status})` };
    const html = await res.text();
    return { ok: true, html };
  } catch (err) {
    return { ok: false, error: `خطای شبکه: ${err.message}` };
  }
}

function extractNextDataText(html) {
  const m = /<script[^>]*id=["']__NEXT_DATA__["'][^>]*>([\s\S]*?)<\/script>/i.exec(html);
  if (m && m[1]) {
    try {
      const parsed = JSON.parse(m[1]);
      if (parsed?.props?.pageProps) return JSON.stringify(parsed.props.pageProps);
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
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') break;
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

async function extractStructuredRaces(env, siteUrl, rawText, defaultTitle) {
  const sys = `تو متخصص استخراج دقیق داده‌های مسابقات اسبدوانی هستی.
تمامی کورس‌ها (دور ۱، دور ۲، دور ۳، ... تا آخر) را کامل از متن استخراج کن و دقیقاً فقط یک JSON معتبر برگردان:
{
  "eventTitle": "${defaultTitle}",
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
1. اگر متن فارسی است و ستون «مالک / مربی / چابکسوار» با · جدا شده، به ترتیب اول مالک، دوم مربی و سوم چابکسوار است.
2. اگر متن ترکی (TJK) است: At İsmi=اسم اسب، Sahip=مالک، Antrenör=مربی، Jokey=چابکسوار، St=دپار.
3. هیچ اسب یا اسمی را از خودت نساز و همه دورها را کامل قرار بده.`;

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
        headers: { "x-goog-api-key": env.GEMINI_API_KEY.trim(), "Content-Type": "application/json" },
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
      headers: { Authorization: `Bearer ${env.GROQ_API_KEY.trim()}`, "Content-Type": "application/json" },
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

async function getJsonKv(env, key) {
  if (!env.BOT_KV) return null;
  const raw = await env.BOT_KV.get(key);
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

async function setJsonKv(env, key, data) {
  if (!env.BOT_KV) return;
  await env.BOT_KV.put(key, JSON.stringify(data));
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

async function editMsg(token, chatId, messageId, text, replyMarkup) {
  const payload = {
    chat_id: chatId,
    message_id: messageId,
    text,
    parse_mode: "HTML",
    disable_web_page_preview: true
  };
  if (replyMarkup) payload.reply_markup = replyMarkup;
  return tg(token, "editMessageText", payload);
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
