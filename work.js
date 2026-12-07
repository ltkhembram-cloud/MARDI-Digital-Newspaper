/**
 * worker.js
 * MARDI Digital Newspaper — Cloudflare Workers Production Edge Runtime
 * Zero-dependency ES Module | Live Google News RSS Grounding | KV Shared Cache | In-Memory Dual-Voice WAV
 */

const BRAND = "MARDI Digital Newspaper";
const BRAND_AI = "MARDI AI";
const TIME_ZONE = "Asia/Kolkata";

const GEMINI_MODELS = [
  "gemini-3.5-flash",
  "gemini-3.5-flash-lite",
  "gemini-3-flash-preview",
];
const GROQ_MODEL = "openai/gpt-oss-120b";
const TTS_MODEL = "gemini-2.5-flash-preview-tts";

const EDITION_TTL_SECONDS = 172800; // 48 hours
const BROADCAST_DELAY_MS = 250;

const READ_ALOUD_DIRECTIVE =
  "Read aloud the following broadcast segment verbatim in a clear, calm, studio newsroom voice. " +
  "Do not reply, explain, or add any extra words:\n\n";

const MEMORY_KV_FALLBACK = new Map();

const LANG_KEYBOARD = {
  inline_keyboard: [
    [
      { text: "বাংলা (Bengali)", callback_data: "lang_bn" },
      { text: "English", callback_data: "lang_en" },
    ],
  ],
};

/* ============================================================================
 * 1. TIME, SANITIZATION & STORAGE UTILITIES
 * ========================================================================== */

function getIstNow() {
  const now = new Date();
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-GB", {
      timeZone: TIME_ZONE,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    })
      .formatToParts(now)
      .map((p) => [p.type, p.value])
  );
  const dateIST = `${parts.year}-${parts.month}-${parts.day}`;
  const fullIST = new Intl.DateTimeFormat("en-IN", {
    timeZone: TIME_ZONE,
    dateStyle: "full",
    timeStyle: "short",
  }).format(now);
  return { dateIST, fullIST, year: parts.year };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function decodeXmlEntities(str) {
  return String(str ?? "")
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/\s+/g, " ")
    .trim();
}

function formatMarkdownToTelegramHtml(text) {
  const escaped = escapeHtml(text);
  return escaped
    .replace(/\*\*(.+?)\*\*/g, "<b>$1</b>")
    .replace(/__(.+?)__/g, "<b>$1</b>")
    .replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, "$1<i>$2</i>")
    .replace(/`([^`\n]+)`/g, "<code>$1</code>");
}

function redactSecrets(message, env) {
  let clean = String(message ?? "Unknown error");
  const secrets = [
    env?.TELEGRAM_BOT_TOKEN,
    env?.GEMINI_API_KEY,
    env?.GROQ_API_KEY,
    env?.TAVILY_API_KEY,
  ];
  for (const s of secrets) {
    const trimmed = String(s || "").trim();
    if (trimmed && trimmed.length >= 8) {
      clean = clean.split(trimmed).join("[REDACTED]");
    }
  }
  return clean.replace(/key=[A-Za-z0-9_-]+/gi, "key=[REDACTED]");
}

async function fetchWithTimeout(url, options = {}, timeoutMs = 15000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function kvGetJson(env, key, fallback = null) {
  try {
    if (env.MARDI_KV) {
      const value = await env.MARDI_KV.get(key, "json");
      return value ?? fallback;
    }
    const entry = MEMORY_KV_FALLBACK.get(key);
    if (!entry) return fallback;
    if (entry.expiresAt && Date.now() > entry.expiresAt) {
      MEMORY_KV_FALLBACK.delete(key);
      return fallback;
    }
    return entry.value;
  } catch {
    return fallback;
  }
}

async function kvPutJson(env, key, value, ttlSeconds = null) {
  if (env.MARDI_KV) {
    const opts = ttlSeconds ? { expirationTtl: ttlSeconds } : undefined;
    await env.MARDI_KV.put(key, JSON.stringify(value), opts);
  } else {
    MEMORY_KV_FALLBACK.set(key, {
      value,
      expiresAt: ttlSeconds ? Date.now() + ttlSeconds * 1000 : null,
    });
  }
}

async function getAllUsers(env) {
  const users = await kvGetJson(env, "users:all", {});
  return users && typeof users === "object" ? users : {};
}

async function upsertUser(env, chatId, patch = {}) {
  const users = await getAllUsers(env);
  const key = String(chatId);
  users[key] = {
    ...(users[key] || { chatId: key, subscribed: true }),
    ...patch,
    chatId: key,
    updatedAt: new Date().toISOString(),
  };
  await kvPutJson(env, "users:all", users);
  return users[key];
}

/* ============================================================================
 * 2. TELEGRAM BOT API HELPERS
 * ========================================================================== */

async function tgCall(env, method, body, isFormData = false) {
  const token = String(env.TELEGRAM_BOT_TOKEN || "").trim();
  if (!token) throw new Error("TELEGRAM_BOT_TOKEN is not configured");

  const res = await fetchWithTimeout(
    `https://api.telegram.org/bot${token}/${method}`,
    {
      method: "POST",
      headers: isFormData ? undefined : { "Content-Type": "application/json" },
      body: isFormData ? body : JSON.stringify(body),
    },
    20000
  );
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.ok) {
    throw new Error(`Telegram ${method} HTTP ${res.status}: ${data.description || "request failed"}`);
  }
  return data.result;
}

async function sendText(env, chatId, htmlText, replyMarkup = null) {
  const chunks = [];
  let rest = String(htmlText || "").trim();
  while (rest.length > 3850) {
    let splitAt = rest.lastIndexOf("\n", 3850);
    if (splitAt < 1400) splitAt = rest.lastIndexOf(" ", 3850);
    if (splitAt < 1400) splitAt = 3850;
    chunks.push(rest.slice(0, splitAt).trim());
    rest = rest.slice(splitAt).trim();
  }
  if (rest) chunks.push(rest);

  for (let i = 0; i < chunks.length; i++) {
    const isLast = i === chunks.length - 1;
    const payload = {
      chat_id: chatId,
      text: chunks[i],
      parse_mode: "HTML",
      disable_web_page_preview: true,
      ...(isLast && replyMarkup ? { reply_markup: replyMarkup } : {}),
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

async function sendBinaryFile(env, method, fieldName, chatId, bytes, filename, mime, caption, extraFields = {}) {
  const form = new FormData();
  form.append("chat_id", String(chatId));
  form.append(fieldName, new Blob([bytes], { type: mime }), filename);
  if (caption) {
    form.append("caption", String(caption).slice(0, 1000));
    form.append("parse_mode", "HTML");
  }
  for (const [k, v] of Object.entries(extraFields)) {
    if (v !== undefined && v !== null) form.append(k, String(v));
  }
  await tgCall(env, method, form, true);
}

/* ============================================================================
 * 3. ZERO-KEY LIVE GROUNDING (GOOGLE NEWS RSS + OPTIONAL TAVILY)
 * ========================================================================== */

function parseGoogleRssXml(xml, limit = 6) {
  const items = xml.match(/<item>[\s\S]*?<\/item>/g) || [];
  const parsed = [];

  for (const block of items) {
    if (parsed.length >= limit) break;
    const rawTitle = (block.match(/<title>([\s\S]*?)<\/title>/i) || [])[1];
    const rawLink = (block.match(/<link>([\s\S]*?)<\/link>/i) || [])[1];
    const rawPubDate = (block.match(/<pubDate>([\s\S]*?)<\/pubDate>/i) || [])[1];
    const rawSource = (block.match(/<source[^>]*>([\s\S]*?)<\/source>/i) || [])[1];

    let title = decodeXmlEntities(rawTitle || "");
    const source = decodeXmlEntities(rawSource || "Google News");
    if (source && title.endsWith(` - ${source}`)) {
      title = title.slice(0, -(` - ${source}`).length).trim();
    }
    const url = decodeXmlEntities(rawLink || "");
    const publishedAt = decodeXmlEntities(rawPubDate || "");

    if (title) {
      parsed.push({ title, source, url, publishedAt, snippet: "" });
    }
  }
  return parsed;
}

async function fetchGoogleRss(query, lang = "en", limit = 5) {
  const { year } = getIstNow();
  const hasYear = /\b20\d{2}\b/.test(query);
  const fullQuery = hasYear ? query : `${query} ${year}`;
  const hl = lang === "bn" ? "bn" : "en-IN";
  const ceid = lang === "bn" ? "IN:bn" : "IN:en";
  const url = `https://news.google.com/rss/search?q=${encodeURIComponent(fullQuery)}&hl=${hl}&gl=IN&ceid=${ceid}`;

  try {
    const res = await fetchWithTimeout(
      url,
      {
        headers: {
          "User-Agent": "Mozilla/5.0 (compatible; MARDI-EdgeBot/1.0)",
          Accept: "application/rss+xml, application/xml, text/xml",
        },
      },
      10000
    );
    if (!res.ok) return [];
    const xml = await res.text();
    return parseGoogleRssXml(xml, limit);
  } catch {
    return [];
  }
}

async function fetchOptionalTavily(env, query, maxResults = 4) {
  const apiKey = String(env.TAVILY_API_KEY || "").trim();
  if (!apiKey) return [];
  const { year } = getIstNow();
  const fullQuery = /\b20\d{2}\b/.test(query) ? query : `${query} ${year}`;

  try {
    const res = await fetchWithTimeout(
      "https://api.tavily.com/search",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          api_key: apiKey,
          query: fullQuery,
          search_depth: "basic",
          max_results: maxResults,
          days: 7,
        }),
      },
      10000
    );
    if (!res.ok) return [];
    const data = await res.json().catch(() => ({}));
    return (data.results || [])
      .filter((item) => item?.title)
      .map((item) => {
        let hostname = "Web";
        try {
          hostname = new URL(item.url).hostname.replace(/^www\./, "");
        } catch {
          hostname = "Web";
        }
        return {
          title: String(item.title).trim(),
          source: hostname,
          url: String(item.url || "").trim(),
          publishedAt: String(item.published_date || "").trim(),
          snippet: String(item.content || "").slice(0, 260).trim(),
        };
      });
  } catch {
    return [];
  }
}

function deduplicateItems(items, limit) {
  const seen = new Set();
  const out = [];
  for (const item of items) {
    const norm = String(item.title || "")
      .toLowerCase()
      .replace(/[^\p{L}\p{N}]+/gu, " ")
      .trim()
      .slice(0, 64);
    if (!norm || seen.has(norm)) continue;
    seen.add(norm);
    out.push(item);
    if (out.length >= limit) break;
  }
  return out;
}

async function fetchLiveQueryContext(env, query, limit = 5) {
  const hasBengali = /[\u0980-\u09FF]/.test(query);
  const rssTasks = hasBengali
    ? [fetchGoogleRss(query, "bn", limit), fetchGoogleRss(query, "en", 3)]
    : [fetchGoogleRss(query, "en", limit)];

  const [tavilyItems, ...rssBatches] = await Promise.all([
    fetchOptionalTavily(env, query, 3),
    ...rssTasks,
  ]);

  const merged = [...tavilyItems, ...rssBatches.flat()];
  return deduplicateItems(merged, limit);
}

async function fetchFourPillarNews(env) {
  const pillars = [
    { pillar: "India", query: "India breaking news politics economy" },
    { pillar: "World", query: "World geopolitics international news" },
    { pillar: "Science & AI", query: "Artificial Intelligence quantum physics space science" },
    { pillar: "Sports", query: "Cricket India live match sports" },
  ];

  const batches = await Promise.all(
    pillars.map(async ({ pillar, query }) => {
      const [rss, tavily] = await Promise.all([
        fetchGoogleRss(query, "en", 4),
        fetchOptionalTavily(env, query, 2),
      ]);
      return deduplicateItems([...tavily, ...rss], 3).map((item) => ({
        ...item,
        pillar,
      }));
    })
  );

  return deduplicateItems(batches.flat(), 10);
}

/* ============================================================================
 * 4. RESILIENT LLM WATERFALL (GEMINI 3.5/3 SERIES -> OPTIONAL GROQ FAILOVER)
 * ========================================================================== */

async function callLLM(env, { system, user, jsonMode = false, maxTokens = 2400, temperature = 0.3 }) {
  const geminiKey = String(env.GEMINI_API_KEY || "").trim();
  const groqKey = String(env.GROQ_API_KEY || "").trim();
  const errors = [];

  if (geminiKey) {
    for (const model of GEMINI_MODELS) {
      try {
        const res = await fetchWithTimeout(
          `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${geminiKey}`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              systemInstruction: { parts: [{ text: system }] },
              contents: [{ role: "user", parts: [{ text: user }] }],
              generationConfig: {
                temperature,
                maxOutputTokens: maxTokens,
                ...(jsonMode ? { responseMimeType: "application/json" } : {}),
              },
            }),
          },
          28000
        );

        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          errors.push(`${model}: ${data?.error?.message || `HTTP ${res.status}`}`);
          continue;
        }

        const text = (data?.candidates?.[0]?.content?.parts || [])
          .filter((p) => !p.thought && typeof p.text === "string")
          .map((p) => p.text)
          .join("")
          .trim();

        if (text) return text;
        errors.push(`${model}: empty response`);
      } catch (err) {
        errors.push(`${model}: ${err?.message || String(err)}`);
      }
    }
  } else {
    errors.push("GEMINI_API_KEY missing");
  }

  if (groqKey) {
    try {
      const res = await fetchWithTimeout(
        "https://api.groq.com/openai/v1/chat/completions",
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${groqKey}`,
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
        },
        25000
      );

      const data = await res.json().catch(() => ({}));
      const text = String(data?.choices?.[0]?.message?.content || "").trim();
      if (res.ok && text) return text;
      errors.push(`groq: ${data?.error?.message || `HTTP ${res.status}`}`);
    } catch (err) {
      errors.push(`groq: ${err?.message || String(err)}`);
    }
  }

  throw new Error(`All LLM engines failed (${errors.join(" | ")})`);
}

function parseJsonStrict(raw) {
  const stripped = String(raw || "")
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();

  try {
    return JSON.parse(stripped);
  } catch {
    const start = stripped.indexOf("{");
    const end = stripped.lastIndexOf("}");
    if (start !== -1 && end > start) {
      return JSON.parse(stripped.slice(start, end + 1));
    }
    throw new Error("Invalid JSON returned by editorial engine");
  }
}

/* ============================================================================
 * 5. IN-MEMORY DUAL-VOICE WAV ENGINE (KORE + CHARON, 24KHZ 16-BIT MONO PCM)
 * ========================================================================== */

function base64ToUint8(b64) {
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

function stripWavHeaderIfPresent(bytes) {
  if (
    bytes.length > 44 &&
    bytes[0] === 0x52 && // R
    bytes[1] === 0x49 && // I
    bytes[2] === 0x46 && // F
    bytes[3] === 0x46    // F
  ) {
    // Locate "data" chunk dynamically, fallback to 44-byte offset
    for (let i = 12; i < Math.min(bytes.length - 8, 256); i++) {
      if (
        bytes[i] === 0x64 &&     // d
        bytes[i + 1] === 0x61 && // a
        bytes[i + 2] === 0x74 && // t
        bytes[i + 3] === 0x61    // a
      ) {
        return bytes.slice(i + 8);
      }
    }
    return bytes.slice(44);
  }
  return bytes;
}

async function fetchTtsPcm(env, voiceName, spokenText) {
  const apiKey = String(env.GEMINI_API_KEY || "").trim();
  const cleanText = String(spokenText || "").replace(/[*#_`~]/g, "").trim();
  if (!apiKey || !cleanText) return null;

  const res = await fetchWithTimeout(
    `https://generativelanguage.googleapis.com/v1beta/models/${TTS_MODEL}:generateContent?key=${apiKey}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        contents: [{ parts: [{ text: `${READ_ALOUD_DIRECTIVE}${cleanText}` }] }],
        generationConfig: {
          responseModalities: ["AUDIO"],
          speechConfig: {
            voiceConfig: {
              prebuiltVoiceConfig: { voiceName },
            },
          },
        },
      }),
    },
    22000
  );

  if (!res.ok) return null;
  const data = await res.json().catch(() => null);
  const part = (data?.candidates?.[0]?.content?.parts || []).find((p) => p?.inlineData?.data);
  if (!part) return null;

  let pcm = stripWavHeaderIfPresent(base64ToUint8(part.inlineData.data));
  if (pcm.length % 2 !== 0) pcm = pcm.slice(0, pcm.length - 1);
  return pcm.length > 0 ? pcm : null;
}

function packPcmToWav(pcmBytes, sampleRate = 24000) {
  const numChannels = 1;
  const bitsPerSample = 16;
  const byteRate = sampleRate * numChannels * (bitsPerSample / 8);
  const blockAlign = numChannels * (bitsPerSample / 8);

  const header = new ArrayBuffer(44);
  const view = new DataView(header);
  const writeAscii = (offset, str) => {
    for (let i = 0; i < str.length; i++) view.setUint8(offset + i, str.charCodeAt(i));
  };

  writeAscii(0, "RIFF");
  view.setUint32(4, 36 + pcmBytes.length, true);
  writeAscii(8, "WAVE");
  writeAscii(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // Linear PCM
  view.setUint16(22, numChannels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, byteRate, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, bitsPerSample, true);
  writeAscii(36, "data");
  view.setUint32(40, pcmBytes.length, true);

  const wav = new Uint8Array(44 + pcmBytes.length);
  wav.set(new Uint8Array(header), 0);
  wav.set(pcmBytes, 44);
  return wav;
}

async function synthesizeDualVoiceWav(env, hookText, briefingText) {
  const hookPcm = await fetchTtsPcm(env, "Kore", hookText).catch(() => null);
  if (hookPcm) await sleep(1000);
  const briefPcm = await fetchTtsPcm(env, "Charon", briefingText).catch(() => null);

  const segments = [];
  if (hookPcm) segments.push(hookPcm);
  if (hookPcm && briefPcm) {
    // 0.45 seconds of 24kHz 16-bit mono silence (guaranteed even byte count)
    const silenceSamples = Math.floor(24000 * 0.45);
    segments.push(new Uint8Array(silenceSamples * 2));
  }
  if (briefPcm) segments.push(briefPcm);
  if (segments.length === 0) return null;

  const totalLength = segments.reduce((sum, seg) => sum + seg.length, 0);
  const mergedPcm = new Uint8Array(totalLength);
  let offset = 0;
  for (const seg of segments) {
    mergedPcm.set(seg, offset);
    offset += seg.length;
  }
  return packPcmToWav(mergedPcm, 24000);
}

/* ============================================================================
 * 6. DAILY BROADSHEET EDITION ENGINE (KV CACHED)
 * ========================================================================== */

function buildBroadsheetHtml(edition, dateIST, fullIST, lang) {
  const isBn = lang === "bn";
  const labels = isBn
    ? {
        editionTag: "বাংলা দৈনিক সংস্করণ",
        core: "মূল সংকেত",
        driver: "মূল চালিকাশক্তি",
        paradox: "ভবিষ্যতের প্রশ্ন",
        briefingTitle: "অডিও ব্রিফিং স্ক্রিপ্ট",
        footer: `${BRAND} • ${BRAND_AI} কর্তৃক প্রস্তুতকৃত`,
      }
    : {
        editionTag: "English Daily Edition",
        core: "Core Signal",
        driver: "First-Principles Driver",
        paradox: "Future Paradox",
        briefingTitle: "Audio Briefing Transcript",
        footer: `Published by ${BRAND} • Powered by ${BRAND_AI}`,
      };

  const storiesHtml = (edition.stories || [])
    .map(
      (story, idx) => `
      <article class="story${idx === 0 ? " lead-story" : ""}">
        <div class="kicker">${escapeHtml(story.category || "NEWS")} &bull; #${idx + 1}</div>
        <h2>${escapeHtml(story.headline)}</h2>
        <p class="signal"><strong>${labels.core}:</strong> ${escapeHtml(story.core)}</p>
        <p class="driver"><strong>${labels.driver}:</strong> ${escapeHtml(story.driver)}</p>
        <blockquote class="paradox"><strong>${labels.paradox}:</strong> ${escapeHtml(story.paradox)}</blockquote>
        <div class="source-line">${escapeHtml(story.source || "Verified Feed")}</div>
      </article>`
    )
    .join("\n");

  const hook = edition?.audio?.hook ? `<p class="hook-line">${escapeHtml(edition.audio.hook)}</p>` : "";
  const briefing = edition?.audio?.briefing ? `<p>${escapeHtml(edition.audio.briefing)}</p>` : "";

  return `<!DOCTYPE html>
<html lang="${lang}">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${BRAND} — ${escapeHtml(dateIST)}</title>
  <link rel="preconnect" href="https://fonts.googleapis.com">
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
  <link href="https://fonts.googleapis.com/css2?family=Noto+Sans+Bengali:wght@400;600;700&family=Playfair+Display:ital,wght@0,700;0,900;1,600&display=swap" rel="stylesheet">
  <style>
    :root {
      --paper: #f8f5ee;
      --sheet: #ffffff;
      --ink: #161616;
      --muted: #525252;
      --accent: #8c1d18;
      --rule: #d6cfc2;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      padding: 24px 14px;
      background: var(--paper);
      color: var(--ink);
      font-family: 'Noto Sans Bengali', Georgia, 'Times New Roman', serif;
      line-height: 1.68;
      -webkit-font-smoothing: antialiased;
    }
    .broadsheet {
      max-width: 1020px;
      margin: 0 auto;
      background: var(--sheet);
      border: 1px solid var(--rule);
      padding: 36px 34px 28px;
      box-shadow: 0 8px 30px rgba(0, 0, 0, 0.06);
    }
    .masthead {
      text-align: center;
      border-top: 4px solid var(--ink);
      border-bottom: 3px double var(--ink);
      padding: 18px 0 14px;
      margin-bottom: 26px;
    }
    .masthead h1 {
      font-family: 'Playfair Display', Georgia, serif;
      font-weight: 900;
      font-size: clamp(1.9rem, 4.5vw, 3rem);
      letter-spacing: 0.04em;
      margin: 0;
      text-transform: uppercase;
    }
    .meta-bar {
      display: flex;
      flex-wrap: wrap;
      justify-content: space-between;
      gap: 8px;
      margin-top: 12px;
      padding-top: 10px;
      border-top: 1px solid var(--rule);
      font-size: 0.85rem;
      color: var(--muted);
      font-weight: 600;
    }
    .grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(290px, 1fr));
      gap: 24px 28px;
    }
    .story {
      border-bottom: 1px solid var(--rule);
      padding-bottom: 18px;
      break-inside: avoid;
    }
    .lead-story {
      grid-column: 1 / -1;
      border-bottom: 2px solid var(--ink);
      padding-bottom: 22px;
    }
    .lead-story h2 {
      font-size: 1.65rem;
    }
    .kicker {
      font-size: 0.74rem;
      font-weight: 700;
      letter-spacing: 0.09em;
      text-transform: uppercase;
      color: var(--accent);
      margin-bottom: 6px;
    }
    h2 {
      font-family: 'Playfair Display', 'Noto Sans Bengali', serif;
      font-size: 1.24rem;
      line-height: 1.35;
      margin: 0 0 10px;
    }
    p {
      margin: 0 0 10px;
      font-size: 0.96rem;
    }
    .paradox {
      margin: 12px 0 10px;
      padding: 10px 12px;
      background: #f5f1e8;
      border-left: 3px solid var(--accent);
      font-style: italic;
      font-size: 0.92rem;
    }
    .source-line {
      font-size: 0.78rem;
      color: var(--muted);
      font-weight: 600;
      text-transform: uppercase;
      letter-spacing: 0.04em;
    }
    .briefing-box {
      margin-top: 26px;
      padding: 18px 20px;
      background: #faf8f3;
      border: 1px solid var(--rule);
    }
    .briefing-box h3 {
      margin: 0 0 8px;
      font-size: 0.95rem;
      text-transform: uppercase;
      letter-spacing: 0.06em;
      color: var(--accent);
    }
    .hook-line {
      font-weight: 700;
      color: var(--ink);
    }
    footer {
      margin-top: 24px;
      padding-top: 12px;
      border-top: 2px solid var(--ink);
      text-align: center;
      font-size: 0.82rem;
      color: var(--muted);
    }
    @media print {
      body { background: #fff; padding: 0; }
      .broadsheet { border: none; box-shadow: none; padding: 0; max-width: 100%; }
    }
  </style>
</head>
<body>
  <div class="broadsheet">
    <header class="masthead">
      <h1>${BRAND}</h1>
      <div class="meta-bar">
        <span>${escapeHtml(fullIST)} (IST)</span>
        <span>${labels.editionTag}</span>
        <span>${BRAND_AI}</span>
      </div>
    </header>
    <main class="grid">
      ${storiesHtml}
    </main>
    ${hook || briefing ? `<section class="briefing-box"><h3>${labels.briefingTitle}</h3>${hook}${briefing}</section>` : ""}
    <footer>${labels.footer} &bull; ${escapeHtml(dateIST)}</footer>
  </div>
</body>
</html>`;
}

async function getOrBuildEdition(env, dateIST, fullIST, lang) {
  const cacheKey = `edition:${dateIST}:${lang}`;
  const cached = await kvGetJson(env, cacheKey, null);
  if (cached && Array.isArray(cached.stories) && cached.stories.length > 0) {
    return cached;
  }

  const rawFeed = await fetchFourPillarNews(env);
  if (rawFeed.length === 0) {
    throw new Error("Unable to fetch live RSS headlines right now");
  }

  const langLabel = lang === "bn" ? "Bengali (বাংলা)" : "English";
  const system =
    `CURRENT EXACT DATE & TIME: ${fullIST} (Asia/Kolkata).\n` +
    `You are ${BRAND_AI}, Chief Editor of "${BRAND}". Write strictly in natural, authoritative ${langLabel}.\n` +
    `Synthesize ONLY the supplied live ${dateIST} headlines into exactly 6 high-signal stories covering India, World/Geopolitics, Science/AI, and Cricket/Sports.\n` +
    `NEVER hallucinate or pull outdated 2024/2025 events.\n` +
    `Return ONLY valid JSON with this exact schema:\n` +
    `{\n` +
    `  "stories": [\n` +
    `    {\n` +
    `      "category": "India | World | Science & AI | Sports",\n` +
    `      "headline": "Crisp newspaper headline",\n` +
    `      "source": "Publisher name",\n` +
    `      "core": "2-sentence core factual signal",\n` +
    `      "driver": "First-principles structural driver behind this event",\n` +
    `      "paradox": "Sharp forward-looking strategic question or paradox"\n` +
    `    }\n` +
    `  ],\n` +
    `  "audio": {\n` +
    `    "hook": "25 to 35 spoken words opening curiosity question in pure prose",\n` +
    `    "briefing": "150 to 180 spoken words calm studio news briefing covering the top stories and ending with a sign-off for ${BRAND}"\n` +
    `  }\n` +
    `}\n` +
    `Audio fields must contain pure spoken prose with zero markdown, zero emojis, zero bullet symbols, and zero labels.\n` +
    `Never mention any personal or creator names; brand strictly as "${BRAND}" and "${BRAND_AI}".`;

  const rawJson = await callLLM(env, {
    system,
    user: `LIVE VERIFIED HEADLINES FOR ${dateIST}:\n${JSON.stringify(rawFeed)}`,
    jsonMode: true,
    maxTokens: 3600,
    temperature: 0.3,
  });

  const edition = parseJsonStrict(rawJson);
  if (!Array.isArray(edition.stories) || edition.stories.length === 0) {
    throw new Error("Editorial engine returned empty stories array");
  }

  edition.stories = edition.stories.slice(0, 6);
  edition.dateIST = dateIST;
  edition.fullIST = fullIST;
  edition.lang = lang;

  await kvPutJson(env, cacheKey, edition, EDITION_TTL_SECONDS);
  return edition;
}

async function deliverEdition(env, chatId, lang) {
  const { dateIST, fullIST } = getIstNow();
  const edition = await getOrBuildEdition(env, dateIST, fullIST, lang);
  const html = buildBroadsheetHtml(edition, dateIST, fullIST, lang);
  const storyCount = edition.stories.length;

  const headerMsg =
    lang === "bn"
      ? `📰 <b>${BRAND}</b>\n📅 তারিখ: ${dateIST} (IST) | মোট প্রতিবেদন: ${storyCount}টি`
      : `📰 <b>${BRAND}</b>\n📅 Date: ${dateIST} (IST) | Stories: ${storyCount}`;
  await sendText(env, chatId, headerMsg);

  await sendBinaryFile(
    env,
    "sendDocument",
    "document",
    chatId,
    new TextEncoder().encode(html),
    `MARDI_Edition_${dateIST}_${lang}.html`,
    "text/html; charset=utf-8",
    lang === "bn"
      ? `📄 <b>${BRAND}</b> — ব্রডশিট সংস্করণ (${dateIST})`
      : `📄 <b>${BRAND}</b> — Broadsheet Edition (${dateIST})`
  );

  const hook = String(edition?.audio?.hook || "").trim();
  const briefing = String(edition?.audio?.briefing || "").trim();
  const wavBytes = await synthesizeDualVoiceWav(env, hook, briefing);

  if (wavBytes) {
    await sendBinaryFile(
      env,
      "sendAudio",
      "audio",
      chatId,
      wavBytes,
      `MARDI_Briefing_${dateIST}_${lang}.wav`,
      "audio/wav",
      lang === "bn"
        ? `🎧 <b>${BRAND_AI} অডিও ব্রিফিং</b> (${dateIST})`
        : `🎧 <b>${BRAND_AI} Audio Briefing</b> (${dateIST})`,
      {
        title: `${BRAND} (${dateIST})`,
        performer: BRAND_AI,
      }
    );
  } else if (hook || briefing) {
    const fallbackTitle =
      lang === "bn"
        ? `📝 <b>${BRAND_AI} অডিও ব্রিফিং স্ক্রিপ্ট</b> (${dateIST})`
        : `📝 <b>${BRAND_AI} Audio Briefing Script</b> (${dateIST})`;
    await sendText(env, chatId, `${fallbackTitle}\n\n<b>${escapeHtml(hook)}</b>\n\n${escapeHtml(briefing)}`);
  }
}

/* ============================================================================
 * 7. TELEGRAM UPDATE ROUTER (ONBOARDING, EDITIONS, GROUNDED CHAT & SCRIPTS)
 * ========================================================================== */

function isSimpleGreeting(text) {
  return /^(hi|hello|hey|good\s*(morning|afternoon|evening|night)|thanks|thank\s*you|ok|okay|হাই|হ্যালো|নমস্কার|সুপ্রভাত|ধন্যবাদ|কেমন আছো?|কেমন আছেন?)[!।?.\s]*$/i.test(
    text
  );
}

function isEditionRequest(text) {
  return /^\/edition\b|আজকের\s*(খবর|এডিশন|সংস্করণ|পত্রিকা|সংবাদপত্র)|today'?s?\s*(edition|newspaper|briefing|broadsheet)/i.test(
    text
  );
}

function isYouTubeScriptRequest(text) {
  return /ইউটিউব|স্ক্রিপ্ট|youtube|script/i.test(text);
}

async function handleConversationalQuery(env, chatId, text, lang) {
  await tgCall(env, "sendChatAction", { chat_id: chatId, action: "typing" }).catch(() => {});

  const { dateIST, fullIST } = getIstNow();
  const liveSources = isSimpleGreeting(text) ? [] : await fetchLiveQueryContext(env, text, 5);
  const scriptMode = isYouTubeScriptRequest(text);

  const langRule =
    lang === "bn"
      ? "Reply strictly in natural, sharp Bengali (বাংলা)."
      : "Reply strictly in crisp, articulate English.";

  const groundingSection = liveSources.length
    ? `\n\nVERIFIED LIVE NEWS CONTEXT (${fullIST}):\n` +
      liveSources
        .map(
          (s, idx) =>
            `[${idx + 1}] ${s.title} (${s.source}${s.publishedAt ? `, ${s.publishedAt}` : ""})${s.snippet ? ` — ${s.snippet}` : ""}`
        )
        .join("\n")
    : "";

  const modeDirective = scriptMode
    ? "Format the response as a high-retention YouTube video script with exactly 4 bold sections: **Curiosity Hook**, **Core Breakdown**, **First-Principles Insight**, and **Closing CTA**.\n"
    : "Provide an accurate, concise, first-principles response. Cite live facts inline as [1], [2] when referencing the context below.\n";

  const system =
    `CURRENT EXACT DATE & TIME: ${fullIST} (Asia/Kolkata, ISO Date: ${dateIST}).\n` +
    `You are ${BRAND_AI}, the real-time intelligence assistant of "${BRAND}". ${langRule}\n` +
    `CRITICAL GROUNDING RULE: For all current news, sports/cricket updates, dates, and ongoing events, rely STRICTLY on the VERIFIED LIVE NEWS CONTEXT below and today's date (${dateIST}). ` +
    `NEVER hallucinate or present outdated 2024/2025 events as current news. If a live score or detail is absent from the context, state that transparently.\n` +
    modeDirective +
    `Never mention any personal or creator names; brand strictly as "${BRAND}" or "${BRAND_AI}".` +
    groundingSection;

  const rawReply = await callLLM(env, {
    system,
    user: text,
    jsonMode: false,
    maxTokens: 1800,
    temperature: scriptMode ? 0.45 : 0.3,
  });

  const formattedReply = formatMarkdownToTelegramHtml(rawReply);

  const sourceFooter = liveSources.length
    ? `\n\n<b>${lang === "bn" ? "সূত্রসমূহ:" : "Sources:"}</b>\n` +
      liveSources
        .slice(0, 4)
        .map((s, idx) => {
          const safeSource = escapeHtml(s.source);
          return s.url ? `[${idx + 1}] <a href="${escapeHtml(s.url)}">${safeSource}</a>` : `[${idx + 1}] ${safeSource}`;
        })
        .join(" • ")
    : "";

  await sendText(env, chatId, formattedReply + sourceFooter);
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

      const confirmText =
        lang === "bn"
          ? `✅ আপনার ভাষা <b>বাংলা</b> হিসেবে সেভ করা হয়েছে।\nপ্রতিদিন সকাল ৯:৩০ (IST)-এ আপনার কাছে <b>${BRAND}</b> পৌঁছে যাবে। এখনই আজকের সংস্করণ দেখতে নিচের বাটনে ট্যাপ করুন:`
          : `✅ Your language is set to <b>English</b>.\nYou will receive <b>${BRAND}</b> daily at 9:30 AM IST. Tap below to receive today's edition now:`;

      await sendText(env, chatId, confirmText, {
        inline_keyboard: [
          [
            {
              text: lang === "bn" ? "📰 আজকের এডিশন এখনই দেখুন" : "📰 Get Today's Edition Now",
              callback_data: "send_cached_edition",
            },
          ],
        ],
      });
      return;
    }

    if (cb.data === "send_cached_edition") {
      const users = await getAllUsers(env);
      const lang = users[String(chatId)]?.language || "bn";
      await sendText(
        env,
        chatId,
        lang === "bn"
          ? "⏳ আজকের সর্বশেষ সংস্করণ প্রস্তুত করা হচ্ছে…"
          : "⏳ Preparing today's latest edition…"
      );
      await deliverEdition(env, chatId, lang);
      return;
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
      `📰 <b>${BRAND}</b> • <b>${BRAND_AI}</b>\n\nআপনার ভাষা নির্বাচন করুন / Choose your language:`,
      LANG_KEYBOARD
    );
    return;
  }

  const users = await getAllUsers(env);
  const profile = users[String(chatId)];
  const lang = profile?.language;

  if (!lang) {
    await sendText(
      env,
      chatId,
      "অনুগ্রহ করে প্রথমে আপনার ভাষা নির্বাচন করুন / Please choose your language first:",
      LANG_KEYBOARD
    );
    return;
  }

  if (/^\/unsubscribe\b/i.test(text)) {
    await upsertUser(env, chatId, { subscribed: false });
    await sendText(
      env,
      chatId,
      lang === "bn"
        ? "🔕 দৈনিক স্বয়ংক্রিয় ব্রডকাস্ট বন্ধ করা হয়েছে। পুনরায় চালু করতে /start পাঠান।"
        : "🔕 Daily automated broadcast paused. Send /start anytime to re-subscribe."
    );
    return;
  }

  if (isEditionRequest(text)) {
    await sendText(
      env,
      chatId,
      lang === "bn"
        ? "⏳ আজকের সর্বশেষ সংস্করণ প্রস্তুত করা হচ্ছে…"
        : "⏳ Preparing today's latest edition…"
    );
    await deliverEdition(env, chatId, lang);
    return;
  }

  await handleConversationalQuery(env, chatId, text, lang);
}

/* ============================================================================
 * 8. CLOUDFLARE WORKERS ENTRYPOINT (FETCH + DUAL CRON SCHEDULER)
 * ========================================================================== */

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (url.pathname === "/set-webhook" && request.method === "GET") {
      if (!env.TELEGRAM_BOT_TOKEN) {
        return Response.json({ ok: false, error: "Missing TELEGRAM_BOT_TOKEN secret" }, { status: 500 });
      }
      try {
        const webhookUrl = `${url.origin}/webhook`;
        const result = await tgCall(env, "setWebhook", {
          url: webhookUrl,
          allowed_updates: ["message", "callback_query"],
        });
        return Response.json({ ok: true, webhookUrl, result });
      } catch (err) {
        return Response.json(
          { ok: false, error: redactSecrets(err?.message || err, env) },
          { status: 500 }
        );
      }
    }

    if (url.pathname === "/webhook" && request.method === "POST") {
      const update = await request.json().catch(() => null);
      if (update) {
        ctx.waitUntil(
          handleUpdate(env, update).catch(async (err) => {
            const safeErr = redactSecrets(err?.message || err, env);
            console.error("[MARDI worker] update failure:", safeErr);
            const chatId =
              update?.message?.chat?.id || update?.callback_query?.message?.chat?.id;
            if (chatId) {
              await sendText(
                env,
                chatId,
                `⚠️ <b>${BRAND_AI} System Notice:</b> ${escapeHtml(safeErr.slice(0, 260))}`
              ).catch(() => {});
            }
          })
        );
      }
      return new Response("OK", { status: 200 });
    }

    const { dateIST, fullIST } = getIstNow();
    return Response.json({
      service: BRAND,
      status: "online",
      dateIST,
      fullIST,
      kvBound: Boolean(env.MARDI_KV),
      geminiKeySet: Boolean(String(env.GEMINI_API_KEY || "").trim()),
    });
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil(
      (async () => {
        const { dateIST, fullIST } = getIstNow();
        const users = await getAllUsers(env);
        const subscribers = Object.values(users).filter(
          (u) => u && u.subscribed !== false && (u.language === "bn" || u.language === "en")
        );

        if (event.cron === "55 3 * * *") {
          const activeLangs = [...new Set(subscribers.map((u) => u.language))];
          const targetLangs = activeLangs.length ? activeLangs : ["bn", "en"];
          for (const lang of targetLangs) {
            await getOrBuildEdition(env, dateIST, fullIST, lang).catch((err) =>
              console.error(`[MARDI cron pre-build ${lang}]`, redactSecrets(err?.message || err, env))
            );
          }
          return;
        }

        if (event.cron === "0 4 * * *") {
          for (const user of subscribers) {
            await deliverEdition(env, user.chatId, user.language).catch((err) =>
              console.error(
                `[MARDI cron broadcast ${user.chatId}]`,
                redactSecrets(err?.message || err, env)
              )
            );
            await sleep(BROADCAST_DELAY_MS);
          }
        }
      })()
    );
  },
};
