/**
 * worker.js
 * MARDI Lexicon — Cloudflare Workers Edge Runtime
 * Zero-Dependency ES Module | Contextual Vocabulary & Word-Usage Extraction Engine
 * Direct Publisher RSS Corpus | Dual Model Waterfalls | KV Shared Cache | In-Memory Dual-Voice WAV
 */

const BRAND = "MARDI Lexicon";
const BRAND_AI = "MARDI AI";
const TIME_ZONE = "Asia/Kolkata";

const CHAT_MODELS = [
  "gemini-3.5-flash-lite",
  "gemini-3-flash-preview",
  "gemini-3.5-flash",
];

const PACK_MODELS = [
  "gemini-3.5-flash",
  "gemini-3-flash-preview",
  "gemini-3.5-flash-lite",
];

const GROQ_MODEL = "openai/gpt-oss-120b";
const TTS_MODEL = "gemini-2.5-flash-preview-tts";

const PACK_TTL_SECONDS = 172800; // 48 hours
const BROADCAST_DELAY_MS = 250;
const RSS_TIMEOUT_MS = 12000;

const BROWSER_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const READ_ALOUD_DIRECTIVE =
  "Read aloud the following vocabulary broadcast script verbatim in a clear, articulate, studio mentor voice. " +
  "Pronounce every target English word distinctly, do not skip any sentence, and do not add extra words:\n\n";

const DIRECT_RSS_FEEDS = [
  {
    pillar: "Editorial & National",
    topicKey: "editorial",
    source: "The Hindu",
    url: "https://www.thehindu.com/news/national/feeder/default.rss",
  },
  {
    pillar: "Editorial & National",
    topicKey: "editorial",
    source: "NDTV",
    url: "https://feeds.feedburner.com/ndtvnews-india-news",
  },
  {
    pillar: "Global Affairs",
    topicKey: "world",
    source: "BBC World",
    url: "https://feeds.bbci.co.uk/news/world/rss.xml",
  },
  {
    pillar: "Science & Technology",
    topicKey: "science",
    source: "BBC Science & Environment",
    url: "https://feeds.bbci.co.uk/news/science_and_environment/rss.xml",
  },
  {
    pillar: "Science & Technology",
    topicKey: "science",
    source: "ScienceDaily",
    url: "https://www.sciencedaily.com/rss/top/technology.xml",
  },
  {
    pillar: "Sports",
    topicKey: "sports",
    source: "ESPNcricinfo",
    url: "https://www.espncricinfo.com/rss/content/story/feeds/0.xml",
  },
  {
    pillar: "Sports",
    topicKey: "sports",
    source: "BBC Cricket",
    url: "https://feeds.bbci.co.uk/sport/cricket/rss.xml",
  },
];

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
 * 1. TIME, SANITIZATION & KV STORAGE UTILITIES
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
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function decodeXmlEntities(str) {
  return String(str ?? "")
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => {
      const code = parseInt(hex, 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : "";
    })
    .replace(/&#(\d+);/g, (_, dec) => {
      const code = parseInt(dec, 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : "";
    });
}

function stripTagsToPlainText(str) {
  return decodeXmlEntities(str)
    .replace(/<[^>]+>/g, " ")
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

function isValidHttpsUrl(url) {
  if (typeof url !== "string") return false;
  const trimmed = url.trim();
  if (!trimmed.startsWith("https://")) return false;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "https:" && Boolean(parsed.hostname);
  } catch {
    return false;
  }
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

function packBlocksIntoChunks(blocks, maxLen = 3850) {
  const chunks = [];
  let current = "";

  const pushChunk = (text) => {
    const trimmed = text.trim();
    if (trimmed) chunks.push(trimmed);
  };

  for (const rawBlock of blocks) {
    const block = String(rawBlock || "").trim();
    if (!block) continue;

    if (current && current.length + block.length + 2 > maxLen) {
      pushChunk(current);
      current = "";
    }

    if (block.length <= maxLen) {
      current = current ? `${current}\n\n${block}` : block;
    } else {
      let rest = block;
      while (rest.length > maxLen) {
        let splitAt = rest.lastIndexOf("\n", maxLen);
        if (splitAt < 1200) splitAt = rest.lastIndexOf(" ", maxLen);
        if (splitAt < 1200) splitAt = maxLen;
        pushChunk(rest.slice(0, splitAt));
        rest = rest.slice(splitAt).trim();
      }
      if (rest) current = rest;
    }
  }
  pushChunk(current);
  return chunks;
}

async function sendText(env, chatId, htmlInput, replyMarkup = null) {
  const blocks = Array.isArray(htmlInput) ? htmlInput : [String(htmlInput || "")];
  const chunks = packBlocksIntoChunks(blocks, 3850);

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
 * 3. DIRECT PUBLISHER RSS CORPUS ENGINE (PER-FEED ISOLATION + OPTIONAL TAVILY)
 * ========================================================================== */

function extractXmlTag(block, tagName) {
  const re = new RegExp(`<${tagName}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tagName}>`, "i");
  const match = block.match(re);
  return match ? match[1] : "";
}

function extractItemLink(block) {
  const rawLink = stripTagsToPlainText(extractXmlTag(block, "link"));
  if (isValidHttpsUrl(rawLink)) return rawLink;

  const atomLink = block.match(/<link\b[^>]*\bhref=["'](https:\/\/[^"']+)["'][^>]*\/?>/i);
  if (atomLink && isValidHttpsUrl(atomLink[1])) return atomLink[1].trim();

  const rawGuid = stripTagsToPlainText(extractXmlTag(block, "guid"));
  if (isValidHttpsUrl(rawGuid)) return rawGuid;

  const httpLink = rawLink.startsWith("http://") ? rawLink.replace(/^http:\/\//i, "https://") : "";
  if (isValidHttpsUrl(httpLink)) return httpLink;

  return "";
}

function parsePublisherRssXml(xml, feedMeta, limit = 5) {
  const blocks =
    xml.match(/<item\b[\s\S]*?<\/item>/gi) ||
    xml.match(/<entry\b[\s\S]*?<\/entry>/gi) ||
    [];
  const items = [];

  for (const block of blocks) {
    if (items.length >= limit) break;
    const title = stripTagsToPlainText(extractXmlTag(block, "title"));
    const descriptionRaw =
      extractXmlTag(block, "description") ||
      extractXmlTag(block, "summary") ||
      extractXmlTag(block, "content:encoded");
    const description = stripTagsToPlainText(descriptionRaw).slice(0, 280);
    const link = extractItemLink(block);
    const pubDate = stripTagsToPlainText(
      extractXmlTag(block, "pubDate") ||
        extractXmlTag(block, "published") ||
        extractXmlTag(block, "updated")
    );

    if (title && isValidHttpsUrl(link)) {
      items.push({
        pillar: feedMeta.pillar,
        topicKey: feedMeta.topicKey,
        source: feedMeta.source,
        title,
        description,
        url: link,
        publishedAt: pubDate,
      });
    }
  }
  return items;
}

async function fetchSinglePublisherFeed(feedMeta, limit = 4) {
  try {
    const res = await fetchWithTimeout(
      feedMeta.url,
      {
        headers: {
          "User-Agent": BROWSER_USER_AGENT,
          Accept: "application/rss+xml, application/atom+xml, application/xml, text/xml;q=0.9, */*;q=0.8",
          "Accept-Language": "en-US,en;q=0.9",
        },
        redirect: "follow",
      },
      RSS_TIMEOUT_MS
    );
    if (!res.ok) return [];
    const xml = await res.text();
    return parsePublisherRssXml(xml, feedMeta, limit);
  } catch {
    return [];
  }
}

async function fetchOptionalTavilyCorpus(env, query, maxResults = 4) {
  const apiKey = String(env.TAVILY_API_KEY || "").trim();
  if (!apiKey) return [];

  try {
    const res = await fetchWithTimeout(
      "https://api.tavily.com/search",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          api_key: apiKey,
          query,
          search_depth: "basic",
          max_results: maxResults,
          days: 5,
        }),
      },
      10000
    );
    if (!res.ok) return [];
    const data = await res.json().catch(() => ({}));
    return (data.results || [])
      .filter((r) => r?.title && isValidHttpsUrl(r?.url))
      .map((r) => {
        let host = "Editorial Source";
        try {
          host = new URL(r.url).hostname.replace(/^www\./, "");
        } catch {
          host = "Editorial Source";
        }
        return {
          pillar: "Editorial",
          topicKey: "general",
          source: host,
          title: String(r.title).trim(),
          description: String(r.content || "").slice(0, 260).trim(),
          url: String(r.url).trim(),
          publishedAt: String(r.published_date || "").trim(),
        };
      });
  } catch {
    return [];
  }
}

function deduplicateCorpus(items, maxItems = 24) {
  const seenUrls = new Set();
  const seenTitles = new Set();
  const out = [];

  for (const item of items) {
    if (!item || !isValidHttpsUrl(item.url) || !item.title) continue;
    const normTitle = item.title.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim().slice(0, 64);
    if (seenUrls.has(item.url) || (normTitle && seenTitles.has(normTitle))) continue;
    seenUrls.add(item.url);
    if (normTitle) seenTitles.add(normTitle);
    out.push(item);
    if (out.length >= maxItems) break;
  }

  return out.map((item, idx) => ({ id: idx + 1, ...item }));
}

async function fetchLiveEditorialCorpus(env, topicFilter = null) {
  const selectedFeeds = topicFilter
    ? DIRECT_RSS_FEEDS.filter((f) => f.topicKey === topicFilter)
    : DIRECT_RSS_FEEDS;
  const feedsToQuery = selectedFeeds.length > 0 ? selectedFeeds : DIRECT_RSS_FEEDS;

  const perFeedLimit = topicFilter ? 5 : 4;
  const settled = await Promise.allSettled(
    feedsToQuery.map((feed) => fetchSinglePublisherFeed(feed, perFeedLimit))
  );

  // Interleave items round-robin across publishers so all 4 pillars are well represented
  const buckets = settled
    .filter((r) => r.status === "fulfilled" && Array.isArray(r.value) && r.value.length > 0)
    .map((r) => r.value);

  const interleaved = [];
  for (let i = 0; i < perFeedLimit; i++) {
    for (const bucket of buckets) {
      if (bucket[i]) interleaved.push(bucket[i]);
    }
  }

  if (interleaved.length < 4 && env.TAVILY_API_KEY) {
    const fallbackQuery = topicFilter
      ? `${topicFilter} editorial articles analysis`
      : "India world science cricket editorial news";
    const tavilyItems = await fetchOptionalTavilyCorpus(env, fallbackQuery, 6);
    interleaved.push(...tavilyItems);
  }

  return deduplicateCorpus(interleaved, topicFilter ? 14 : 24);
}

/* ============================================================================
 * 4. DUAL-WATERFALL LLM ENGINE (ZERO THINKING OVERHEAD + GROQ FAILOVER)
 * ========================================================================== */

async function invokeGeminiModel(apiKey, model, payloadBody, timeoutMs) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`;
  const res = await fetchWithTimeout(
    url,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payloadBody),
    },
    timeoutMs
  );
  const data = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, data };
}

async function callLLM(env, { models, system, user, jsonMode = false, maxTokens = 2048, temperature = 0.3 }) {
  const geminiKey = String(env.GEMINI_API_KEY || "").trim();
  const groqKey = String(env.GROQ_API_KEY || "").trim();
  const errors = [];

  if (geminiKey) {
    for (const model of models) {
      try {
        const generationConfig = {
          temperature,
          maxOutputTokens: maxTokens,
          ...(jsonMode ? { responseMimeType: "application/json" } : {}),
        };

        const supportsThinking = /gemini-(2\.5|3\.5|3-flash)/i.test(model);
        if (supportsThinking) {
          generationConfig.thinkingConfig = { thinkingBudget: 0 };
        }

        const body = {
          systemInstruction: { parts: [{ text: system }] },
          contents: [{ role: "user", parts: [{ text: user }] }],
          generationConfig,
        };

        let result = await invokeGeminiModel(geminiKey, model, body, jsonMode ? 28000 : 18000);

        // If a specific preview variant rejects thinkingConfig, retry immediately without it
        if (
          !result.ok &&
          result.status === 400 &&
          supportsThinking &&
          /thinking/i.test(String(result.data?.error?.message || ""))
        ) {
          delete body.generationConfig.thinkingConfig;
          result = await invokeGeminiModel(geminiKey, model, body, jsonMode ? 28000 : 18000);
        }

        if (!result.ok) {
          errors.push(`${model}: ${result.data?.error?.message || `HTTP ${result.status}`}`);
          continue;
        }

        const text = (result.data?.candidates?.[0]?.content?.parts || [])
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
        22000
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
    throw new Error("Lexicon engine returned invalid JSON");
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
    24000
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
  if (hookPcm) await sleep(600);
  const briefPcm = await fetchTtsPcm(env, "Charon", briefingText).catch(() => null);

  const segments = [];
  if (hookPcm) segments.push(hookPcm);
  if (hookPcm && briefPcm) {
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
 * 6. CONTEXTUAL VOCABULARY EXTRACTION ENGINE & INTERACTIVE FLASHCARD DECK
 * ========================================================================== */

function bindVerifiedProvenance(rawCards, corpus, targetCount) {
  const byId = new Map(corpus.map((item) => [item.id, item]));
  const byUrl = new Map(corpus.map((item) => [item.url, item]));

  return rawCards.slice(0, targetCount).map((card, idx) => {
    const matched =
      byId.get(Number(card?.corpusId)) ||
      (isValidHttpsUrl(card?.url) ? byUrl.get(card.url.trim()) : null) ||
      corpus[idx % corpus.length];

    const normalizedExamples = Array.isArray(card?.examples)
      ? card.examples.filter((ex) => typeof ex === "string" && ex.trim()).slice(0, 2)
      : [];

    return {
      word: String(card?.word || "").trim(),
      domain: String(card?.domain || matched.pillar || "Editorial").trim(),
      sourceContext: String(card?.sourceContext || matched.title).trim(),
      source: matched.source,
      url: matched.url,
      publishedAt: matched.publishedAt || "",
      meaning: String(card?.meaning || "").trim(),
      usageFormula: String(card?.usageFormula || "").trim(),
      examples: normalizedExamples,
    };
  }).filter((c) => c.word && c.meaning && isValidHttpsUrl(c.url));
}

async function getOrBuildLexiconPack(env, dateIST, fullIST, lang) {
  const cacheKey = `lexicon:v1:${dateIST}:${lang}`;
  const cached = await kvGetJson(env, cacheKey, null);
  if (cached && Array.isArray(cached.cards) && cached.cards.length >= 6) {
    return cached;
  }

  const corpus = await fetchLiveEditorialCorpus(env, null);
  if (corpus.length === 0) {
    throw new Error("Unable to fetch live publisher RSS corpus right now");
  }

  const isBn = lang === "bn";
  const explainLang = isBn ? "clear, natural Bengali (বাংলা)" : "crisp, articulate English";
  const exampleRule = isBn
    ? 'Provide exactly 2 sharp English example sentences, each immediately followed by its Bengali translation in parentheses—Sentence 1 for academic/exam writing and Sentence 2 for science/tech or everyday conversation.'
    : 'Provide exactly 2 sharp English example sentences—Sentence 1 for academic/exam writing and Sentence 2 for science/tech or everyday conversation.';

  const system =
    `CURRENT EXACT DATE & TIME: ${fullIST} (Asia/Kolkata).\n` +
    `You are ${BRAND_AI}, Chief Linguistic Architect of "${BRAND}".\n` +
    `CRITICAL MISSION: Do NOT summarize news. Treat the supplied live publisher RSS articles strictly as a real-world linguistic corpus to extract EXACTLY 8 high-impact English vocabulary words, editorial idioms, or collocations appearing in today's writing.\n` +
    `Span diverse articles across National/Editorial, Global Affairs, Science & Tech, and Sports.\n` +
    `For each card, you MUST reference the exact integer "corpusId" from the supplied corpus so the source link is 100% authentic.\n` +
    `Write "meaning" and "usageFormula" in ${explainLang}.\n` +
    `Examples rule: ${exampleRule}\n` +
    `Return ONLY valid JSON matching this exact schema:\n` +
    `{\n` +
    `  "theme": "Short 4-6 word daily vocabulary theme",\n` +
    `  "cards": [\n` +
    `    {\n` +
    `      "corpusId": 1,\n` +
    `      "domain": "Editorial & National | Global Affairs | Science & Tech | Sports",\n` +
    `      "word": "Target Word or Phrase (/IPA-pronunciation/) — Part of Speech",\n` +
    `      "sourceContext": "Exact headline or snippet phrase from the matched corpus article where this word/concept appears",\n` +
    `      "meaning": "Clear meaning and contextual nuance",\n` +
    `      "usageFormula": "Structural rule showing exact preposition/collocation pattern (e.g., how pairing it shapes meaning)",\n` +
    `      "examples": ["Academic/exam sentence...", "Science/tech or daily sentence..."]\n` +
    `    }\n` +
    `  ],\n` +
    `  "audio": {\n` +
    `    "hook": "35 to 45 spoken words introducing today's vocabulary theme in pure spoken prose",\n` +
    `    "briefing": "210 to 250 spoken words pronouncing ALL 8 target English words clearly, explaining each word's meaning and giving one practical example sentence in pure spoken prose, ending with a sign-off for ${BRAND}"\n` +
    `  }\n` +
    `}\n` +
    `STRICT RULES:\n` +
    `- Output ALL 8 complete cards (do NOT truncate).\n` +
    `- Audio fields MUST be pure spoken prose with zero markdown, zero emojis, zero phonetic slashes, and zero bullet symbols.\n` +
    `- Never mention any personal or creator names; brand strictly as "${BRAND}" and "${BRAND_AI}".`;

  const compactCorpus = corpus.map(({ id, pillar, source, title, description }) => ({
    id,
    pillar,
    source,
    title,
    description,
  }));

  const rawJson = await callLLM(env, {
    models: PACK_MODELS,
    system,
    user: `LIVE PUBLISHER CORPUS (${dateIST}):\n${JSON.stringify(compactCorpus)}`,
    jsonMode: true,
    maxTokens: 6500,
    temperature: 0.3,
  });

  const parsed = parseJsonStrict(rawJson);
  const cards = bindVerifiedProvenance(Array.isArray(parsed.cards) ? parsed.cards : [], corpus, 8);
  if (cards.length === 0) {
    throw new Error("Lexicon engine returned zero verified vocabulary cards");
  }

  const pack = {
    dateIST,
    fullIST,
    lang,
    theme: String(parsed.theme || (isBn ? "আজকের এডিটোরিয়াল শব্দভাণ্ডার" : "Today's Editorial Lexicon")).trim(),
    cards,
    audio: {
      hook: String(parsed?.audio?.hook || "").trim(),
      briefing: String(parsed?.audio?.briefing || "").trim(),
    },
  };

  await kvPutJson(env, cacheKey, pack, PACK_TTL_SECONDS);
  return pack;
}

function buildLexiconTelegramBlocks(pack, lang) {
  const isBn = lang === "bn";
  const header = isBn
    ? `📚 <b>${BRAND} — দৈনিক ভোকাবুলারি প্যাক</b>\n📅 ${escapeHtml(pack.dateIST)} (IST) | থিম: <i>${escapeHtml(pack.theme)}</i>\nমোট শব্দ: ${pack.cards.length}টি\n━━━━━━━━━━━━━━━━━━━━`
    : `📚 <b>${BRAND} — Daily Vocabulary Pack</b>\n📅 ${escapeHtml(pack.dateIST)} (IST) | Theme: <i>${escapeHtml(pack.theme)}</i>\nWords: ${pack.cards.length}\n━━━━━━━━━━━━━━━━━━━━`;

  const labels = isBn
    ? { meaning: "অর্থ ও সূক্ষ্ম ব্যবহার", formula: "প্রয়োগের সূত্র", examples: "ব্যবহারের উদাহরণ", source: "মূল প্রবন্ধে দেখুন" }
    : { meaning: "Meaning & Nuance", formula: "Usage Formula", examples: "Examples", source: "Source Context" };

  const cardBlocks = pack.cards.map((card, idx) => {
    const exLines = card.examples
      .map((ex, i) => `   ${i + 1}) ${escapeHtml(ex)}`)
      .join("\n");
    return (
      `<b>${idx + 1}. ${escapeHtml(card.word)}</b>\n` +
      `🏷 <i>${escapeHtml(card.domain)}</i>\n` +
      `• <b>${labels.meaning}:</b> ${escapeHtml(card.meaning)}\n` +
      `• <b>${labels.formula}:</b> ${escapeHtml(card.usageFormula)}\n` +
      `• <b>${labels.examples}:</b>\n${exLines}\n` +
      `🔗 ${labels.source}: <a href="${escapeHtml(card.url)}">${escapeHtml(card.source)}</a> — <i>"${escapeHtml(card.sourceContext.slice(0, 110))}"</i>`
    );
  });

  const footer = isBn
    ? `━━━━━━━━━━━━━━━━━━━━\n🗂 নিচে ইন্টারেক্টিভ ফ্ল্যাশকার্ড স্টাডি শিট (HTML) এবং ডুয়াল-ভয়েস উচ্চারণ অডিও পাঠানো হচ্ছে:`
    : `━━━━━━━━━━━━━━━━━━━━\n🗂 Interactive Flashcard Study Sheet (HTML) and Dual-Voice Pronunciation Audio attached below:`;

  return [header, ...cardBlocks, footer];
}

function buildInteractiveFlashcardHtml(pack, lang) {
  const isBn = lang === "bn";
  const ui = isBn
    ? {
        editionTag: "দৈনিক ইন্টারেক্টিভ ভোকাবুলারি ডেক",
        hint: "অর্থ ও প্রয়োগের সূত্র দেখতে কার্ডে ট্যাপ করুন",
        revealAll: "সব উত্তর দেখুন",
        hideAll: "সব লুকান",
        printBtn: "প্রিন্ট / PDF সেভ",
        meaning: "অর্থ ও সূক্ষ্ম ব্যবহার",
        formula: "শব্দ প্রয়োগের সূত্র",
        examples: "ব্যবহারের উদাহরণ",
        context: "আসল প্রবন্ধের প্রসঙ্গ",
        verify: "Verify in Article ↗",
        audioTitle: "অডিও উচ্চারণ ও প্রয়োগ ট্রান্সক্রিপ্ট",
        footer: `${BRAND} • ${BRAND_AI} কর্তৃক প্রস্তুতকৃত`,
      }
    : {
        editionTag: "Daily Interactive Vocabulary Deck",
        hint: "Tap any card to reveal meaning, usage formula, and examples",
        revealAll: "Reveal All",
        hideAll: "Hide All",
        printBtn: "Print / Save PDF",
        meaning: "Meaning & Nuance",
        formula: "Usage Formula",
        examples: "Practical Examples",
        context: "Real-World Context",
        verify: "Verify in Article ↗",
        audioTitle: "Audio Pronunciation & Usage Transcript",
        footer: `Published by ${BRAND} • Powered by ${BRAND_AI}`,
      };

  const cardsHtml = pack.cards
    .map((card, idx) => {
      const exList = card.examples
        .map((ex) => `<li>${escapeHtml(ex)}</li>`)
        .join("");
      return `
      <article class="vocab-card" data-card>
        <div class="card-head" role="button" tabindex="0" aria-expanded="false">
          <div class="card-meta">
            <span class="badge">#${idx + 1} &bull; ${escapeHtml(card.domain)}</span>
            <span class="toggle-icon" aria-hidden="true">+</span>
          </div>
          <h2>${escapeHtml(card.word)}</h2>
          <p class="context-preview"><strong>${ui.context}:</strong> “${escapeHtml(card.sourceContext)}”</p>
          <div class="card-actions">
            <span class="tap-cue">${ui.hint}</span>
            <a class="verify-link" href="${escapeHtml(card.url)}" target="_blank" rel="noopener noreferrer" onclick="event.stopPropagation()">${escapeHtml(card.source)} &bull; ${ui.verify}</a>
          </div>
        </div>
        <div class="card-body">
          <div class="section-block">
            <div class="label">${ui.meaning}</div>
            <p>${escapeHtml(card.meaning)}</p>
          </div>
          <div class="formula-box">
            <div class="label">${ui.formula}</div>
            <p>${escapeHtml(card.usageFormula)}</p>
          </div>
          <div class="section-block">
            <div class="label">${ui.examples}</div>
            <ol class="examples">${exList}</ol>
          </div>
        </div>
      </article>`;
    })
    .join("\n");

  const hook = pack?.audio?.hook ? `<p class="hook-line">${escapeHtml(pack.audio.hook)}</p>` : "";
  const briefing = pack?.audio?.briefing ? `<p>${escapeHtml(pack.audio.briefing)}</p>` : "";

  return `<!DOCTYPE html>
<html lang="${lang}">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${BRAND} — ${escapeHtml(pack.dateIST)}</title>
  <link rel="preconnect" href="https://fonts.googleapis.com">
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
  <link href="https://fonts.googleapis.com/css2?family=Noto+Sans+Bengali:wght@400;600;700&family=Playfair+Display:ital,wght@0,700;0,900;1,600&display=swap" rel="stylesheet">
  <style>
    :root {
      --bg: #f6f3ec;
      --surface: #ffffff;
      --ink: #171717;
      --muted: #57534e;
      --accent: #7f1d1d;
      --accent-soft: #fdf2f2;
      --rule: #ddd6c7;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      padding: 20px 12px 40px;
      background: var(--bg);
      color: var(--ink);
      font-family: 'Noto Sans Bengali', Georgia, serif;
      line-height: 1.65;
    }
    .deck {
      max-width: 980px;
      margin: 0 auto;
      background: var(--surface);
      border: 1px solid var(--rule);
      padding: 30px 26px;
      box-shadow: 0 10px 28px rgba(0, 0, 0, 0.06);
    }
    .masthead {
      text-align: center;
      border-top: 4px solid var(--ink);
      border-bottom: 3px double var(--ink);
      padding: 16px 0 14px;
      margin-bottom: 20px;
    }
    .masthead h1 {
      font-family: 'Playfair Display', Georgia, serif;
      font-weight: 900;
      font-size: clamp(1.8rem, 4.5vw, 2.8rem);
      letter-spacing: 0.04em;
      margin: 0;
      text-transform: uppercase;
    }
    .theme-line {
      font-style: italic;
      color: var(--accent);
      font-weight: 600;
      margin: 6px 0 0;
      font-size: 1rem;
    }
    .meta-bar {
      display: flex;
      flex-wrap: wrap;
      justify-content: space-between;
      gap: 8px;
      margin-top: 12px;
      padding-top: 10px;
      border-top: 1px solid var(--rule);
      font-size: 0.84rem;
      color: var(--muted);
      font-weight: 600;
    }
    .toolbar {
      display: flex;
      flex-wrap: wrap;
      gap: 10px;
      justify-content: flex-end;
      margin-bottom: 20px;
    }
    .toolbar button {
      border: 1px solid var(--ink);
      background: #fff;
      color: var(--ink);
      padding: 8px 14px;
      font-family: inherit;
      font-size: 0.85rem;
      font-weight: 600;
      cursor: pointer;
      border-radius: 4px;
    }
    .toolbar button.primary {
      background: var(--ink);
      color: #fff;
    }
    .grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(300px, 1fr));
      gap: 18px;
    }
    .vocab-card {
      border: 1px solid var(--rule);
      border-top: 3px solid var(--accent);
      background: #fff;
      border-radius: 4px;
      overflow: hidden;
      break-inside: avoid;
      transition: box-shadow 0.2s ease;
    }
    .vocab-card:hover { box-shadow: 0 6px 18px rgba(0, 0, 0, 0.06); }
    .card-head {
      padding: 16px 18px;
      cursor: pointer;
      user-select: none;
      background: #fcfaf6;
    }
    .card-meta {
      display: flex;
      justify-content: space-between;
      align-items: center;
      margin-bottom: 6px;
    }
    .badge {
      font-size: 0.72rem;
      font-weight: 700;
      letter-spacing: 0.07em;
      text-transform: uppercase;
      color: var(--accent);
    }
    .toggle-icon {
      width: 24px;
      height: 24px;
      border-radius: 50%;
      border: 1px solid var(--rule);
      display: inline-flex;
      align-items: center;
      justify-content: center;
      font-weight: 700;
      background: #fff;
    }
    .vocab-card.open .toggle-icon {
      background: var(--accent);
      color: #fff;
      border-color: var(--accent);
    }
    .card-head h2 {
      font-family: 'Playfair Display', 'Noto Sans Bengali', serif;
      font-size: 1.2rem;
      line-height: 1.35;
      margin: 0 0 8px;
    }
    .context-preview {
      margin: 0 0 10px;
      font-size: 0.88rem;
      color: var(--muted);
    }
    .card-actions {
      display: flex;
      flex-wrap: wrap;
      justify-content: space-between;
      align-items: center;
      gap: 8px;
      font-size: 0.78rem;
    }
    .tap-cue {
      color: var(--accent);
      font-weight: 600;
    }
    .verify-link {
      color: var(--ink);
      font-weight: 700;
      text-decoration: underline;
    }
    .card-body {
      display: none;
      padding: 16px 18px;
      border-top: 1px solid var(--rule);
      background: #fff;
    }
    .vocab-card.open .card-body { display: block; }
    .label {
      font-size: 0.74rem;
      font-weight: 700;
      text-transform: uppercase;
      letter-spacing: 0.06em;
      color: var(--accent);
      margin-bottom: 4px;
    }
    .section-block { margin-bottom: 12px; }
    .section-block p { margin: 0; font-size: 0.94rem; }
    .formula-box {
      margin: 12px 0;
      padding: 10px 12px;
      background: var(--accent-soft);
      border-left: 3px solid var(--accent);
      font-size: 0.92rem;
    }
    .formula-box p { margin: 0; }
    .examples {
      margin: 4px 0 0;
      padding-left: 18px;
      font-size: 0.92rem;
    }
    .examples li { margin-bottom: 6px; }
    .transcript {
      margin-top: 26px;
      padding: 18px 20px;
      background: #faf8f3;
      border: 1px solid var(--rule);
    }
    .transcript h3 {
      margin: 0 0 8px;
      font-size: 0.94rem;
      text-transform: uppercase;
      letter-spacing: 0.06em;
      color: var(--accent);
    }
    .hook-line { font-weight: 700; }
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
      .deck { border: none; box-shadow: none; padding: 0; max-width: 100%; }
      .toolbar, .tap-cue, .toggle-icon { display: none !important; }
      .card-body { display: block !important; }
    }
  </style>
</head>
<body>
  <div class="deck">
    <header class="masthead">
      <h1>${BRAND}</h1>
      <p class="theme-line">${escapeHtml(pack.theme)}</p>
      <div class="meta-bar">
        <span>${escapeHtml(pack.fullIST)} (IST)</span>
        <span>${ui.editionTag}</span>
        <span>${BRAND_AI}</span>
      </div>
    </header>
    <div class="toolbar">
      <button type="button" class="primary" id="btnReveal">${ui.revealAll}</button>
      <button type="button" id="btnHide">${ui.hideAll}</button>
      <button type="button" onclick="window.print()">${ui.printBtn}</button>
    </div>
    <main class="grid">
      ${cardsHtml}
    </main>
    ${hook || briefing ? `<section class="transcript"><h3>${ui.audioTitle}</h3>${hook}${briefing}</section>` : ""}
    <footer>${ui.footer} &bull; ${escapeHtml(pack.dateIST)}</footer>
  </div>
  <script>
    (function () {
      const cards = Array.from(document.querySelectorAll('[data-card]'));
      function setCardState(card, open) {
        card.classList.toggle('open', open);
        const head = card.querySelector('.card-head');
        const icon = card.querySelector('.toggle-icon');
        if (head) head.setAttribute('aria-expanded', open ? 'true' : 'false');
        if (icon) icon.textContent = open ? '−' : '+';
      }
      cards.forEach((card) => {
        const head = card.querySelector('.card-head');
        if (!head) return;
        const toggle = () => setCardState(card, !card.classList.contains('open'));
        head.addEventListener('click', toggle);
        head.addEventListener('keydown', (e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            toggle();
          }
        });
      });
      const btnReveal = document.getElementById('btnReveal');
      const btnHide = document.getElementById('btnHide');
      if (btnReveal) btnReveal.addEventListener('click', () => cards.forEach((c) => setCardState(c, true)));
      if (btnHide) btnHide.addEventListener('click', () => cards.forEach((c) => setCardState(c, false)));
    })();
  </script>
</body>
</html>`;
}

async function deliverLexiconPack(env, chatId, lang) {
  const { dateIST, fullIST } = getIstNow();
  const pack = await getOrBuildLexiconPack(env, dateIST, fullIST, lang);

  // Stage 1: Full 8-Word Telegram Digest FIRST
  const digestBlocks = buildLexiconTelegramBlocks(pack, lang);
  await sendText(env, chatId, digestBlocks);

  // Stage 2: Interactive Flashcard Study Sheet HTML SECOND
  const html = buildInteractiveFlashcardHtml(pack, lang);
  await sendBinaryFile(
    env,
    "sendDocument",
    "document",
    chatId,
    new TextEncoder().encode(html),
    `MARDI_Lexicon_${dateIST}_${lang}.html`,
    "text/html; charset=utf-8",
    lang === "bn"
      ? `🗂 <b>${BRAND}</b> — ইন্টারেক্টিভ ফ্ল্যাশকার্ড ডেক (${dateIST})`
      : `🗂 <b>${BRAND}</b> — Interactive Flashcard Deck (${dateIST})`
  );

  // Stage 3: Dual-Voice Audio Pronunciation & Usage Brief THIRD
  const hook = String(pack?.audio?.hook || "").trim();
  const briefing = String(pack?.audio?.briefing || "").trim();
  const wavBytes = await synthesizeDualVoiceWav(env, hook, briefing);

  if (wavBytes) {
    await sendBinaryFile(
      env,
      "sendAudio",
      "audio",
      chatId,
      wavBytes,
      `MARDI_Audio_Lexicon_${dateIST}_${lang}.wav`,
      "audio/wav",
      lang === "bn"
        ? `🎧 <b>${BRAND} অডিও উচ্চারণ ব্রিফিং</b> (${dateIST})`
        : `🎧 <b>${BRAND} Audio Pronunciation Brief</b> (${dateIST})`,
      {
        title: `${BRAND} (${dateIST})`,
        performer: BRAND_AI,
      }
    );
  } else if (hook || briefing) {
    const fallbackTitle =
      lang === "bn"
        ? `📝 <b>${BRAND} অডিও স্ক্রিপ্ট</b> (${dateIST})`
        : `📝 <b>${BRAND} Audio Transcript</b> (${dateIST})`;
    await sendText(env, chatId, `${fallbackTitle}\n\n<b>${escapeHtml(hook)}</b>\n\n${escapeHtml(briefing)}`);
  }
}

/* ============================================================================
 * 7. INSTANT INTERACTIVE WORD MENTOR & TOPIC-SPECIFIC RSS EXTRACTION
 * ========================================================================== */

function isDailyPackRequest(text) {
  return /^\/(vocab|edition|pack|lexicon)\b|আজকের\s*(ভোকাবুলারি|শব্দ|প্যাক|এডিশন|লেক্সিকন)|today'?s?\s*(vocab|vocabulary|lexicon|pack|edition|words)/i.test(
    text
  );
}

function detectTopicVocabRequest(text) {
  const asksForVocab =
    /(vocab|vocabulary|words|idioms|phrases|collocations|editorial|lexicon|শব্দ|ভোকাবুলারি|ফ্রেজ|এডিটোরিয়াল)/i.test(
      text
    );
  if (!asksForVocab) return null;

  if (/(science|tech|technology|ai|quantum|space|physics|বিজ্ঞান|প্রযুক্তি|মহাকাশ)/i.test(text)) {
    return { topicKey: "science", label: "Science & Technology" };
  }
  if (/(cricket|sport|sports|match|football|ক্রিকেট|খেলা|স্পোর্টস)/i.test(text)) {
    return { topicKey: "sports", label: "Sports & Cricket" };
  }
  if (/(world|global|geopolitics|international|বিশ্ব|আন্তর্জাতিক)/i.test(text)) {
    return { topicKey: "world", label: "Global Affairs" };
  }
  if (/(editorial|india|national|newspaper|hindu|ndtv|এডিটোরিয়াল|জাতীয়|ভারত)/i.test(text)) {
    return { topicKey: "editorial", label: "Editorial & National" };
  }
  return null;
}

async function handleTopicVocabExtraction(env, chatId, text, lang, topic) {
  tgCall(env, "sendChatAction", { chat_id: chatId, action: "typing" }).catch(() => {});
  const { dateIST, fullIST } = getIstNow();

  const corpus = await fetchLiveEditorialCorpus(env, topic.topicKey);
  if (corpus.length === 0) {
    throw new Error(`No live publisher RSS articles available right now for ${topic.label}`);
  }

  const isBn = lang === "bn";
  const explainLang = isBn ? "clear, natural Bengali (বাংলা)" : "crisp, articulate English";
  const system =
    `CURRENT EXACT DATE & TIME: ${fullIST} (Asia/Kolkata).\n` +
    `You are ${BRAND_AI}, language mentor of "${BRAND}".\n` +
    `Extract EXACTLY 4 high-impact English vocabulary words, idioms, or collocations from the supplied live ${topic.label} corpus.\n` +
    `Match each word to its exact integer "corpusId" from the corpus. Write "meaning" and "usageFormula" in ${explainLang}.\n` +
    `Return ONLY valid JSON:\n` +
    `{"cards":[{"corpusId":1,"domain":"${topic.label}","word":"Word (/IPA/) — Part of Speech","sourceContext":"Headline or phrase from article","meaning":"...","usageFormula":"Collocation/preposition formula","examples":["Example 1","Example 2"]}]}\n` +
    `Never mention any personal or creator names; brand strictly as "${BRAND}" and "${BRAND_AI}".`;

  const compactCorpus = corpus.map(({ id, source, title, description }) => ({
    id,
    source,
    title,
    description,
  }));

  const rawJson = await callLLM(env, {
    models: CHAT_MODELS,
    system,
    user: `User Request: ${text}\n\nLIVE ${topic.label.toUpperCase()} CORPUS (${dateIST}):\n${JSON.stringify(compactCorpus)}`,
    jsonMode: true,
    maxTokens: 2600,
    temperature: 0.3,
  });

  const parsed = parseJsonStrict(rawJson);
  const cards = bindVerifiedProvenance(Array.isArray(parsed.cards) ? parsed.cards : [], corpus, 4);
  if (cards.length === 0) {
    throw new Error("Could not extract contextual vocabulary for that topic");
  }

  const header = isBn
    ? `🔎 <b>${BRAND} — ${escapeHtml(topic.label)} ভোকাবুলারি</b> (${escapeHtml(dateIST)})`
    : `🔎 <b>${BRAND} — ${escapeHtml(topic.label)} Vocabulary</b> (${escapeHtml(dateIST)})`;

  const labels = isBn
    ? { meaning: "অর্থ", formula: "প্রয়োগের সূত্র", examples: "উদাহরণ", source: "সূত্র" }
    : { meaning: "Meaning", formula: "Usage Formula", examples: "Examples", source: "Source" };

  const blocks = [
    header,
    ...cards.map((card, i) => {
      const exText = card.examples.map((e, j) => `   ${j + 1}) ${escapeHtml(e)}`).join("\n");
      return (
        `<b>${i + 1}. ${escapeHtml(card.word)}</b>\n` +
        `• <b>${labels.meaning}:</b> ${escapeHtml(card.meaning)}\n` +
        `• <b>${labels.formula}:</b> ${escapeHtml(card.usageFormula)}\n` +
        `• <b>${labels.examples}:</b>\n${exText}\n` +
        `🔗 ${labels.source}: <a href="${escapeHtml(card.url)}">${escapeHtml(card.source)}</a>`
      );
    }),
  ];

  await sendText(env, chatId, blocks);
}

async function handleInstantWordMentor(env, chatId, text, lang) {
  tgCall(env, "sendChatAction", { chat_id: chatId, action: "typing" }).catch(() => {});

  const { dateIST, fullIST } = getIstNow();
  const isBn = lang === "bn";
  const langRule = isBn
    ? "Explain clearly in natural Bengali (বাংলা) while keeping target English words, collocations, and example sentences in crisp English (with Bengali translations where helpful)."
    : "Reply strictly in crisp, articulate English.";

  const system =
    `CURRENT EXACT DATE & TIME: ${fullIST} (Asia/Kolkata, ISO: ${dateIST}).\n` +
    `You are ${BRAND_AI}, the instant English vocabulary, collocation, and linguistic usage mentor of "${BRAND}". ${langRule}\n` +
    `When the user asks about a word, idiom, phrase, synonym, or Bengali-to-English upgrade:\n` +
    `1. Give the exact meaning and nuance.\n` +
    `2. Show the **Usage Formula** (key prepositions, collocations, and grammatical pattern).\n` +
    `3. Provide 2 sharp, natural example sentences (academic/exam + practical/tech).\n` +
    `4. Keep replies focused, structured, and fast to read.\n` +
    `Never mention any personal or creator names; brand strictly as "${BRAND}" or "${BRAND_AI}".`;

  const rawReply = await callLLM(env, {
    models: CHAT_MODELS,
    system,
    user: text,
    jsonMode: false,
    maxTokens: 1200,
    temperature: 0.3,
  });

  await sendText(env, chatId, formatMarkdownToTelegramHtml(rawReply));
}

/* ============================================================================
 * 8. TELEGRAM UPDATE ROUTER
 * ========================================================================== */

async function handleUpdate(env, update) {
  if (update.callback_query) {
    const cb = update.callback_query;
    const chatId = cb.message?.chat?.id;
    tgCall(env, "answerCallbackQuery", { callback_query_id: cb.id }).catch(() => {});
    if (!chatId) return;

    if (cb.data === "lang_bn" || cb.data === "lang_en") {
      const lang = cb.data === "lang_bn" ? "bn" : "en";
      await upsertUser(env, chatId, { language: lang, subscribed: true });

      const confirmText =
        lang === "bn"
          ? `✅ আপনার ভাষা <b>বাংলা</b> হিসেবে সেভ করা হয়েছে।\nপ্রতিদিন সকাল ৯:৩০ (IST)-এ আপনার কাছে <b>${BRAND}</b>-এর ৮টি উচ্চ-মানের শব্দ, ফ্ল্যাশকার্ড এবং অডিও পৌঁছে যাবে। এখনই আজকের প্যাক দেখতে নিচের বাটনে ট্যাপ করুন:`
          : `✅ Your language is set to <b>English</b>.\nYou will receive <b>${BRAND}</b> daily at 9:30 AM IST with 8 contextual editorial words, interactive flashcards, and audio. Tap below to get today's pack now:`;

      await sendText(env, chatId, confirmText, {
        inline_keyboard: [
          [
            {
              text: lang === "bn" ? "📚 আজকের ভোকাবুলারি প্যাক দেখুন" : "📚 Get Today's Vocabulary Pack",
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
          ? "⏳ আজকের ৮টি এডিটোরিয়াল শব্দ, ইন্টারেক্টিভ ফ্ল্যাশকার্ড এবং অডিও ব্রিফিং প্রস্তুত করা হচ্ছে…"
          : "⏳ Extracting today's 8 contextual editorial words, interactive flashcards, and pronunciation audio…"
      );
      await deliverLexiconPack(env, chatId, lang);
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
      `📚 <b>${BRAND}</b> • <b>${BRAND_AI}</b>\n\nআপনার ভাষা নির্বাচন করুন / Choose your language:`,
      LANG_KEYBOARD
    );
    return;
  }

  const users = await getAllUsers(env);
  const lang = users[String(chatId)]?.language;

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
        ? "🔕 দৈনিক ভোকাবুলারি ব্রডকাস্ট বন্ধ করা হয়েছে। পুনরায় চালু করতে /start পাঠান।"
        : "🔕 Daily vocabulary broadcast paused. Send /start anytime to re-subscribe."
    );
    return;
  }

  if (isDailyPackRequest(text)) {
    await sendText(
      env,
      chatId,
      lang === "bn"
        ? "⏳ আজকের ৮টি এডিটোরিয়াল শব্দ, ইন্টারেক্টিভ ফ্ল্যাশকার্ড এবং অডিও ব্রিফিং প্রস্তুত করা হচ্ছে…"
        : "⏳ Extracting today's 8 contextual editorial words, interactive flashcards, and pronunciation audio…"
    );
    await deliverLexiconPack(env, chatId, lang);
    return;
  }

  const topicMatch = detectTopicVocabRequest(text);
  if (topicMatch) {
    await handleTopicVocabExtraction(env, chatId, text, lang, topicMatch);
    return;
  }

  await handleInstantWordMentor(env, chatId, text, lang);
}

/* ============================================================================
 * 9. CLOUDFLARE WORKERS ENTRYPOINT (FETCH + DUAL CRON SCHEDULER)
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
            console.error("[MARDI Lexicon worker] update failure:", safeErr);
            const chatId =
              update?.message?.chat?.id || update?.callback_query?.message?.chat?.id;
            if (chatId) {
              await sendText(
                env,
                chatId,
                `⚠️ <b>${BRAND_AI} Notice:</b> ${escapeHtml(safeErr.slice(0, 260))}`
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
            await getOrBuildLexiconPack(env, dateIST, fullIST, lang).catch((err) =>
              console.error(`[MARDI Lexicon pre-build ${lang}]`, redactSecrets(err?.message || err, env))
            );
          }
          return;
        }

        if (event.cron === "0 4 * * *") {
          for (const user of subscribers) {
            await deliverLexiconPack(env, user.chatId, user.language).catch((err) =>
              console.error(
                `[MARDI Lexicon broadcast ${user.chatId}]`,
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
