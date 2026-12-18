const RENDER_VERSION = "v4-turkmenyurt";
const BRAND_TEXT = "مجموعه: ترکمن یورت";
const SCRATCH_RE = /خط\s*خورده|حذف\s*شده|انصراف|نمی\s*دود|ko[sş]maz|non[\s-]*runner|scratched|withdrawn/i;

const DEFAULT_CONFIG = {
  ownerId: null,
  targetChatId: null,
  targetChatTitle: "",
  autoSendEnabled: true,
  imageMode: true,
  scheduleTime: "09:00",
  lastSentDate: "",
  asbdavaniUrl: "https://asbdavani.app/racecards",
  tjkUrl: "https://www.tjk.org/TR/YarisSever/Info/Page/GunlukYarisProgrami",
  intlUrl: "https://www.sportinglife.com/racing/racecards"
};

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (request.method === "GET" && url.pathname === "/") {
      const cfg = await getConfig(env);
      const [asb, tjk, intl] = await Promise.all([
        getJsonKv(env, "cache:asbdavani"),
        getJsonKv(env, "cache:tjk_cities"),
        getJsonKv(env, "cache:intl_meetings")
      ]);
      return jsonRes({
        ok: true,
        bot: "Racing Bot v5.4 (Image + AGF + Scratched + Tehran Time)",
        kvConnected: Boolean(env.BOT_KV),
        tokenSet: Boolean(env.BOT_TOKEN),
        aiReady: hasAiKey(env),
        imageRendererReady: Boolean(env.IMAGE_RENDER_URL),
        imageMode: cfg.imageMode !== false,
        iranRounds: asb?.races?.length || 0,
        turkeyCities: tjk?.cities?.length || 0,
        intlMeetings: intl?.meetings?.length || 0,
        targetGroupSet: Boolean(cfg.targetChatId),
        scheduleTime: cfg.scheduleTime
      });
    }

    if (request.method === "GET" && url.pathname === "/setup") return handleSetup(env, url);

    if (request.method === "GET" && url.pathname === "/debug-image") {
      if (url.searchParams.get("key") !== (env.SETUP_KEY || "1234")) return textRes("Unauthorized", 403);
      const renderUrl = (env.IMAGE_RENDER_URL || "").trim();
      if (!renderUrl) return jsonRes({ ok: false, error: "IMAGE_RENDER_URL در کلودفلر ثبت نشده است." });
      try {
        const headers = { "Content-Type": "application/json" };
        if (env.RENDER_SECRET) headers["x-render-secret"] = env.RENDER_SECRET;
        const r = await fetch(renderUrl, {
          method: "POST",
          headers,
          signal: AbortSignal.timeout(15000),
          body: JSON.stringify({
            eventTitle: "تست ارتباط",
            roundNumber: 1,
            time: "14:00",
            brand: BRAND_TEXT,
            horses: [{ number: "1", gate: "1", name: "تست", owner: "مالک", trainer: "مربی", jockey: "چابکسوار", agf: "%40(1)" }]
          })
        });
        const ct = r.headers.get("content-type") || "";
        if (ct.includes("image")) {
          const buf = await r.arrayBuffer();
          return jsonRes({ ok: true, status: r.status, contentType: ct, imageBytes: buf.byteLength });
        }
        return jsonRes({ ok: false, status: r.status, contentType: ct, bodyPreview: (await r.text()).slice(0, 350) });
      } catch (e) {
        return jsonRes({ ok: false, error: e.message });
      }
    }

    if (request.method === "POST" && (url.pathname === "/webhook" || url.pathname === "/")) {
      if (env.WEBHOOK_SECRET && request.headers.get("X-Telegram-Bot-Api-Secret-Token") !== env.WEBHOOK_SECRET) {
        return new Response("Unauthorized", { status: 401 });
      }
      try {
        const update = await request.json();
        if (update.callback_query) {
          ctx.waitUntil(handleCallback(env, update.callback_query).catch((err) => console.error("Callback error:", err)));
        } else if (update.message) {
          ctx.waitUntil(handleMessage(env, update.message).catch((err) => console.error("Message error:", err)));
        }
      } catch (err) {
        console.error("Update parse error:", err);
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
      ctx.waitUntil((async () => {
        await refreshAsbdavaniCache(env, cfg);
        await refreshTjkCitiesCache(env, cfg);
        await refreshIntlMeetingsCache(env, cfg);
        if (cfg.targetChatId) await sendPublicSitesMenu(env, cfg.targetChatId);
      })());
    }
  }
};

async function handleSetup(env, url) {
  if (!env.BOT_TOKEN) return textRes("خطا: BOT_TOKEN ثبت نشده است.", 400);
  if (url.searchParams.get("key") !== (env.SETUP_KEY || "1234")) return textRes("کلید اشتباه است.", 403);
  const webhookUrl = `${url.origin}/webhook`;
  const payload = { url: webhookUrl, allowed_updates: ["message", "callback_query"], drop_pending_updates: true };
  if (env.WEBHOOK_SECRET) payload.secret_token = env.WEBHOOK_SECRET;
  const res = await tg(env.BOT_TOKEN, "setWebhook", payload);
  return textRes(res.ok ? `✅ ربات متصل شد!\n${webhookUrl}` : `❌ خطا: ${JSON.stringify(res)}`);
}

async function handleMessage(env, msg) {
  const chat = msg.chat;
  if (!chat || !msg.from) return;
  const text = (msg.text || "").trim();
  const cfg = await getConfig(env);

  if (chat.type === "group" || chat.type === "supergroup") {
    if (text === "/setgroup" || text === "ثبت گروه") {
      if (!(await isOwnerOrGroupAdmin(env, cfg, chat.id, msg.from.id))) return;
      cfg.targetChatId = chat.id;
      cfg.targetChatTitle = chat.title || "گروه اسبدوانی";
      if (!cfg.ownerId) cfg.ownerId = msg.from.id;
      await saveConfig(env, cfg);
      await sendText(env.BOT_TOKEN, chat.id, `✅ گروه <b>${escapeHtml(cfg.targetChatTitle)}</b> ثبت شد!\nبا دستور <b>کورس</b> منو را باز کنید.`);
    } else if (text === "کورس" || text === "کورس ها" || text === "/races") {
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

  if (isOwner && env.BOT_KV) {
    const pending = await env.BOT_KV.get(`state:${msg.from.id}`);
    if (pending === "await_time" && !text.startsWith("/")) {
      await env.BOT_KV.delete(`state:${msg.from.id}`);
      const norm = normalizeTimeStr(text);
      if (!norm) return sendText(env.BOT_TOKEN, chat.id, "❌ فرمت ساعت اشتباه است! مثال: <code>09:00</code>");
      cfg.scheduleTime = norm;
      await saveConfig(env, cfg);
      await sendText(env.BOT_TOKEN, chat.id, `✅ ساعت روزانه روی <b>${norm}</b> تنظیم شد.`);
      return sendOwnerPanel(env, chat.id, cfg);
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
        return sendOwnerPanel(env, chat.id, cfg);
      } catch {
        return sendText(env.BOT_TOKEN, chat.id, "❌ لینک نامعتبر است.");
      }
    }
  }

  if (text.startsWith("/start") || text === "پنل" || text === "/panel" || text === "کورس" || text === "/races") {
    if (isOwner) await sendOwnerPanel(env, chat.id, cfg);
    else await sendPublicSitesMenu(env, chat.id);
  }
}

async function handleCallback(env, cb) {
  const data = cb.data || "";
  const msg = cb.message;
  if (!msg || !msg.chat) return;
  const chatId = msg.chat.id;
  const cfg = await getConfig(env);
  const isOwner = isBotOwner(env, cfg, cb.from.id);
  const isPrivateOwner = isOwner && msg.chat.type === "private";

  if (data === "site:asbdavani") {
    await ack(env, cb.id);
    let cache = await getJsonKv(env, "cache:asbdavani");
    if (!cache?.races?.length) {
      await editMsg(env.BOT_TOKEN, chatId, msg.message_id, "⏳ در حال دریافت دورهای <b>asbdavani.app</b>...");
      const res = await refreshAsbdavaniCache(env, cfg);
      if (!res.ok) return editErr(env, chatId, msg.message_id, res.error, "back_sites");
      cache = res.cache;
    }
    return editToIranRoundsMenu(env, chatId, msg.message_id, cache, isPrivateOwner);
  }

  if (data.startsWith("round:asbdavani:")) {
    const idx = parseInt(data.split(":")[2], 10);
    const cache = await getJsonKv(env, "cache:asbdavani");
    const race = cache?.races?.[idx];
    if (!race) return ack(env, cb.id, "اطلاعات قدیمی است؛ بروزرسانی کنید.", true);
    await ack(env, cb.id, "در حال ارسال...");
    return sendRaceOutput(env, cfg, chatId, isPrivateOwner, cache.eventTitle || "مسابقات ایران", cfg.asbdavaniUrl, race, async (fid) => {
      race.photoFileId = fid;
      race.renderVersion = RENDER_VERSION;
      await setJsonKv(env, "cache:asbdavani", cache);
    });
  }

  if (data === "site:tjk" || data === "back_tjk_cities") {
    await ack(env, cb.id);
    const today = getTehranNow().dateStr;
    let tjkCache = await getJsonKv(env, "cache:tjk_cities");
    if (!tjkCache || tjkCache.dateStr !== today || !tjkCache.cities?.length) {
      await editMsg(env.BOT_TOKEN, chatId, msg.message_id, "⏳ در حال دریافت پیست‌های امروز ترکیه...");
      const res = await refreshTjkCitiesCache(env, cfg);
      if (!res.ok) return editErr(env, chatId, msg.message_id, res.error, "back_sites");
      tjkCache = res.cache;
    }
    return editToTjkCitiesMenu(env, chatId, msg.message_id, tjkCache, isPrivateOwner);
  }

  if (data.startsWith("tjk_city:")) {
    const cityIdx = parseInt(data.split(":")[1], 10);
    await ack(env, cb.id);
    const city = (await getJsonKv(env, "cache:tjk_cities"))?.cities?.[cityIdx];
    if (!city) return;
    const today = getTehranNow().dateStr;
    let cityCache = await getJsonKv(env, `cache:tjk_city:${cityIdx}`);
    if (!cityCache || cityCache.dateStr !== today || cityCache.cityName !== city.name || !cityCache.races?.length) {
      await editMsg(env.BOT_TOKEN, chatId, msg.message_id, `⏳ در حال دریافت کورس‌های <b>${escapeHtml(city.name)}</b>...`);
      const res = await refreshTjkCityRaces(env, cityIdx, city);
      if (!res.ok) return editErr(env, chatId, msg.message_id, res.error, "back_tjk_cities");
      cityCache = res.cache;
    }
    return editToTjkRoundsMenu(env, chatId, msg.message_id, cityIdx, cityCache, isPrivateOwner);
  }

  if (data.startsWith("tjk_round:")) {
    const [, cIdx, rIdx] = data.split(":");
    const cityCache = await getJsonKv(env, `cache:tjk_city:${cIdx}`);
    const race = cityCache?.races?.[parseInt(rIdx, 10)];
    if (!race) return ack(env, cb.id, "دور قدیمی است؛ بروزرسانی کنید.", true);
    await ack(env, cb.id, "در حال ارسال...");
    return sendRaceOutput(env, cfg, chatId, isPrivateOwner, cityCache.eventTitle, cityCache.siteUrl, race, async (fid) => {
      race.photoFileId = fid;
      race.renderVersion = RENDER_VERSION;
      await setJsonKv(env, `cache:tjk_city:${cIdx}`, cityCache);
    });
  }

  if (data === "site:intl" || data === "back_intl_cities") {
    await ack(env, cb.id);
    const today = getTehranNow().dateStr;
    let intlCache = await getJsonKv(env, "cache:intl_meetings");
    if (!intlCache || intlCache.dateStr !== today || !intlCache.meetings?.length) {
      await editMsg(env.BOT_TOKEN, chatId, msg.message_id, "⏳ در حال دریافت پیست‌های امروز اروپا و بین‌الملل...");
      const res = await refreshIntlMeetingsCache(env, cfg);
      if (!res.ok) return editErr(env, chatId, msg.message_id, res.error, "back_sites");
      intlCache = res.cache;
    }
    return editToIntlMeetingsMenu(env, chatId, msg.message_id, intlCache, isPrivateOwner);
  }

  if (data.startsWith("intl_city:")) {
    const mIdx = parseInt(data.split(":")[1], 10);
    await ack(env, cb.id);
    const meeting = (await getJsonKv(env, "cache:intl_meetings"))?.meetings?.[mIdx];
    if (meeting) return editToIntlRacesMenu(env, chatId, msg.message_id, mIdx, meeting);
    return;
  }

  if (data.startsWith("intl_round:")) {
    const [, mIdxStr, rIdxStr] = data.split(":");
    const mIdx = parseInt(mIdxStr, 10);
    const rIdx = parseInt(rIdxStr, 10);
    const meeting = (await getJsonKv(env, "cache:intl_meetings"))?.meetings?.[mIdx];
    const raceStub = meeting?.races?.[rIdx];
    if (!raceStub) return ack(env, cb.id, "دور قدیمی است؛ بروزرسانی کنید.", true);
    await ack(env, cb.id, "در حال آماده‌سازی دور...");

    const today = getTehranNow().dateStr;
    const cacheKey = `cache:intl_race:${mIdx}:${rIdx}`;
    let raceCache = await getJsonKv(env, cacheKey);
    if (!raceCache || raceCache.dateStr !== today || raceCache.raceUrl !== raceStub.url || !raceCache.race?.horses?.length) {
      const res = await fetchAndParseSingleIntlRace(env, meeting, raceStub, rIdx);
      if (!res.ok) return sendText(env.BOT_TOKEN, chatId, `⚠️ خطا در ${escapeHtml(meeting.name)}:\n${escapeHtml(res.error)}`);
      raceCache = { dateStr: today, raceUrl: raceStub.url, race: res.race };
      await setJsonKv(env, cacheKey, raceCache);
    }
    return sendRaceOutput(env, cfg, chatId, isPrivateOwner, `اروپا/بین‌الملل — ${meeting.name}`, raceStub.url, raceCache.race, async (fid) => {
      raceCache.race.photoFileId = fid;
      raceCache.race.renderVersion = RENDER_VERSION;
      await setJsonKv(env, cacheKey, raceCache);
    });
  }

  if (data === "back_sites") {
    await ack(env, cb.id);
    return isPrivateOwner ? editToOwnerPanel(env, chatId, msg.message_id, cfg) : editToPublicSitesMenu(env, chatId, msg.message_id);
  }

  if (!isOwner) return ack(env, cb.id, "فقط برای مدیر ربات!", true);

  if (data === "admin_refresh:asbdavani") {
    await ack(env, cb.id, "بروزرسانی ایران...");
    await editMsg(env.BOT_TOKEN, chatId, msg.message_id, "⏳ در حال دریافت کورس‌های ایران...");
    const res = await refreshAsbdavaniCache(env, cfg);
    return res.ok ? editToIranRoundsMenu(env, chatId, msg.message_id, res.cache, isPrivateOwner) : editErr(env, chatId, msg.message_id, res.error, "back_sites");
  }

  if (data === "admin_refresh:tjk") {
    await ack(env, cb.id, "بروزرسانی ترکیه...");
    await editMsg(env.BOT_TOKEN, chatId, msg.message_id, "⏳ در حال دریافت پیست‌های ترکیه...");
    const res = await refreshTjkCitiesCache(env, cfg);
    return res.ok ? editToTjkCitiesMenu(env, chatId, msg.message_id, res.cache, isPrivateOwner) : editErr(env, chatId, msg.message_id, res.error, "back_sites");
  }

  if (data === "admin_refresh:intl") {
    await ack(env, cb.id, "بروزرسانی اروپا...");
    await editMsg(env.BOT_TOKEN, chatId, msg.message_id, "⏳ در حال دریافت پیست‌های اروپا...");
    const res = await refreshIntlMeetingsCache(env, cfg);
    return res.ok ? editToIntlMeetingsMenu(env, chatId, msg.message_id, res.cache, isPrivateOwner) : editErr(env, chatId, msg.message_id, res.error, "back_sites");
  }

  if (data.startsWith("admin_refresh_tjk_city:")) {
    const cityIdx = parseInt(data.split(":")[1], 10);
    const city = (await getJsonKv(env, "cache:tjk_cities"))?.cities?.[cityIdx];
    if (!city) return;
    await ack(env, cb.id, "بروزرسانی شهر...");
    await editMsg(env.BOT_TOKEN, chatId, msg.message_id, `⏳ در حال دریافت دورهای <b>${escapeHtml(city.name)}</b>...`);
    const res = await refreshTjkCityRaces(env, cityIdx, city);
    return res.ok ? editToTjkRoundsMenu(env, chatId, msg.message_id, cityIdx, res.cache, isPrivateOwner) : editErr(env, chatId, msg.message_id, res.error, "back_tjk_cities");
  }

  if (data === "admin_send_group") {
    if (!cfg.targetChatId) return ack(env, cb.id, "اول در گروه /setgroup بفرستید!", true);
    await ack(env, cb.id, "ارسال شد ✅");
    await sendPublicSitesMenu(env, cfg.targetChatId);
    return sendText(env.BOT_TOKEN, chatId, `✅ منوی دکمه‌ای به گروه <b>${escapeHtml(cfg.targetChatTitle)}</b> ارسال شد.`);
  }

  if (data === "admin_set_time") {
    if (env.BOT_KV) await env.BOT_KV.put(`state:${cb.from.id}`, "await_time", { expirationTtl: 300 });
    await ack(env, cb.id);
    return sendText(env.BOT_TOKEN, chatId, "🕒 ساعت روزانه (به وقت ایران) را بفرستید:\nمثال: <code>09:00</code> یا <code>10:30</code>");
  }

  if (data === "admin_set_url") {
    if (env.BOT_KV) await env.BOT_KV.put(`state:${cb.from.id}`, "await_url", { expirationTtl: 300 });
    await ack(env, cb.id);
    return sendText(env.BOT_TOKEN, chatId, `🔗 لینک فعلی ایران:\n<code>${escapeHtml(cfg.asbdavaniUrl)}</code>\n\nلینک جدید را بفرستید:`);
  }

  if (data === "admin_toggle_auto") {
    cfg.autoSendEnabled = !cfg.autoSendEnabled;
    await saveConfig(env, cfg);
    await ack(env, cb.id, "تغییر کرد ✅");
    return editToOwnerPanel(env, chatId, msg.message_id, cfg);
  }

  if (data === "admin_toggle_image") {
    cfg.imageMode = cfg.imageMode === false;
    await saveConfig(env, cfg);
    await ack(env, cb.id, "حالت خروجی تغییر کرد ✅");
    return editToOwnerPanel(env, chatId, msg.message_id, cfg);
  }
}

function isEmptyField(v) {
  const s = String(v || "").trim();
  return !s || s === "—" || s === "-" || s === "–" || s === "ندارد" || s === "نامشخص";
}

function isHorseScratched(h, raceHasAnyJockey) {
  if (!h) return false;
  if (h.scratched === true) return true;
  if (SCRATCH_RE.test(h.name || "") || SCRATCH_RE.test(h.jockey || "") || SCRATCH_RE.test(h.agf || "")) return true;
  if (raceHasAnyJockey && isEmptyField(h.jockey)) return true;
  return false;
}

function normalizeDisplayTime(raw) {
  const s = String(raw || "").trim();
  if (!s) return "";
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(s)) {
    const dt = new Date(s);
    if (!Number.isNaN(dt.getTime())) {
      const tehran = new Date(dt.getTime() + 3.5 * 3600000);
      const hh = String(tehran.getUTCHours()).padStart(2, "0");
      const mm = String(tehran.getUTCMinutes()).padStart(2, "0");
      return `${hh}:${mm}`;
    }
  }
  const m = /\b([012]?\d:[0-5]\d)\b/.exec(s);
  return m ? m[1] : s;
}

async function sendRaceOutput(env, cfg, chatId, showDebugErr, eventTitle, siteUrl, race, onSaveFileId) {
  const displayTime = normalizeDisplayTime(race.time);
  const normalizedRace = { ...race, time: displayTime };
  const useImage = cfg.imageMode !== false && Boolean(env.IMAGE_RENDER_URL);
  let debugErr = null;

  if (useImage && Array.isArray(race.horses) && race.horses.length > 0) {
    const caption = buildPhotoCaption(eventTitle, siteUrl, normalizedRace);
    if (race.photoFileId && race.renderVersion === RENDER_VERSION) {
      const cachedRes = await tg(env.BOT_TOKEN, "sendPhoto", {
        chat_id: chatId,
        photo: race.photoFileId,
        caption,
        parse_mode: "HTML"
      });
      if (cachedRes?.ok) return;
    }

    try {
      const headers = { "Content-Type": "application/json" };
      if (env.RENDER_SECRET) headers["x-render-secret"] = env.RENDER_SECRET;
      const renderRes = await fetch(env.IMAGE_RENDER_URL.trim(), {
        method: "POST",
        headers,
        signal: AbortSignal.timeout(18000),
        body: JSON.stringify({
          eventTitle,
          roundNumber: race.roundNumber || "1",
          time: displayTime,
          title: race.title || "",
          distance: race.distance || "",
          brand: BRAND_TEXT,
          horses: race.horses
        })
      });

      const ct = renderRes.headers.get("content-type") || "";
      if (renderRes.ok && ct.includes("image")) {
        const form = new FormData();
        form.append("chat_id", String(chatId));
        form.append("photo", new Blob([await renderRes.arrayBuffer()], { type: "image/png" }), "racecard.png");
        form.append("caption", caption);
        form.append("parse_mode", "HTML");

        const tgRes = await (await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/sendPhoto`, { method: "POST", body: form })).json();
        if (tgRes?.ok) {
          const photos = tgRes.result?.photo;
          const bestFileId = Array.isArray(photos) && photos.length ? photos[photos.length - 1].file_id : null;
          if (bestFileId && onSaveFileId) await onSaveFileId(bestFileId);
          return;
        }
        debugErr = `Telegram sendPhoto: ${tgRes?.description || tgRes?.error_code}`;
      } else {
        debugErr = `Renderer HTTP ${renderRes.status} (${ct}): ${(await renderRes.text()).slice(0, 120)}`;
      }
    } catch (err) {
      debugErr = `Fetch error: ${err.message}`;
    }
  } else if (!env.IMAGE_RENDER_URL) {
    debugErr = "IMAGE_RENDER_URL در کلودفلر ثبت نشده است.";
  }

  let fallback = formatRaceMessage(eventTitle, siteUrl, normalizedRace);
  if (showDebugErr && debugErr) fallback += `\n\n⚠️ <i>علت ارسال نشدن عکس: ${escapeHtml(debugErr)}</i>`;
  await sendLongText(env.BOT_TOKEN, chatId, fallback);
}

function buildPhotoCaption(eventTitle, siteUrl, race) {
  const cleanTime = normalizeDisplayTime(race.time);
  const horses = Array.isArray(race.horses) ? race.horses : [];
  const raceHasAnyJockey = horses.some((h) => !isEmptyField(h?.jockey) && !SCRATCH_RE.test(h?.jockey || ""));
  const metaParts = [race.title, race.distance, cleanTime ? `ساعت ${cleanTime}` : ""].map((x) => String(x || "").trim()).filter(Boolean);
  const favs = horses
    .filter((h) => !isHorseScratched(h, raceHasAnyJockey) && h.agf && String(h.agf).trim() !== "—")
    .sort((a, b) => extractAgfNum(b.agf) - extractAgfNum(a.agf))
    .slice(0, 3);
  const lines = [`🏁 <b>${escapeHtml(eventTitle)} — دور ${escapeHtml(race.roundNumber || "؟")}</b>`];
  if (metaParts.length) lines.push(`📌 ${escapeHtml(metaParts.join(" | "))}`);
  if (favs.length) lines.push(`🔥 <b>برترین‌های AGF:</b> ${favs.map((f) => `${escapeHtml(f.name)} (${escapeHtml(f.agf)})`).join(" ، ")}`);
  lines.push(`🔗 <a href="${escapeHtml(siteUrl)}">مشاهده در سایت</a>`);
  return lines.join("\n").slice(0, 1000);
}

function extractAgfNum(str) {
  const m = /(\d+(?:\.\d+)?)/.exec(String(str || ""));
  return m ? parseFloat(m[1]) : 0;
}

async function refreshIntlMeetingsCache(env, cfg) {
  const res = await fetchIntlMeetings(cfg.intlUrl);
  if (!res.ok) return res;
  const now = getTehranNow();
  const cacheObj = { dateStr: now.dateStr, updatedAt: now.fullStr, meetings: res.meetings };
  await setJsonKv(env, "cache:intl_meetings", cacheObj);
  return { ok: true, cache: cacheObj };
}

async function fetchIntlMeetings(primaryUrl) {
  const page = await fetchRawHtml(primaryUrl);
  if (page.ok) {
    const sl = parseSportingLifeMeetings(page.html);
    if (sl.length) return { ok: true, meetings: sl };
  }
  const atr = await fetchRawHtml("https://www.attheraces.com/racecards");
  if (atr.ok) {
    const am = parseAtrMeetings(atr.html);
    if (am.length) return { ok: true, meetings: am };
  }
  return { ok: false, error: page.ok ? "مسابقه‌ای در بخش اروپا یافت نشد." : page.error };
}

function parseSportingLifeMeetings(html) {
  const map = new Map();
  const todayUtc = new Date().toISOString().slice(0, 10);
  const nextScript = /<script[^>]*id=["']__NEXT_DATA__["'][^>]*>([\s\S]*?)<\/script>/i.exec(html);
  if (nextScript?.[1]) {
    try {
      const list = [];
      collectMeetingsFromJson(JSON.parse(nextScript[1]), list);
      for (const mt of list) {
        if (!map.has(mt.slug)) map.set(mt.slug, { name: mt.name, slug: mt.slug, races: [], seenIds: new Set() });
        const entry = map.get(mt.slug);
        for (const r of mt.races) {
          if (!entry.seenIds.has(r.id)) { entry.seenIds.add(r.id); entry.races.push(r); }
        }
      }
    } catch {}
  }

  const urlRegex = /\/racing\/(?:racecards|results)\/(\d{4}-\d{2}-\d{2})\/([a-z0-9-]+)\/(?:racecard\/)?(\d+)\/([a-z0-9-]+)/gi;
  const matches = [...html.matchAll(urlRegex)];
  const hasToday = matches.some((x) => x[1] === todayUtc);
  for (const m of matches) {
    if (hasToday && m[1] !== todayUtc) continue;
    const [, dt, slug, id, rSlug] = m;
    const url = `https://www.sportinglife.com/racing/racecards/${dt}/${slug}/racecard/${id}/${rSlug}`;
    if (!map.has(slug)) map.set(slug, { name: slugToTitle(slug), slug, races: [], seenIds: new Set() });
    const mt = map.get(slug);
    if (!mt.seenIds.has(id)) {
      mt.seenIds.add(id);
      const t = /\b([012]?\d:[0-5]\d)\b/.exec(html.slice(Math.max(0, m.index - 120), Math.min(html.length, m.index + 260)));
      mt.races.push({ id, time: t ? t[1] : "", url });
    }
  }
  return [...map.values()]
    .map((x) => ({ name: x.name, slug: x.slug, races: x.races.sort((a, b) => (a.time || "99:99").localeCompare(b.time || "99:99")) }))
    .filter((x) => x.races.length > 0)
    .slice(0, 30);
}

function collectMeetingsFromJson(node, out) {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) { node.forEach((x) => collectMeetingsFromJson(x, out)); return; }
  if (Array.isArray(node.races) && (node.meeting_summary || node.course || node.name)) {
    const courseName = node.meeting_summary?.course?.name || node.course?.name || node.name || "";
    const dateStr = node.meeting_summary?.date || node.date || new Date().toISOString().slice(0, 10);
    const slug = String(courseName).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
    if (courseName && slug) {
      const races = node.races.map((r) => {
        const rs = r.race_summary || r;
        const id = String(rs.race_card_id || rs.id || "");
        const rn = String(rs.name || "race").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "race";
        return id ? { id, time: rs.time || "", url: `https://www.sportinglife.com/racing/racecards/${dateStr}/${slug}/racecard/${id}/${rn}` } : null;
      }).filter(Boolean);
      if (races.length) out.push({ name: courseName, slug, races });
    }
  }
  for (const val of Object.values(node)) if (val && typeof val === "object") collectMeetingsFromJson(val, out);
}

function parseAtrMeetings(html) {
  const map = new Map();
  for (const m of html.matchAll(/\/racecard\/([A-Za-z0-9_-]+)\/(\d{1,2}-[A-Za-z]+-\d{4})\/(\d{4})/gi)) {
    const slug = m[1], tr = m[3], url = `https://www.attheraces.com${m[0]}`;
    if (!map.has(slug)) map.set(slug, { name: slugToTitle(slug), slug, races: [], seen: new Set() });
    const mt = map.get(slug);
    if (!mt.seen.has(url)) { mt.seen.add(url); mt.races.push({ id: tr, time: `${tr.slice(0, 2)}:${tr.slice(2, 4)}`, url }); }
  }
  return [...map.values()].map((x) => ({ name: x.name, slug: x.slug, races: x.races.sort((a, b) => (a.time || "99:99").localeCompare(b.time || "99:99")) })).filter((x) => x.races.length).slice(0, 30);
}

async function fetchAndParseSingleIntlRace(env, meeting, raceStub, rIdx) {
  const page = await fetchRawHtml(raceStub.url);
  if (!page.ok) return page;
  const direct = parseSportingLifeRaceFromNextData(page.html, meeting.name, raceStub, rIdx);
  if (direct?.horses?.length) return { ok: true, race: direct };
  if (!hasAiKey(env)) return { ok: false, error: "کلید هوش مصنوعی ثبت نشده است." };

  const nextData = extractNextDataText(page.html);
  const readable = htmlToReadableText(page.html);
  const combined = nextData ? `--- NEXT_DATA ---\n${nextData.slice(0, 30000)}\n\n--- HTML ---\n${readable.slice(0, 12000)}` : readable.slice(0, 35000);
  const aiRes = await extractStructuredRaces(env, raceStub.url, combined, `${meeting.name} — دور ${rIdx + 1}`);
  const first = aiRes.data?.races?.[0];
  if (!first?.horses?.length) return { ok: false, error: aiRes.error || "اسب‌ها استخراج نشدند." };
  if (!first.roundNumber) first.roundNumber = rIdx + 1;
  first.time = normalizeDisplayTime(first.time || raceStub.time || "");
  return { ok: true, race: first };
}

function oddsToAgfStr(raw) {
  const s = String(raw || "").trim();
  if (!s) return "";
  if (/^(evens|evs)$/i.test(s)) return "%50";
  const f = /^(\d+(?:\.\d+)?)\s*\/\s*(\d+(?:\.\d+)?)$/.exec(s);
  if (f && parseFloat(f[1]) + parseFloat(f[2]) > 0) {
    return `%${Math.round((parseFloat(f[2]) / (parseFloat(f[1]) + parseFloat(f[2]))) * 100)}`;
  }
  return s;
}

function parseSportingLifeRaceFromNextData(html, meetingName, raceStub, rIdx) {
  const m = /<script[^>]*id=["']__NEXT_DATA__["'][^>]*>([\s\S]*?)<\/script>/i.exec(html);
  if (!m?.[1]) return null;
  try {
    const found = { rides: null, summary: null };
    findRacePayload(JSON.parse(m[1]), found);
    if (!found.rides?.length) return null;
    return {
      roundNumber: rIdx + 1,
      title: found.summary?.name || `پیست ${meetingName}`,
      distance: found.summary?.distance || "",
      time: normalizeDisplayTime(found.summary?.time || raceStub.time || ""),
      horses: found.rides.map((r, i) => {
        const jockeyName = r.jockey?.name || r.jockey_name || "";
        const rawOdds = r.betting?.current_odds || r.forecast_odds || r.odds || "";
        const isNr = Boolean(r.non_runner || r.is_non_runner || /non[\s_-]*runner/i.test(String(r.status || "")) || SCRATCH_RE.test(jockeyName) || SCRATCH_RE.test(rawOdds));
        return {
          number: String(r.cloth_number ?? r.saddle_cloth ?? i + 1),
          gate: r.draw_number ? String(r.draw_number) : "",
          name: r.horse?.name || r.horse_name || "نامشخص",
          owner: r.owner?.name || r.owner_name || "",
          trainer: r.trainer?.name || r.trainer_name || "",
          jockey: jockeyName,
          agf: isNr ? "" : oddsToAgfStr(rawOdds),
          scratched: isNr
        };
      })
    };
  } catch { return null; }
}

function findRacePayload(node, found) {
  if (!node || typeof node !== "object") return;
  if (!found.summary && node.race_summary?.name) found.summary = node.race_summary;
  if (!found.rides && Array.isArray(node.rides) && node.rides[0]?.horse) { found.rides = node.rides; return; }
  if (Array.isArray(node)) node.forEach((x) => findRacePayload(x, found));
  else Object.values(node).forEach((v) => { if (v && typeof v === "object") findRacePayload(v, found); });
}

function slugToTitle(s) {
  return String(s || "").replace(/[-_]+/g, " ").replace(/\b\w/g, (c) => c.toUpperCase()).trim();
}

async function refreshTjkCitiesCache(env, cfg) {
  const res = await fetchTjkCities(cfg.tjkUrl);
  if (!res.ok) return res;
  const now = getTehranNow();
  const cacheObj = { dateStr: now.dateStr, updatedAt: now.fullStr, cities: res.cities };
  await setJsonKv(env, "cache:tjk_cities", cacheObj);
  return { ok: true, cache: cacheObj };
}

async function fetchTjkCities(tjkMainUrl) {
  const page = await fetchRawHtml(tjkMainUrl);
  if (!page.ok) return page;
  const html = page.html, cities = [], seen = new Set();

  for (const m of html.matchAll(/<a[^>]+href=["']([^"']*\/TR\/YarisSever\/Info\/Sehir\/GunlukYarisProgrami[^"']*)["'][^>]*>([\s\S]*?)<\/a>/gi)) {
    const href = m[1].replace(/&amp;/g, "&");
    const full = href.startsWith("http") ? href : `https://www.tjk.org${href.startsWith("/") ? "" : "/"}${href}`;
    try {
      const u = new URL(full);
      const id = u.searchParams.get("SehirId") || "";
      const name = (u.searchParams.get("SehirAdi") || cleanCellText(m[2]) || `پیست ${cities.length + 1}`).trim();
      if (!seen.has(id || name)) { seen.add(id || name); cities.push({ id, name, url: u.toString() }); }
    } catch {}
  }

  if (!cities.length) {
    for (const m of html.matchAll(/\/TR\/YarisSever\/Info\/Sehir\/GunlukYarisProgrami\?[^"'\s<>]+/gi)) {
      try {
        const u = new URL(`https://www.tjk.org${m[0].replace(/&amp;/g, "&")}`);
        const id = u.searchParams.get("SehirId") || "";
        const name = u.searchParams.get("SehirAdi") || `پیست ${cities.length + 1}`;
        if (!seen.has(id || name)) { seen.add(id || name); cities.push({ id, name, url: u.toString() }); }
      } catch {}
    }
  }
  if (!cities.length && parseTjkHtmlTables(html, "ترکیه").length) cities.push({ id: "main", name: "مسابقات امروز ترکیه", url: tjkMainUrl });
  return cities.length ? { ok: true, cities } : { ok: false, error: "امروز مسابقه‌ای در TJK پیدا نشد." };
}

async function refreshTjkCityRaces(env, cityIdx, city) {
  const page = await fetchRawHtml(city.url);
  if (!page.ok) return page;
  let races = parseTjkHtmlTables(page.html, city.name);
  if (!races.length && hasAiKey(env)) {
    const aiRes = await extractStructuredRaces(env, city.url, htmlToReadableText(page.html).slice(0, 40000), `ترکیه — ${city.name}`);
    if (aiRes.data?.races?.length) races = aiRes.data.races;
  }
  if (!races.length) return { ok: false, error: `هیچ دوری برای ${city.name} استخراج نشد.` };
  races.sort((a, b) => (Number(a.roundNumber) || 0) - (Number(b.roundNumber) || 0));
  const now = getTehranNow();
  const cacheObj = { dateStr: now.dateStr, updatedAt: now.fullStr, cityName: city.name, eventTitle: `ترکیه — پیست ${city.name}`, siteUrl: city.url, races };
  await setJsonKv(env, `cache:tjk_city:${cityIdx}`, cacheObj);
  return { ok: true, cache: cacheObj };
}

function parseTjkHtmlTables(html, cityName) {
  const races = [];
  let currentRace = null, cols = null, autoRound = 1;
  for (const trMatch of html.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)) {
    const rowHtml = trMatch[1];
    const cells = [...rowHtml.matchAll(/<t[hd]\b[^>]*>([\s\S]*?)<\/t[hd]>/gi)].map((c) => cleanCellText(c[1]));
    if (!cells.length) continue;
    const fName = cells.findIndex((c) => /at\s*[iİı]sm[iİı]/i.test(c));
    const fJockey = cells.findIndex((c) => /jokey/i.test(c));
    if (cells.length >= 4 && fName !== -1 && fJockey !== -1) {
      if (currentRace?.horses.length) races.push(currentRace);
      cols = {
        name: fName,
        jockey: fJockey,
        owner: cells.findIndex((c) => /sah[iİı]p/i.test(c)),
        trainer: cells.findIndex((c) => /antren[oö]r/i.test(c)),
        gate: cells.findIndex((c) => /^st\.?$/i.test(c)),
        agf: cells.findIndex((c) => /\bagf\b/i.test(c))
      };
      const preText = cleanCellText(html.slice(Math.max(0, trMatch.index - 5500), trMatch.index));
      const rM = [...preText.matchAll(/(\d+)\.\s*Ko[sş]u/gi)];
      const roundNum = rM.length ? parseInt(rM[rM.length - 1][1], 10) : autoRound;
      const tM = [...preText.matchAll(/Saat\s*[:：]?\s*(\d{1,2}[:.]\d{2})/gi)];
      const dM = [...preText.matchAll(/(\d{3,4})\s*(?:m\.?\s*)?(Çim|Kum|Sentetik)/gi)];
      let distance = "";
      if (dM.length) {
        const d = dM[dM.length - 1], s = d[2].toLowerCase();
        distance = `${d[1]} متر ${s.includes("çim") ? "چمن" : s.includes("kum") ? "خاکی" : "سنتتیک"}`;
      }
      currentRace = { roundNumber: roundNum, title: `پیست ${cityName}`, distance, time: tM.length ? tM[tM.length - 1][1].replace(".", ":") : "", horses: [] };
      autoRound = roundNum + 1;
      continue;
    }
    if (currentRace && cols && cells.length > cols.name) {
      const rawHorse = cells[cols.name] || "";
      if (!rawHorse || /toplam|at\s*[iİı]sm/i.test(rawHorse)) continue;
      const jockeyStr = cells[cols.jockey] || "";
      const isScratched = /ko[sş]maz/i.test(rawHorse) || /ko[sş]maz/i.test(jockeyStr) || /<(s|del|strike)\b|line-through/i.test(rowHtml);
      const cleanName = rawHorse.replace(/\s*\(?ko[sş]maz\)?/gi, "").trim();
      const nm = /^(\d+)\s*[.\-)]\s*(.+)$/.exec(cleanName);
      currentRace.horses.push({
        number: nm ? nm[1] : String(currentRace.horses.length + 1),
        gate: cols.gate >= 0 ? (cells[cols.gate] || "") : "",
        name: nm ? nm[2].trim() : cleanName,
        owner: cols.owner >= 0 ? (cells[cols.owner] || "") : "",
        trainer: cols.trainer >= 0 ? (cells[cols.trainer] || "") : "",
        jockey: isScratched ? "" : jockeyStr,
        agf: cols.agf >= 0 ? (cells[cols.agf] || "") : "",
        scratched: isScratched
      });
    }
  }
  if (currentRace?.horses.length) races.push(currentRace);
  return races;
}

function cleanCellText(f) {
  return String(f || "").replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n))).replace(/\s+/g, " ").trim();
}

async function refreshAsbdavaniCache(env, cfg) {
  if (!hasAiKey(env)) return { ok: false, error: "کلید هوش مصنوعی ثبت نشده است." };
  const page = await fetchRawHtml(cfg.asbdavaniUrl);
  if (!page.ok) return page;
  const nextData = extractNextDataText(page.html), cleaned = htmlToReadableText(page.html);
  const combined = nextData ? `--- NEXT_DATA ---\n${nextData.slice(0, 45000)}\n\n--- HTML ---\n${cleaned.slice(0, 15000)}` : cleaned;
  if (combined.length < 220) return { ok: false, error: "صفحه خالی است." };

  const aiRes = await extractStructuredRaces(env, cfg.asbdavaniUrl, combined.slice(0, 60000), "مسابقات ایران");
  if (!aiRes.data) return { ok: false, error: aiRes.error || "خطای تحلیل" };
  const races = Array.isArray(aiRes.data.races) ? aiRes.data.races : [];
  if (!races.length) return { ok: false, error: aiRes.data.note || "هیچ دوری پیدا نشد." };
  for (const r of races) r.time = normalizeDisplayTime(r.time);
  races.sort((a, b) => (Number(a.roundNumber) || 0) - (Number(b.roundNumber) || 0));
  const cacheObj = { updatedAt: getTehranNow().fullStr, eventTitle: aiRes.data.eventTitle || "مسابقات ایران", siteUrl: cfg.asbdavaniUrl, races };
  await setJsonKv(env, "cache:asbdavani", cacheObj);
  return { ok: true, cache: cacheObj };
}

function formatRaceMessage(eventTitle, siteUrl, race) {
  const cleanTime = normalizeDisplayTime(race.time);
  const metaParts = [race.title, race.distance, cleanTime ? `ساعت ${cleanTime}` : ""].map((x) => String(x || "").trim()).filter(Boolean);
  const lines = [`🏁 <b>${escapeHtml(eventTitle)} — دور ${escapeHtml(race.roundNumber || "؟")}</b>`];
  if (metaParts.length) lines.push(`📌 ${escapeHtml(metaParts.join(" | "))}`);
  lines.push("");
  const horses = Array.isArray(race.horses) ? race.horses : [];
  const raceHasAnyJockey = horses.some((h) => !isEmptyField(h?.jockey) && !SCRATCH_RE.test(h?.jockey || ""));
  if (!horses.length) lines.push("⏳ لیست اسب‌ها هنوز ثبت نشده است.");
  else horses.forEach((h, i) => {
    const scratched = isHorseScratched(h, raceHasAnyJockey);
    const tags = [h.number ? `شماره ${h.number}` : "", h.gate ? `دپار ${h.gate}` : ""].filter(Boolean).join(" / ");
    if (scratched) {
      lines.push(`<b>${i + 1}. <s>${escapeHtml(h.name || "نامشخص")}</s></b>${tags ? ` (${escapeHtml(tags)})` : ""} — ❌ <b>خط خورده</b>`);
    } else {
      lines.push(`<b>${i + 1}. ${escapeHtml(h.name || "نامشخص")}</b>${tags ? ` (${escapeHtml(tags)})` : ""}`);
      lines.push(`👤 مالک: ${escapeHtml(h.owner || "نامشخص")}`);
      lines.push(`🧑‍🏫 مربی: ${escapeHtml(h.trainer || "نامشخص")}`);
      lines.push(`🏇 چابکسوار: ${escapeHtml(h.jockey || "نامشخص")}`);
      if (h.agf) lines.push(`📊 AGF / شانس: <b>${escapeHtml(h.agf)}</b>`);
    }
    lines.push("");
  });
  lines.push(`🔗 <a href="${escapeHtml(siteUrl)}">مشاهده در سایت</a>`);
  return lines.join("\n").trim();
}

async function editToIranRoundsMenu(env, chatId, msgId, cache, showRefresh) {
  const rows = buildRoundRows(cache.races || [], "round:asbdavani:");
  if (showRefresh) rows.push([{ text: "🔄 بروزرسانی مجدد ایران", callback_data: "admin_refresh:asbdavani" }]);
  rows.push([{ text: "🔙 بازگشت", callback_data: "back_sites" }]);
  await editMsg(env.BOT_TOKEN, chatId, msgId, `🇮🇷 <b>${escapeHtml(cache.eventTitle)}</b>\n🕒 ${escapeHtml(cache.updatedAt)}\n\n👇 روی شماره <b>دور</b> بزنید:`, { inline_keyboard: rows });
}

async function editToTjkCitiesMenu(env, chatId, msgId, tjkCache, showRefresh) {
  const rows = buildChunkedButtons(tjkCache.cities || [], (c, i) => ({ text: `🏟 ${c.name}`, callback_data: `tjk_city:${i}` }));
  if (showRefresh) rows.push([{ text: "🔄 بروزرسانی شهرهای ترکیه", callback_data: "admin_refresh:tjk" }]);
  rows.push([{ text: "🔙 بازگشت", callback_data: "back_sites" }]);
  await editMsg(env.BOT_TOKEN, chatId, msgId, `🇹🇷 <b>مسابقات امروز ترکیه (TJK)</b>\n🕒 ${escapeHtml(tjkCache.updatedAt)}\n\n👇 پیست / شهر موردنظر را انتخاب کنید:`, { inline_keyboard: rows });
}

async function editToTjkRoundsMenu(env, chatId, msgId, cityIdx, cityCache, showRefresh) {
  const rows = buildRoundRows(cityCache.races || [], `tjk_round:${cityIdx}:`);
  if (showRefresh) rows.push([{ text: `🔄 بروزرسانی ${cityCache.cityName}`, callback_data: `admin_refresh_tjk_city:${cityIdx}` }]);
  rows.push([{ text: "🔙 بازگشت به شهرهای ترکیه", callback_data: "back_tjk_cities" }]);
  await editMsg(env.BOT_TOKEN, chatId, msgId, `🇹🇷 <b>${escapeHtml(cityCache.eventTitle)}</b>\n🕒 ${escapeHtml(cityCache.updatedAt)}\n\n👇 روی شماره <b>دور</b> بزنید:`, { inline_keyboard: rows });
}

async function editToIntlMeetingsMenu(env, chatId, msgId, intlCache, showRefresh) {
  const rows = buildChunkedButtons(intlCache.meetings || [], (m, i) => ({ text: `🏟 ${m.name} (${m.races.length})`, callback_data: `intl_city:${i}` }));
  if (showRefresh) rows.push([{ text: "🔄 بروزرسانی لیست اروپا", callback_data: "admin_refresh:intl" }]);
  rows.push([{ text: "🔙 بازگشت", callback_data: "back_sites" }]);
  await editMsg(env.BOT_TOKEN, chatId, msgId, `🌍 <b>مسابقات اروپا و بین‌الملل</b>\n🕒 ${escapeHtml(intlCache.updatedAt)}\n\n👇 پیست موردنظر را انتخاب کنید:`, { inline_keyboard: rows });
}

async function editToIntlRacesMenu(env, chatId, msgId, mIdx, meeting) {
  const rows = buildChunkedButtons(meeting.races || [], (r, i) => {
    const t = normalizeDisplayTime(r.time);
    return { text: `🏁 دور ${i + 1}${t ? ` (${t})` : ""}`, callback_data: `intl_round:${mIdx}:${i}` };
  });
  rows.push([{ text: "🔙 بازگشت به پیست‌های اروپا", callback_data: "back_intl_cities" }]);
  await editMsg(env.BOT_TOKEN, chatId, msgId, `🌍 <b>پیست ${escapeHtml(meeting.name)}</b>\n\n👇 روی شماره <b>دور</b> بزنید:`, { inline_keyboard: rows });
}

function buildChunkedButtons(list, mapper) {
  const rows = [];
  for (let i = 0; i < list.length; i += 2) {
    const row = [mapper(list[i], i)];
    if (i + 1 < list.length) row.push(mapper(list[i + 1], i + 1));
    rows.push(row);
  }
  return rows;
}

function buildRoundRows(races, prefix) {
  return buildChunkedButtons(races, (r, i) => {
    const t = normalizeDisplayTime(r.time);
    return { text: `🏁 دور ${r.roundNumber || i + 1}${t ? ` (${t})` : ""}`, callback_data: `${prefix}${i}` };
  });
}

function buildPublicSitesMarkup() {
  return {
    inline_keyboard: [
      [{ text: "🇮🇷 مسابقات ایران (asbdavani.app)", callback_data: "site:asbdavani" }],
      [{ text: "🇹🇷 مسابقات ترکیه (tjk.org)", callback_data: "site:tjk" }],
      [{ text: "🌍 اروپا و بین‌الملل (UK/EU/US)", callback_data: "site:intl" }]
    ]
  };
}

async function sendPublicSitesMenu(env, chatId) {
  await tg(env.BOT_TOKEN, "sendMessage", { chat_id: chatId, text: "🐎 <b>برنامه کورس‌های اسبدوانی</b>\n\nمنطقه / سایت موردنظر را انتخاب کنید:", parse_mode: "HTML", reply_markup: buildPublicSitesMarkup() });
}

async function editToPublicSitesMenu(env, chatId, msgId) {
  await editMsg(env.BOT_TOKEN, chatId, msgId, "🐎 <b>برنامه کورس‌های اسبدوانی</b>\n\nمنطقه / سایت موردنظر را انتخاب کنید:", buildPublicSitesMarkup());
}

async function sendOwnerPanel(env, chatId, cfg) {
  const [asb, tjk, intl] = await Promise.all([getJsonKv(env, "cache:asbdavani"), getJsonKv(env, "cache:tjk_cities"), getJsonKv(env, "cache:intl_meetings")]);
  await tg(env.BOT_TOKEN, "sendMessage", { chat_id: chatId, text: buildOwnerPanelText(env, cfg, asb, tjk, intl), parse_mode: "HTML", reply_markup: buildOwnerPanelMarkup(cfg) });
}

async function editToOwnerPanel(env, chatId, msgId, cfg) {
  const [asb, tjk, intl] = await Promise.all([getJsonKv(env, "cache:asbdavani"), getJsonKv(env, "cache:tjk_cities"), getJsonKv(env, "cache:intl_meetings")]);
  await editMsg(env.BOT_TOKEN, chatId, msgId, buildOwnerPanelText(env, cfg, asb, tjk, intl), buildOwnerPanelMarkup(cfg));
}

function buildOwnerPanelText(env, cfg, asb, tjk, intl) {
  const groupText = cfg.targetChatId ? `✅ ${escapeHtml(cfg.targetChatTitle)}` : "❌ ثبت نشده (<b>/setgroup</b>)";
  const imgStatus = env.IMAGE_RENDER_URL ? (cfg.imageMode !== false ? "عکس جدول 🖼" : "متن 📝") : "⚠️ IMAGE_RENDER_URL ست نشده";
  return (
    "🐎 <b>پنل مدیریت ربات کورس‌ها</b>\n\n" +
    `👥 <b>گروه مقصد:</b> ${groupText}\n` +
    `🇮🇷 ایران: ${asb?.races?.length || 0} دور | 🇹🇷 ترکیه: ${tjk?.cities?.length || 0} شهر | 🌍 اروپا: ${intl?.meetings?.length || 0} پیست\n` +
    `🎨 <b>نوع خروجی:</b> ${imgStatus}\n` +
    `⏰ <b>ساعت خودکار:</b> ${cfg.scheduleTime} (${cfg.autoSendEnabled ? "روشن ✅" : "خاموش ❌"})`
  );
}

function buildOwnerPanelMarkup(cfg) {
  return {
    inline_keyboard: [
      [{ text: "🇮🇷 ایران", callback_data: "site:asbdavani" }, { text: "🇹🇷 ترکیه", callback_data: "site:tjk" }, { text: "🌍 اروپا", callback_data: "site:intl" }],
      [{ text: "🔄 آپدیت ایران", callback_data: "admin_refresh:asbdavani" }, { text: "🔄 آپدیت ترکیه", callback_data: "admin_refresh:tjk" }, { text: "🔄 آپدیت اروپا", callback_data: "admin_refresh:intl" }],
      [{ text: "📢 ارسال منو به گروه", callback_data: "admin_send_group" }, { text: cfg.imageMode !== false ? "🖼 حالت: عکس" : "📝 حالت: متن", callback_data: "admin_toggle_image" }],
      [{ text: `🕒 ساعت (${cfg.scheduleTime})`, callback_data: "admin_set_time" }, { text: cfg.autoSendEnabled ? "⏸ خاموش خودکار" : "▶️ روشن خودکار", callback_data: "admin_toggle_auto" }],
      [{ text: "🔗 تغییر لینک ایران", callback_data: "admin_set_url" }]
    ]
  };
}

async function fetchRawHtml(url) {
  try {
    const res = await fetch(url, {
      redirect: "follow",
      signal: AbortSignal.timeout(15000),
      headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36", "Accept": "text/html,application/xhtml+xml,*/*", "Accept-Language": "en-GB,en;q=0.9,fa-IR,fa;q=0.8,tr-TR;q=0.7" }
    });
    return res.ok ? { ok: true, html: await res.text() } : { ok: false, error: `کد ${res.status}` };
  } catch (err) {
    return { ok: false, error: `خطای شبکه: ${err.message}` };
  }
}

function extractNextDataText(html) {
  const m = /<script[^>]*id=["']__NEXT_DATA__["'][^>]*>([\s\S]*?)<\/script>/i.exec(html);
  if (m?.[1]) {
    try { const p = JSON.parse(m[1]); if (p?.props?.pageProps) return JSON.stringify(p.props.pageProps); } catch {}
  }
  const chunks = [], marker = 'self.__next_f.push([1,"';
  let pos = 0;
  while (true) {
    const start = html.indexOf(marker, pos);
    if (start === -1) break;
    let i = start + marker.length, escaped = false;
    while (i < html.length) {
      const ch = html[i];
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') break;
      i++;
    }
    pos = i + 1;
    try {
      const d = JSON.parse(`"${html.slice(start + marker.length, i)}"`);
      if (/دور|مالک|مربی|چابکسوار|اسبدوانی|race|horse|jockey|trainer|owner/i.test(d)) chunks.push(d);
    } catch {}
  }
  return chunks.join("\n");
}

function htmlToReadableText(html) {
  return html.replace(/<(script|style|noscript|svg|nav|footer|header)[\s\S]*?<\/\1>/gi, " ")
    .replace(/<\/tr>/gi, "\n").replace(/<\/(td|th)>/gi, " || ").replace(/<\/(a|span|div|p|li|h1|h2|h3|h4|section|article|strong|b|small)>/gi, " · ")
    .replace(/<br\s*\/?>/gi, " · ").replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    .replace(/[ \t]+/g, " ").replace(/(?:·\s*){2,}/g, "· ").replace(/\n\s*\n+/g, "\n").trim();
}

const RACE_RESPONSE_SCHEMA = {
  type: "OBJECT",
  properties: {
    eventTitle: { type: "STRING" },
    note: { type: "STRING" },
    races: {
      type: "ARRAY",
      items: {
        type: "OBJECT",
        properties: {
          roundNumber: { type: "INTEGER" },
          title: { type: "STRING" },
          distance: { type: "STRING" },
          time: { type: "STRING" },
          horses: {
            type: "ARRAY",
            items: {
              type: "OBJECT",
              properties: {
                number: { type: "STRING" },
                gate: { type: "STRING" },
                name: { type: "STRING" },
                owner: { type: "STRING" },
                trainer: { type: "STRING" },
                jockey: { type: "STRING" },
                agf: { type: "STRING" },
                scratched: { type: "BOOLEAN" }
              },
              required: ["name"]
            }
          }
        },
        required: ["roundNumber", "horses"]
      }
    }
  },
  required: ["races"]
};

async function extractStructuredRaces(env, siteUrl, rawText, defaultTitle) {
  const sys = `تو متخصص استخراج دقیق داده‌های مسابقات اسبدوانی هستی. تمام کورس‌ها (دور ۱ تا آخر) را کامل استخراج کن و فقط یک JSON معتبر مطابق اسکیما برگردان.
مقدار پیش‌فرض eventTitle: "${defaultTitle}"
قوانین:
۱) در سایت ایرانی ستون مالک/مربی/چابکسوار با · جدا شده است (به ترتیب مالک، مربی، چابکسوار).
۲) هیچ داده‌ای از خودت نساز؛ اگر مقداری نبود رشته خالی "" بگذار.
۳) اگر هیچ کورس یا اسبی نبود، آرایه races را خالی بگذار و دلیل را در note بنویس.
۴) برای فیلد time: اگر ساعت در متن به فرمت ISO/UTC است (مثل 2026-12-16T10:30:00.000Z)، دقیقاً همان رشته کامل را در time بگذار تا سیستم آن را به وقت ایران تبدیل کند.
۵) اگر اسبی خط خورده، حذف شده، انصراف داده یا سایر اسب‌های همان دور چابکسوار دارند ولی این اسب چابکسوار ندارد، مقدار scratched را true بگذار؛ در غیر این صورت false.`;

  const res = await callBestAi(env, sys, `آدرس: ${siteUrl}\n\n${rawText}`, 32768, RACE_RESPONSE_SCHEMA);
  if (!res.text) return { data: null, error: res.error };
  try {
    return { data: JSON.parse(extractPureJson(res.text)), error: null };
  } catch (e) {
    return { data: null, error: `خطای JSON: ${e.message}` };
  }
}

function extractPureJson(raw) {
  const fence = "\u0060\u0060\u0060";
  let t = String(raw || "").trim();
  if (t.startsWith(fence)) t = t.replace(/^\u0060\u0060\u0060(?:json)?/i, "").replace(/\u0060\u0060\u0060$/, "").trim();
  const a = t.indexOf("{"), b = t.lastIndexOf("}");
  return a >= 0 && b > a ? t.slice(a, b + 1) : t;
}

async function callBestAi(env, sys, user, maxTokens, responseSchema = null) {
  const errors = [];

  if (env.GEMINI_API_KEY) {
    const models = ["gemini-4-hydrogen", "gemini-3.5-flash-lite", "gemini-3.8-flash"];
    for (const model of models) {
      try {
        const generationConfig = {
          maxOutputTokens: maxTokens,
          thinkingConfig: { thinkingLevel: "low" }
        };
        if (responseSchema) {
          generationConfig.responseMimeType = "application/json";
          generationConfig.responseSchema = responseSchema;
        }

        const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
          method: "POST",
          signal: AbortSignal.timeout(25000),
          headers: { "x-goog-api-key": env.GEMINI_API_KEY.trim(), "Content-Type": "application/json" },
          body: JSON.stringify({
            system_instruction: { parts: [{ text: sys }] },
            contents: [{ role: "user", parts: [{ text: user }] }],
            generationConfig
          })
        });

        if (res.ok) {
          const data = await res.json();
          const cand = data?.candidates?.[0];
          const parts = cand?.content?.parts || [];
          const txt = parts.filter((p) => !p.thought && p.text).map((p) => p.text).join("\n").trim();
          if (txt) return { text: txt, error: null };
          const reason = cand?.finishReason || data?.promptFeedback?.blockReason || "EMPTY";
          errors.push(`${model}: خروجی خالی (${reason})`);
        } else {
          let detail = "";
          try {
            const errJson = await res.json();
            detail = errJson?.error?.message || "";
          } catch {}
          errors.push(`${model} (${res.status})${detail ? `: ${detail.slice(0, 120)}` : ""}`);
        }
      } catch (e) {
        errors.push(`${model}: ${e.message}`);
      }
    }
  }

  if (env.GROQ_API_KEY) {
    try {
      const res = await fetch("https://api.groq.com/openai/v1/chat/completions", {
        method: "POST",
        signal: AbortSignal.timeout(25000),
        headers: { Authorization: `Bearer ${env.GROQ_API_KEY.trim()}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          model: "qwen/qwen3.8-27b",
          reasoning_effort: "none",
          temperature: 0.1,
          max_tokens: Math.min(maxTokens, 8192),
          ...(responseSchema ? { response_format: { type: "json_object" } } : {}),
          messages: [{ role: "system", content: sys }, { role: "user", content: user.slice(0, 24000) }]
        })
      });
      if (res.ok) {
        const txt = (await res.json())?.choices?.[0]?.message?.content?.trim();
        if (txt) return { text: txt, error: null };
        errors.push("Groq: خروجی خالی");
      } else {
        let detail = "";
        try {
          const errJson = await res.json();
          detail = errJson?.error?.message || "";
        } catch {}
        errors.push(`Groq (${res.status})${detail ? `: ${detail.slice(0, 100)}` : ""}`);
      }
    } catch (e) {
      errors.push(`Groq: ${e.message}`);
    }
  }

  return { text: null, error: errors.join(" | ") || "خطای نامشخص" };
}

function isBotOwner(env, cfg, uid) { return env.OWNER_ID ? String(uid) === String(env.OWNER_ID) : (cfg.ownerId ? String(uid) === String(cfg.ownerId) : false); }
async function isOwnerOrGroupAdmin(env, cfg, chatId, uid) {
  if (isBotOwner(env, cfg, uid)) return true;
  const st = (await tg(env.BOT_TOKEN, "getChatMember", { chat_id: chatId, user_id: uid }))?.result?.status;
  return st === "creator" || st === "administrator";
}
function normalizeTimeStr(raw) {
  const m = /^(\d{1,2})(?::(\d{2}))?$/.exec(raw.trim());
  if (!m) return null;
  const h = parseInt(m[1], 10), min = m[2] !== undefined ? parseInt(m[2], 10) : 0;
  if (h < 0 || h > 23 || min < 0 || min > 59) return null;
  return `${String(h).padStart(2, "0")}:${min >= 30 ? "30" : "00"}`;
}
function getTehranNow() {
  const d = new Date(Date.now() + 3.5 * 3600000);
  const hh = String(d.getUTCHours()).padStart(2, "0"), mm = d.getUTCMinutes() >= 30 ? "30" : "00", rm = String(d.getUTCMinutes()).padStart(2, "0");
  const dateStr = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`;
  return { hhmm: `${hh}:${mm}`, dateStr, fullStr: `${dateStr} ${hh}:${rm}` };
}
function hasAiKey(env) { return Boolean(env.GEMINI_API_KEY || env.GROQ_API_KEY); }
async function getConfig(env) {
  const base = { ...DEFAULT_CONFIG };
  if (!env.BOT_KV) return base;
  try { return { ...base, ...(JSON.parse(await env.BOT_KV.get("config:main") || "null") || {}) }; } catch { return base; }
}
async function saveConfig(env, cfg) { if (env.BOT_KV) await env.BOT_KV.put("config:main", JSON.stringify(cfg)); }
async function getJsonKv(env, k) {
  if (!env.BOT_KV) return null;
  try { const r = await env.BOT_KV.get(k); return r ? JSON.parse(r) : null; } catch { return null; }
}
async function setJsonKv(env, k, d) { if (env.BOT_KV) await env.BOT_KV.put(k, JSON.stringify(d)); }
async function ack(env, id, text, alert = false) {
  const p = { callback_query_id: id };
  if (text) p.text = text;
  if (alert) p.show_alert = true;
  return tg(env.BOT_TOKEN, "answerCallbackQuery", p);
}
async function editErr(env, chatId, msgId, err, backCb) {
  return editMsg(env.BOT_TOKEN, chatId, msgId, `❌ خطا:\n${escapeHtml(err)}`, { inline_keyboard: [[{ text: "🔙 بازگشت", callback_data: backCb }]] });
}
async function sendLongText(token, chatId, fullText) {
  const MAX = 3800;
  if (fullText.length <= MAX) return sendText(token, chatId, fullText);
  let chunk = "";
  for (const line of fullText.split("\n")) {
    if ((chunk + "\n" + line).length > MAX) {
      if (chunk.trim()) await sendText(token, chatId, chunk.trim());
      chunk = line;
    } else chunk = chunk ? `${chunk}\n${line}` : line;
  }
  if (chunk.trim()) await sendText(token, chatId, chunk.trim());
}
async function sendText(token, chatId, text) {
  return tg(token, "sendMessage", { chat_id: chatId, text, parse_mode: "HTML", disable_web_page_preview: true });
}
async function editMsg(token, chatId, messageId, text, replyMarkup) {
  const p = { chat_id: chatId, message_id: messageId, text, parse_mode: "HTML", disable_web_page_preview: true };
  if (replyMarkup) p.reply_markup = replyMarkup;
  return tg(token, "editMessageText", p);
}
async function tg(token, method, body) {
  return (await fetch(`https://api.telegram.org/bot${token}/${method}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })).json();
}
function escapeHtml(s) { return String(s || "").replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;"); }
function textRes(t, status = 200) { return new Response(t, { status, headers: { "Content-Type": "text/plain; charset=utf-8" } }); }
function jsonRes(d, status = 200) { return new Response(JSON.stringify(d, null, 2), { status, headers: { "Content-Type": "application/json; charset=utf-8" } }); }
