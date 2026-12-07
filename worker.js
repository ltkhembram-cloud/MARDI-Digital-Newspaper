/**
 * worker.js
 * MARDI Digital Newspaper — Cloudflare Workers Adapter
 * Webhook Telegram Bot + KV Shared Cache + In-Memory Dual-Voice WAV + IST Cron
 */

import { fetchVerifiedNews } from "./NewsFetcher.js";

const BRAND = "MARDI Digital Newspaper";
const BRAND_AI = "MARDI AI";
const TIME_ZONE = "Asia/Kolkata";
const GEMINI_MODELS = ["gemini-3.5-flash", "gemini-3-flash-preview"];
const GROQ_MODEL = "openai/gpt-oss-120b";
const TTS_MODEL = "gemini-2.5-flash-preview-tts";
const READ_ALOUD_DIRECTIVE =
  "Read aloud the following broadcast segment verbatim in a clear, serious, studio newsroom voice. " +
  "Do not reply, explain, or add any extra words:\n\n";

const MEMORY_FALLBACK = new Map();

/* ---------------- IST Time & Storage (KV with Memory Fallback) ---------------- */

function getIstDate() {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-GB", {
      timeZone: TIME_ZONE,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    })
      .formatToParts(new Date())
      .map((p) => [p.type, p.value])
  );
  return `${parts.year}-${parts.month}-${parts.day}`;
}

async function kvGetJson(env, key, fallback = null) {
  try {
    if (env.MARDI_KV) {
      const val = await env.MARDI_KV.get(key, "json");
      return val ?? fallback;
    }
    return MEMORY_FALLBACK.get(key) ?? fallback;
  } catch {
    return fallback;
  }
}

async function kvPutJson(env, key, value, ttlSeconds = null) {
  if (env.MARDI_KV) {
    const opts = ttlSeconds ? { expirationTtl: ttlSeconds } : undefined;
    await env.MARDI_KV.put(key, JSON.stringify(value), opts);
  } else {
    MEMORY_FALLBACK.set(key, value);
  }
}

/* ---------------- Telegram Native API Helpers ---------------- */

async function tgCall(env, method, body, isForm = false) {
  const url = `https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/${method}`;
  const res = await fetch(url, {
    method: "POST",
    headers: isForm ? undefined : { "Content-Type": "application/json" },
    body: isForm ? body : JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.ok) {
    throw new Error(`Telegram ${method} HTTP ${res.status}: ${data.description || "failed"}`);
  }
  return data.result;
}

async function sendText(env, chatId, text, replyMarkup = null) {
  const chunks = [];
  let rest = String(text || "").trim();
  while (rest.length > 3900) {
    let idx = rest.lastIndexOf("\n", 3900);
    if (idx < 1500) idx = 3900;
    chunks.push(rest.slice(0, idx));
    rest = rest.slice(idx).trim();
  }
  if (rest) chunks.push(rest);

  for (let i = 0; i < chunks.length; i++) {
    const payload = {
      chat_id: chatId,
      text: chunks[i],
      parse_mode: "HTML",
      disable_web_page_preview: true,
      ...(i === chunks.length - 1 && replyMarkup ? { reply_markup: replyMarkup } : {}),
    };
    try {
      await tgCall(env, "sendMessage", payload);
    } catch {
      delete payload.parse_mode;
      payload.text = chunks[i].replace(/<[^>]+>/g, "");
      await tgCall(env, "sendMessage", payload);
    }
  }
}

async function sendBlobFile(env, method, fieldName, chatId, bytes, filename, mime, caption, extra = {}) {
  const form = new FormData();
  form.append("chat_id", String(chatId));
  form.append(fieldName, new Blob([bytes], { type: mime }), filename);
  if (caption) {
    form.append("caption", caption.slice(0, 1000));
    form.append("parse_mode", "HTML");
  }
  for (const [k, v] of Object.entries(extra)) form.append(k, String(v));
  await tgCall(env, method, form, true);
}

/* ---------------- Resilient LLM Failover (Gemini -> Groq) ---------------- */

async function callLLM(env, { system, user, jsonMode = false, maxTokens = 2500, temperature = 0.4 }) {
  if (env.GEMINI_API_KEY) {
    for (const model of GEMINI_MODELS) {
      try {
        const res = await fetch(
          `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`,
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "x-goog-api-key": env.GEMINI_API_KEY,
            },
            body: JSON.stringify({
              systemInstruction: { parts: [{ text: system }] },
              contents: [{ role: "user", parts: [{ text: user }] }],
              generationConfig: {
                temperature,
                maxOutputTokens: maxTokens,
                ...(jsonMode ? { responseMimeType: "application/json" } : {}),
              },
            }),
          }
        );
        const data = await res.json();
        const text = (data?.candidates?.[0]?.content?.parts || [])
          .filter((p) => !p.thought && typeof p.text === "string")
          .map((p) => p.text)
          .join("")
          .trim();
        if (res.ok && text) return text;
      } catch {
        /* try next model */
      }
    }
  }

  if (env.GROQ_API_KEY) {
    const res = await fetch("https://api.groq.com/openai/v1/chat/completions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${env.GROQ_API_KEY}`,
      },
      body: JSON.stringify({
        model: GROQ_MODEL,
        messages: [
          { role: "system", content: system },
          { role: "user", content: user },
        ],
        temperature,
        max_completion_tokens: maxTokens,
        ...(jsonMode ? { response_format: { type: "json_object" } } : {}),
      }),
    });
    const data = await res.json();
    const text = String(data?.choices?.[0]?.message?.content || "").trim();
    if (res.ok && text) return text;
  }

  throw new Error("All LLM engines failed");
}

function parseJsonLoose(text) {
  const clean = String(text || "").trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  try {
    return JSON.parse(clean);
  } catch {
    return JSON.parse(clean.slice(clean.indexOf("{"), clean.lastIndexOf("}") + 1));
  }
}

/* ---------------- In-Memory Dual-Voice WAV Engine (Zero fs) ---------------- */

function base64ToUint8(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function fetchTtsPcm(env, voiceName, spokenText) {
  if (!env.GEMINI_API_KEY || !spokenText) return null;
  const res = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${TTS_MODEL}:generateContent`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": env.GEMINI_API_KEY,
      },
      body: JSON.stringify({
        contents: [{ parts: [{ text: `${READ_ALOUD_DIRECTIVE}${spokenText}` }] }],
        generationConfig: {
          responseModalities: ["AUDIO"],
          speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName } } },
        },
      }),
    }
  );
  const data = await res.json().catch(() => null);
  const part = (data?.candidates?.[0]?.content?.parts || []).find((p) => p?.inlineData?.data);
  if (!res.ok || !part) return null;
  let pcm = base64ToUint8(part.inlineData.data);
  if (pcm.length > 44 && pcm[0] === 82 && pcm[1] === 73 && pcm[2] === 70 && pcm[3] === 70) {
    pcm = pcm.slice(44);
  }
  return pcm.length % 2 ? pcm.slice(0, pcm.length - 1) : pcm;
}

function packWav(pcm) {
  const header = new ArrayBuffer(44);
  const view = new DataView(header);
  const writeStr = (off, s) => {
    for (let i = 0; i < s.length; i++) view.setUint8(off + i, s.charCodeAt(i));
  };
  writeStr(0, "RIFF");
  view.setUint32(4, 36 + pcm.length, true);
  writeStr(8, "WAVE");
  writeStr(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, 24000, true);
  view.setUint32(28, 48000, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, "data");
  view.setUint32(40, pcm.length, true);

  const wav = new Uint8Array(44 + pcm.length);
  wav.set(new Uint8Array(header), 0);
  wav.set(pcm, 44);
  return wav;
}

async function synthesizeDualVoiceWav(env, hookText, briefingText) {
  const hookPcm = await fetchTtsPcm(env, "Kore", hookText).catch(() => null);
  if (hookPcm) await new Promise((r) => setTimeout(r, 1800));
  const briefPcm = await fetchTtsPcm(env, "Charon", briefingText).catch(() => null);

  const parts = [];
  if (hookPcm) parts.push(hookPcm);
  if (hookPcm && briefPcm) parts.push(new Uint8Array(Math.floor(24000 * 2 * 0.45)));
  if (briefPcm) parts.push(briefPcm);
  if (!parts.length) return null;

  const total = parts.reduce((acc, p) => acc + p.length, 0);
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const p of parts) {
    merged.set(p, offset);
    offset += p.length;
  }
  return packWav(merged);
}

/* ---------------- Edition Builder & Broadsheet HTML ---------------- */

function buildBroadsheetHtml(edition, dateIST, lang) {
  const esc = (s) =>
    String(s || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const storiesHtml = (edition.stories || [])
    .map(
      (s, i) => `
      <article class="story">
        <div class="cat">${esc(s.category || "NEWS")} • #${i + 1}</div>
        <h2>${esc(s.headline)}</h2>
        <p class="core"><strong>${lang === "bn" ? "মূল সংকেত:" : "Core Signal:"}</strong> ${esc(s.core)}</p>
        <p><strong>${lang === "bn" ? "মূল চালিকাশক্তি:" : "First-Principles Driver:"}</strong> ${esc(s.driver)}</p>
        <p class="paradox"><strong>${lang === "bn" ? "ভবিষ্যতের প্রশ্ন:" : "Future Paradox:"}</strong> ${esc(s.paradox)}</p>
        <div class="src">${esc(s.source)}</div>
      </article>`
    )
    .join("");

  return `<!DOCTYPE html>
<html lang="${lang}">
<head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${BRAND} — ${dateIST}</title>
<link href="https://fonts.googleapis.com/css2?family=Noto+Sans+Bengali:wght@400;600;700&family=Playfair+Display:wght@700&display=swap" rel="stylesheet">
<style>
  body{font-family:'Noto Sans Bengali',Georgia,serif;background:#faf8f4;color:#1a1a1a;margin:0;padding:24px;line-height:1.65;}
  .sheet{max-width:960px;margin:auto;background:#fff;padding:32px;border:1px solid #d4cfc7;box-shadow:0 4px 20px rgba(0,0,0,.05);}
  header{text-align:center;border-bottom:3px double #1a1a1a;padding-bottom:16px;margin-bottom:24px;}
  h1{font-family:'Playfair Display',serif;font-size:2.3rem;margin:0;letter-spacing:1px;}
  .meta{font-size:.9rem;color:#555;margin-top:6px;}
  .grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(280px,1fr));gap:22px;}
  .story{border-bottom:1px solid #e5e0d8;padding-bottom:14px;}
  .cat{font-size:.75rem;font-weight:700;text-transform:uppercase;color:#8b0000;letter-spacing:.8px;}
  h2{font-size:1.2rem;margin:6px 0 10px;}
  .paradox{font-style:italic;color:#333;background:#f5f2eb;padding:8px 10px;border-left:3px solid #8b0000;}
  .src{font-size:.8rem;color:#666;margin-top:6px;}
</style>
</head>
<body><div class="sheet">
  <header>
    <h1>${BRAND}</h1>
    <div class="meta">${dateIST} (IST) • ${lang === "bn" ? "বাংলা সংস্করণ" : "English Edition"} • ${BRAND_AI}</div>
  </header>
  <main class="grid">${storiesHtml}</main>
</div></body></html>`;
}

async function getOrBuildEdition(env, dateIST, lang) {
  const cacheKey = `edition:${dateIST}:${lang}`;
  const cached = await kvGetJson(env, cacheKey, null);
  if (cached) return cached;

  const rawStories = await fetchVerifiedNews(env.TAVILY_API_KEY || null);
  const topStories = (rawStories || []).slice(0, 6);
  const langName = lang === "bn" ? "Bengali (বাংলা)" : "English";

  const system =
    `You are ${BRAND_AI}, Chief Editor of "${BRAND}". Write strictly in ${langName}. ` +
    `Synthesize the supplied news into valid JSON: ` +
    `{"stories":[{"category":"...","headline":"...","source":"...","core":"...","driver":"...","paradox":"..."}],` +
    `"audio":{"hook":"25-35 spoken words curiosity question","briefing":"150-180 spoken words calm briefing ending with a sign-off for ${BRAND}"}}. ` +
    `Pure prose in audio fields (no markdown, no emojis, no labels). Never mention personal or creator names.`;

  const user = JSON.stringify(
    topStories.map((s) => ({
      category: s.category,
      headline: s.headline,
      source: s.source,
      summary: s.verified_context || s.raw_summary,
    }))
  );

  const rawJson = await callLLM(env, { system, user, jsonMode: true, maxTokens: 4000, temperature: 0.35 });
  const edition = parseJsonLoose(rawJson);
  edition.dateIST = dateIST;
  edition.lang = lang;

  // Cache for 48 hours in KV
  await kvPutJson(env, cacheKey, edition, 172800);
  return edition;
}

async function deliverEdition(env, chatId, lang) {
  const dateIST = getIstDate();
  const edition = await getOrBuildEdition(env, dateIST, lang);
  const html = buildBroadsheetHtml(edition, dateIST, lang);

  await sendText(
    env,
    chatId,
    lang === "bn"
      ? `📰 <b>${BRAND}</b>\n📅 তারিখ: ${dateIST} (IST) | মোট প্রতিবেদন: ${(edition.stories || []).length}টি`
      : `📰 <b>${BRAND}</b>\n📅 Date: ${dateIST} (IST) | Stories: ${(edition.stories || []).length}`
  );

  await sendBlobFile(
    env,
    "sendDocument",
    "document",
    chatId,
    new TextEncoder().encode(html),
    `MARDI_Edition_${dateIST}_${lang}.html`,
    "text/html",
    lang === "bn"
      ? `📄 <b>${BRAND}</b> — ব্রডশিট সংস্করণ (${dateIST})`
      : `📄 <b>${BRAND}</b> — Broadsheet Edition (${dateIST})`
  );

  const hook = edition?.audio?.hook || "";
  const briefing = edition?.audio?.briefing || "";
  const wavBytes = await synthesizeDualVoiceWav(env, hook, briefing);

  if (wavBytes) {
    await sendBlobFile(
      env,
      "sendAudio",
      "audio",
      chatId,
      wavBytes,
      `MARDI_Briefing_${dateIST}_${lang}.wav`,
      "audio/wav",
      lang === "bn" ? `🎧 <b>${BRAND_AI} অডিও ব্রিফিং</b> (${dateIST})` : `🎧 <b>${BRAND_AI} Audio Briefing</b> (${dateIST})`,
      { title: `${BRAND} (${dateIST})`, performer: BRAND_AI }
    );
  } else if (hook || briefing) {
    await sendText(
      env,
      chatId,
      `📝 <b>${BRAND_AI} Briefing Script</b>\n\n${hook}\n\n${briefing}`
    );
  }
}

/* ---------------- Telegram Update Router ---------------- */

const LANG_KEYBOARD = {
  inline_keyboard: [
    [
      { text: "বাংলা (Bengali)", callback_data: "lang_bn" },
      { text: "English", callback_data: "lang_en" },
    ],
  ],
};

async function upsertUser(env, chatId, patch = {}) {
  const users = await kvGetJson(env, "users:all", {});
  const key = String(chatId);
  users[key] = { ...(users[key] || { chatId: key, subscribed: true }), ...patch, updatedAt: new Date().toISOString() };
  await kvPutJson(env, "users:all", users);
  return users[key];
}

async function handleUpdate(env, update) {
  if (update.callback_query) {
    const cb = update.callback_query;
    const chatId = cb.message?.chat?.id;
    await tgCall(env, "answerCallbackQuery", { callback_query_id: cb.id }).catch(() => {});
    if (!chatId) return;

    if (cb.data === "lang_bn" || cb.data === "lang_en") {
      const lang = cb.data === "lang_bn" ? "bn" : "en";
      await upsertUser(env, chatId, { language: lang, subscribed: true });
      const dateIST = getIstDate();
      const cached = await kvGetJson(env, `edition:${dateIST}:${lang}`, null);
      const msg =
        lang === "bn"
          ? `✅ আপনার ভাষা <b>বাংলা</b> হিসেবে লক করা হয়েছে। প্রতিদিন সকাল ৯:৩০-এ আপনি ${BRAND} পাবেন।`
          : `✅ Language locked to <b>English</b>. You will receive ${BRAND} daily at 09:30 AM IST.`;
      const btn = cached
        ? {
            inline_keyboard: [
              [
                {
                  text: lang === "bn" ? "📰 আজকের এডিশন এখনই দেখুন" : "📰 Get Today's Edition Now",
                  callback_data: "send_cached_edition",
                },
              ],
            ],
          }
        : null;
      await sendText(env, chatId, msg, btn);
      return;
    }

    if (cb.data === "send_cached_edition") {
      const users = await kvGetJson(env, "users:all", {});
      const lang = users[String(chatId)]?.language || "bn";
      await deliverEdition(env, chatId, lang);
    }
    return;
  }

  const msg = update.message;
  const chatId = msg?.chat?.id;
  const text = String(msg?.text || "").trim();
  if (!chatId || !text) return;

  if (/^\/(start|language|lang)\b/i.test(text)) {
    await upsertUser(env, chatId, { subscribed: true });
    await sendText(
      env,
      chatId,
      `<b>${BRAND}</b> • <b>${BRAND_AI}</b>\n\nআপনার ভাষা নির্বাচন করুন / Choose your language:`,
      LANG_KEYBOARD
    );
    return;
  }

  const users = await kvGetJson(env, "users:all", {});
  const lang = users[String(chatId)]?.language;
  if (!lang) {
    await sendText(env, chatId, "অনুগ্রহ করে আগে ভাষা নির্বাচন করুন / Please choose your language first:", LANG_KEYBOARD);
    return;
  }

  // Edition request
  if (/^\/edition\b|আজকের\s*(খবর|এডিশন|পত্রিকা|সংবাদপত্র)|today'?s?\s*(edition|newspaper|briefing)/i.test(text)) {
    await sendText(
      env,
      chatId,
      lang === "bn" ? "⏳ আজকের সংস্করণ প্রস্তুত করা হচ্ছে…" : "⏳ Preparing today's edition…"
    );
    await deliverEdition(env, chatId, lang);
    return;
  }

  // Conversational AI / YouTube Script / Research
  await tgCall(env, "sendChatAction", { chat_id: chatId, action: "typing" }).catch(() => {});
  const langRule = lang === "bn" ? "Reply strictly in natural, sharp Bengali (বাংলা)." : "Reply strictly in crisp English.";
  const isScript = /ইউটিউব|স্ক্রিপ্ট|youtube|script/i.test(text);
  const system =
    `You are ${BRAND_AI}, the conversational assistant of "${BRAND}". ${langRule} ` +
    (isScript
      ? "Write a punchy YouTube script with 4 bold sections: Curiosity Hook, Core Breakdown, First-Principles Insight, and Closing CTA. "
      : "Be warm, concise, and first-principles minded. ") +
    `Never mention personal or creator names. Brand strictly as "${BRAND}" or "${BRAND_AI}".`;

  const reply = await callLLM(env, { system, user: text, maxTokens: 1500, temperature: 0.5 });
  await sendText(env, chatId, reply.replace(/\*\*(.+?)\*\*/g, "<b>$1</b>"));
}

/* ---------------- Cloudflare Worker Entrypoint ---------------- */

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (url.pathname === "/set-webhook") {
      if (!env.TELEGRAM_BOT_TOKEN) return new Response("Missing TELEGRAM_BOT_TOKEN", { status: 500 });
      const webhookUrl = `${url.origin}/webhook`;
      const result = await tgCall(env, "setWebhook", { url: webhookUrl });
      return Response.json({ ok: true, webhookUrl, result });
    }

    if (url.pathname === "/webhook" && request.method === "POST") {
      const update = await request.json().catch(() => null);
      if (update) {
        ctx.waitUntil(
          handleUpdate(env, update).catch((err) => console.error("[worker] update error:", err?.message || err))
        );
      }
      return new Response("OK", { status: 200 });
    }

    return Response.json({
      service: BRAND,
      status: "online",
      dateIST: getIstDate(),
      kvBound: Boolean(env.MARDI_KV),
      hint: "Open /set-webhook once after adding secrets to connect Telegram.",
    });
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil(
      (async () => {
        const dateIST = getIstDate();
        const users = await kvGetJson(env, "users:all", {});
        const list = Object.values(users).filter((u) => u && u.subscribed !== false && u.language);
        const activeLangs = [...new Set(list.map((u) => u.language))];

        if (event.cron === "55 3 * * *") {
          for (const lang of activeLangs) {
            await getOrBuildEdition(env, dateIST, lang).catch((e) => console.error("Pre-build error:", e));
          }
        } else if (event.cron === "0 4 * * *") {
          for (const user of list) {
            await deliverEdition(env, user.chatId, user.language).catch((e) =>
              console.error(`Broadcast error (${user.chatId}):`, e)
            );
            await new Promise((r) => setTimeout(r, 250));
          }
        }
      })()
    );
  },
};
