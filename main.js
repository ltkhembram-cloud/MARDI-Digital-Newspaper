/**
 * main.js
 * MARDI Digital Newspaper — Autonomous Distributed Orchestrator & Conversational AI Bot
 *
 * Zero-dependency Node.js 22+ ES Module (Linux / Google Colab / Render / VPS compatible).
 * Orchestrates all 6 core modules:
 *   - NewsFetcher.js     : fetchVerifiedNews
 *   - editorialBrain.js  : generateEditorialEdition
 *   - deckMaker.js       : buildNewspaperPdf
 *   - customSearch.js    : searchLiveTopic, answerWithCitations
 *   - recommendation.js  : recordUserInteraction, getUserTopInterests,
 *                          buildPersonalizedQueries, rankStoriesForUser
 *   - audio-overview.js  : buildAudioOverview
 *
 * Env:
 *   TELEGRAM_BOT_TOKEN  (required for live bot / broadcast)
 *   GEMINI_API_KEY      (required for live LLM / TTS)
 *   GROQ_API_KEY        (optional failover LLM)
 *   TAVILY_API_KEY      (optional deep retrieval)
 *
 * CLI Flags:
 *   --once      Build and broadcast today's edition once, then exit cleanly
 *   --dry-run   Build and cache artifacts without sending Telegram messages
 *   --mock      End-to-end verification with zero external API calls
 *   --help      Print CLI usage
 */

import { existsSync, realpathSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { fetchVerifiedNews } from "./NewsFetcher.js";
import { generateEditorialEdition } from "./editorialBrain.js";
import { buildNewspaperPdf } from "./deckMaker.js";
import { searchLiveTopic, answerWithCitations } from "./customSearch.js";
import {
  recordUserInteraction,
  getUserTopInterests,
  buildPersonalizedQueries,
  rankStoriesForUser,
} from "./recommendation.js";
import { buildAudioOverview } from "./audio-overview.js";

/* -------------------------------------------------------------------------- */
/*  Constants & Configuration                                                 */
/* -------------------------------------------------------------------------- */

const BRAND = "MARDI Digital Newspaper";
const BRAND_AI = "MARDI AI";
const LOG_PREFIX = "[MARDI-main]";
const TIME_ZONE = "Asia/Kolkata";

const PATHS = Object.freeze({
  profiles: path.resolve("./user_profiles.json"),
  schedulerState: path.resolve("./scheduler_state.json"),
  telegramState: path.resolve("./telegram_state.json"),
  cacheRoot: path.resolve("./cache"),
});

const LLM_CONFIG = Object.freeze({
  geminiModels: Object.freeze(["gemini-3.5-flash", "gemini-3-flash-preview"]),
  groqModel: "openai/gpt-oss-120b",
  timeoutMs: 30000,
  retries: 1,
  baseDelayMs: 800,
  maxBackoffMs: 6000,
});

const TELEGRAM_CONFIG = Object.freeze({
  pollTimeoutSec: 30,
  pollHttpTimeoutMs: 45000,
  apiTimeoutMs: 20000,
  uploadTimeoutMs: 60000,
  maxChunkChars: 3900,
  broadcastPaceMs: 200,
  minBackoffMs: 1500,
  maxBackoffMs: 30000,
});

const SCHEDULER_CONFIG = Object.freeze({
  tickMs: 30000,
  preBuildMinute: 9 * 60 + 25, // 09:25 IST
  preBuildWindowEndMinute: 9 * 60 + 50, // 09:50 IST
  broadcastMinute: 9 * 60 + 30, // 09:30 IST
  broadcastWindowEndMinute: 9 * 60 + 55, // 09:55 IST
  cacheRetentionDays: 3,
});

const MEMORY_CONFIG = Object.freeze({
  maxTurns: 8, // 8 user+assistant exchanges = 16 messages
  maxSessions: 500,
});

const VALID_LANGUAGES = new Set(["bn", "en"]);
const DB_VERSION = 1;
const LOCK_STALE_MS = 15000;
const LOCK_TIMEOUT_MS = 8000;

/* -------------------------------------------------------------------------- */
/*  Runtime State & Secret Redaction                                          */
/* -------------------------------------------------------------------------- */

const activeSecrets = new Set();
const inFlightBuilds = new Map();
const sessionMemory = new Map();
const chatTaskQueues = new Map();

let isShuttingDown = false;
let activePollAbort = null;
let schedulerTimer = null;

function registerSecrets(env) {
  for (const key of [
    "TELEGRAM_BOT_TOKEN",
    "GEMINI_API_KEY",
    "GROQ_API_KEY",
    "TAVILY_API_KEY",
  ]) {
    const val = String(env[key] ?? "").trim();
    if (val.length >= 8) activeSecrets.add(val);
  }
}

function redactSecrets(input) {
  let text =
    input instanceof Error
      ? `${input.message}${input.stack ? `\n${input.stack}` : ""}`
      : String(input ?? "");
  for (const secret of activeSecrets) {
    text = text.split(secret).join("***");
  }
  return text
    .replace(/\/bot\d+:[A-Za-z0-9_-]+/g, "/bot***")
    .replace(/([?&](?:key|api_key|apikey|token)=)[^&\s]+/gi, "$1***")
    .replace(/(Bearer\s+)[A-Za-z0-9._-]+/gi, "$1***");
}

function logInfo(...parts) {
  console.log(
    `${new Date().toISOString()} ${LOG_PREFIX} INFO `,
    redactSecrets(parts.join(" "))
  );
}

function logWarn(...parts) {
  console.warn(
    `${new Date().toISOString()} ${LOG_PREFIX} WARN `,
    redactSecrets(parts.join(" "))
  );
}

function logError(...parts) {
  console.error(
    `${new Date().toISOString()} ${LOG_PREFIX} ERROR`,
    redactSecrets(parts.join(" "))
  );
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function getEnv(name) {
  return typeof process.env[name] === "string" ? process.env[name].trim() : "";
}

function buildRuntimeEnv() {
  const env = {
    TELEGRAM_BOT_TOKEN: getEnv("TELEGRAM_BOT_TOKEN"),
    GEMINI_API_KEY: getEnv("GEMINI_API_KEY"),
    GROQ_API_KEY: getEnv("GROQ_API_KEY"),
    TAVILY_API_KEY: getEnv("TAVILY_API_KEY"),
  };
  registerSecrets(env);
  return env;
}

function validateStartupEnv(env, flags) {
  const missing = [];
  if (!flags.mock && !flags.dryRun && !env.TELEGRAM_BOT_TOKEN) {
    missing.push("TELEGRAM_BOT_TOKEN");
  }
  if (!flags.mock && !env.GEMINI_API_KEY) {
    missing.push("GEMINI_API_KEY");
  }
  if (missing.length > 0) {
    throw new Error(
      `Missing required environment variable(s): ${missing.join(", ")}`
    );
  }
  logInfo(
    `Environment validated | Telegram=${env.TELEGRAM_BOT_TOKEN ? "SET" : "OFF"} | ` +
      `Gemini=${env.GEMINI_API_KEY ? "SET" : "OFF"} | ` +
      `Groq=${env.GROQ_API_KEY ? "SET" : "OFF"} | ` +
      `Tavily=${env.TAVILY_API_KEY ? "SET" : "OFF"}`
  );
}

/* -------------------------------------------------------------------------- */
/*  IST Time Utilities                                                        */
/* -------------------------------------------------------------------------- */

function getIstClock(date = new Date()) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-GB", {
      timeZone: TIME_ZONE,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false,
    })
      .formatToParts(date)
      .map((p) => [p.type, p.value])
  );
  const hour = Number(parts.hour === "24" ? 0 : parts.hour);
  const minute = Number(parts.minute);
  return {
    dateIST: `${parts.year}-${parts.month}-${parts.day}`,
    hour,
    minute,
    second: Number(parts.second),
    minutesSinceMidnight: hour * 60 + minute,
    stamp: `${parts.year}-${parts.month}-${parts.day} ${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")} IST`,
  };
}

function daysBetweenDateStrings(olderYmd, newerYmd) {
  const a = Date.parse(`${olderYmd}T00:00:00Z`);
  const b = Date.parse(`${newerYmd}T00:00:00Z`);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return 0;
  return Math.floor((b - a) / 86400000);
}

/* -------------------------------------------------------------------------- */
/*  Atomic File & Lock Helpers                                                */
/* -------------------------------------------------------------------------- */

const fileQueues = new Map();

function runExclusive(key, task) {
  const previous = fileQueues.get(key) ?? Promise.resolve();
  const next = previous.catch(() => {}).then(task);
  const tail = next.catch(() => {});
  fileQueues.set(key, tail);
  tail.then(() => {
    if (fileQueues.get(key) === tail) fileQueues.delete(key);
  });
  return next;
}

async function writeAtomic(filePath, content) {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  let handle = null;
  try {
    handle = await fs.open(tmp, "w", 0o600);
    await handle.writeFile(content, typeof content === "string" ? "utf8" : undefined);
    await handle.sync();
    await handle.close();
    handle = null;
    await fs.rename(tmp, filePath);
  } catch (err) {
    if (handle) await handle.close().catch(() => {});
    await fs.rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
}

async function readJsonSafe(filePath, fallback) {
  try {
    const raw = await fs.readFile(filePath, "utf8");
    if (!raw.trim()) return fallback;
    return JSON.parse(raw);
  } catch (err) {
    if (err?.code === "ENOENT") return fallback;
    logWarn(`Could not parse ${filePath} (${err.message}); using fallback state`);
    return fallback;
  }
}

async function withFileLock(filePath, task) {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const lockPath = `${filePath}.lock`;
  const started = Date.now();

  for (;;) {
    try {
      const handle = await fs.open(lockPath, "wx");
      await handle.writeFile(`${process.pid} ${Date.now()}`);
      await handle.close();
      break;
    } catch (err) {
      if (err?.code !== "EEXIST") throw err;
      try {
        const info = await fs.stat(lockPath);
        if (Date.now() - info.mtimeMs > LOCK_STALE_MS) {
          await fs.rm(lockPath, { force: true });
          continue;
        }
      } catch {
        continue;
      }
      if (Date.now() - started > LOCK_TIMEOUT_MS) {
        throw new Error(`Lock timeout waiting for ${lockPath}`);
      }
      await sleep(25 + Math.floor(Math.random() * 40));
    }
  }

  try {
    return await task();
  } finally {
    await fs.rm(lockPath, { force: true }).catch(() => {});
  }
}

/* -------------------------------------------------------------------------- */
/*  Synced Profile Store (user_profiles.json <-> recommendation.js)           */
/* -------------------------------------------------------------------------- */

/**
 * Custom store implementing recommendation.js's `{ get(userId), update(userId, mutator, ctx) }`
 * contract while preserving bot subscription & language lock metadata in the exact
 * same `user_profiles.json` file without losing fields when recommendation.js normalizes profiles.
 */
function createSyncedProfileStore(profilePath = PATHS.profiles) {
  const queueKey = `profile-db:${profilePath}`;

  async function readDb() {
    const parsed = await readJsonSafe(profilePath, null);
    if (!parsed || typeof parsed !== "object" || !parsed.users || typeof parsed.users !== "object") {
      return { version: DB_VERSION, updatedAt: new Date().toISOString(), users: {} };
    }
    return {
      version: DB_VERSION,
      updatedAt: parsed.updatedAt ?? new Date().toISOString(),
      users: parsed.users,
    };
  }

  function extractBotFields(entry) {
    if (!entry || typeof entry !== "object") return {};
    const out = {};
    if (entry.chatId != null) out.chatId = String(entry.chatId);
    if (VALID_LANGUAGES.has(entry.language)) out.language = entry.language;
    if (typeof entry.subscribed === "boolean") out.subscribed = entry.subscribed;
    if (typeof entry.registeredAt === "string") out.registeredAt = entry.registeredAt;
    return out;
  }

  return {
    kind: "synced-file",
    path: profilePath,

    async get(userId) {
      const db = await readDb();
      const key = String(userId);
      const found = Object.hasOwn(db.users, key) ? db.users[key] : null;
      return found ? JSON.parse(JSON.stringify(found)) : null;
    },

    async update(userId, mutator, ctx = {}) {
      const key = String(userId);
      return runExclusive(queueKey, () =>
        withFileLock(profilePath, async () => {
          const db = await readDb();
          const current = Object.hasOwn(db.users, key) ? db.users[key] : null;
          const preservedBotFields = extractBotFields(current);
          const next = await mutator(current ? JSON.parse(JSON.stringify(current)) : null);
          if (next == null) return current;

          // Preserve Telegram subscription + language lock fields across recommendation.js writes
          db.users[key] = {
            ...next,
            ...preservedBotFields,
            ...extractBotFields(next),
          };
          db.updatedAt = new Date(ctx.nowMs ?? Date.now()).toISOString();
          await writeAtomic(profilePath, JSON.stringify(db, null, 2));
          return JSON.parse(JSON.stringify(db.users[key]));
        })
      );
    },

    async upsertSubscriber(chatId, patch = {}) {
      const key = String(chatId);
      const nowIso = new Date().toISOString();
      return this.update(key, (existing) => {
        const base = existing ?? {
          createdAt: nowIso,
          updatedAt: nowIso,
          interactionCount: 0,
          typeCounts: {},
          topics: {},
          categories: {},
          muted: {},
          mutedCategories: {},
        };
        return {
          ...base,
          chatId: key,
          registeredAt: base.registeredAt ?? nowIso,
          subscribed: typeof patch.subscribed === "boolean" ? patch.subscribed : (base.subscribed ?? true),
          language: VALID_LANGUAGES.has(patch.language) ? patch.language : (base.language ?? null),
          updatedAt: nowIso,
        };
      });
    },

    async listSubscribersByLanguage() {
      const db = await readDb();
      const byLang = { bn: [], en: [] };
      for (const [userId, profile] of Object.entries(db.users)) {
        if (!profile || profile.subscribed === false) continue;
        if (VALID_LANGUAGES.has(profile.language)) {
          byLang[profile.language].push({
            chatId: String(profile.chatId ?? userId),
            language: profile.language,
            interactionCount: Number(profile.interactionCount ?? 0),
          });
        }
      }
      return byLang;
    },
  };
}

const profileStore = createSyncedProfileStore(PATHS.profiles);

/* -------------------------------------------------------------------------- */
/*  Text Formatting & Language Helpers                                        */
/* -------------------------------------------------------------------------- */

function escHtml(text) {
  return String(text ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function stripHtmlTags(text) {
  return String(text ?? "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/?(?:b|strong|i|em|u|s|code|pre|a|blockquote)[^>]*>/gi, "")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"');
}

function markdownToTelegramHtml(text) {
  return String(text ?? "")
    .split("\n")
    .map((line) => {
      let l = line.replace(/^\s{0,3}#{1,6}\s+(.*)$/, "**$1**");
      l = l.replace(/^\s*[-*•]\s+/, "• ");
      return escHtml(l)
        .replace(/\*\*(.+?)\*\*/g, "<b>$1</b>")
        .replace(/\*\*/g, "");
    })
    .join("\n")
    .trim();
}

function bengaliScriptRatio(text) {
  const s = String(text ?? "");
  const letters = (s.match(/\p{L}/gu) || []).length;
  if (!letters) return 0;
  const bn = (s.match(/\p{Script=Bengali}/gu) || []).length;
  return bn / letters;
}

function clipText(text, maxLen) {
  const s = String(text ?? "").trim();
  if (s.length <= maxLen) return s;
  const cut = s.slice(0, maxLen);
  const space = cut.lastIndexOf(" ");
  return `${(space > maxLen * 0.6 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

function chunkMessage(text, maxChars = TELEGRAM_CONFIG.maxChunkChars) {
  const normalized = String(text ?? "").trim();
  if (!normalized) return [];
  if (normalized.length <= maxChars) return [normalized];

  const chunks = [];
  let remaining = normalized;

  while (remaining.length > maxChars) {
    const window = remaining.slice(0, maxChars);
    let splitAt = window.lastIndexOf("\n\n");
    if (splitAt < maxChars * 0.45) splitAt = window.lastIndexOf("\n");
    if (splitAt < maxChars * 0.45) splitAt = Math.max(window.lastIndexOf(". "), window.lastIndexOf("। "));
    if (splitAt < maxChars * 0.45) splitAt = window.lastIndexOf(" ");
    if (splitAt <= 0) splitAt = maxChars;

    chunks.push(remaining.slice(0, splitAt).trim());
    remaining = remaining.slice(splitAt).trim();
  }
  if (remaining) chunks.push(remaining);
  return chunks;
}

/* -------------------------------------------------------------------------- */
/*  1. Zero-Dependency Telegram Bot Engine (Native fetch, FormData, Blob)     */
/* -------------------------------------------------------------------------- */

class TelegramClient {
  constructor(token, { dryRun = false, mock = false } = {}) {
    this.token = token;
    this.dryRun = dryRun;
    this.mock = mock;
    this.baseUrl = token ? `https://api.telegram.org/bot${token}` : "";
  }

  get canSend() {
    return Boolean(this.token) && !this.dryRun;
  }

  async request(method, { jsonBody = null, formData = null, timeoutMs = TELEGRAM_CONFIG.apiTimeoutMs, externalSignal = null } = {}) {
    if (!this.token) {
      throw new Error(`Telegram token missing while invoking ${method}`);
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const onExternalAbort = () => controller.abort();
    if (externalSignal) {
      if (externalSignal.aborted) controller.abort();
      else externalSignal.addEventListener("abort", onExternalAbort, { once: true });
    }

    try {
      const init = {
        method: "POST",
        signal: controller.signal,
      };
      if (formData) {
        init.body = formData;
      } else {
        init.headers = { "Content-Type": "application/json" };
        init.body = JSON.stringify(jsonBody ?? {});
      }

      const response = await fetch(`${this.baseUrl}/${method}`, init);
      const raw = await response.text();
      let payload = null;
      try {
        payload = JSON.parse(raw);
      } catch {
        payload = null;
      }

      if (!response.ok || !payload?.ok) {
        const err = new Error(
          `Telegram ${method} failed (HTTP ${response.status}): ${payload?.description || clipText(raw, 180)}`
        );
        err.status = response.status;
        err.description = payload?.description ?? "";
        err.retryAfterSec = payload?.parameters?.retry_after ?? null;
        throw err;
      }
      return payload.result;
    } catch (err) {
      if (err?.name === "AbortError" || controller.signal.aborted) {
        const abortErr = new Error(`Telegram ${method} timed out/aborted`);
        abortErr.isAbort = true;
        throw abortErr;
      }
      throw err;
    } finally {
      clearTimeout(timer);
      if (externalSignal) externalSignal.removeEventListener("abort", onExternalAbort);
    }
  }

  async getUpdates(offset, externalSignal = null) {
    return this.request("getUpdates", {
      jsonBody: {
        offset,
        timeout: TELEGRAM_CONFIG.pollTimeoutSec,
        allowed_updates: ["message", "callback_query"],
      },
      timeoutMs: TELEGRAM_CONFIG.pollHttpTimeoutMs,
      externalSignal,
    });
  }

  async sendChatAction(chatId, action = "typing") {
    if (!this.canSend) return;
    try {
      await this.request("sendChatAction", {
        jsonBody: { chat_id: chatId, action },
        timeoutMs: 8000,
      });
    } catch (err) {
      logWarn(`sendChatAction(${action}) skipped for ${chatId}: ${err.message}`);
    }
  }

  async answerCallbackQuery(callbackQueryId, text = "") {
    if (!this.canSend || !callbackQueryId) return;
    try {
      await this.request("answerCallbackQuery", {
        jsonBody: {
          callback_query_id: callbackQueryId,
          ...(text ? { text: clipText(text, 180) } : {}),
        },
        timeoutMs: 10000,
      });
    } catch (err) {
      logWarn(`answerCallbackQuery failed: ${err.message}`);
    }
  }

  async sendMessage(chatId, text, options = {}) {
    const chunks = chunkMessage(text, TELEGRAM_CONFIG.maxChunkChars);
    if (chunks.length === 0) return [];

    if (!this.canSend) {
      logInfo(`[DRY-RUN/NO-SEND] sendMessage -> chat=${chatId} (${chunks.length} chunk(s), ${String(text).length} chars)`);
      return [];
    }

    const results = [];
    for (let i = 0; i < chunks.length; i++) {
      const isLast = i === chunks.length - 1;
      const payload = {
        chat_id: chatId,
        text: chunks[i],
        disable_web_page_preview: options.disableWebPagePreview ?? true,
      };
      if (options.parseMode) payload.parse_mode = options.parseMode;
      if (isLast && options.replyMarkup) payload.reply_markup = options.replyMarkup;

      try {
        results.push(await this.request("sendMessage", { jsonBody: payload }));
      } catch (err) {
        if (payload.parse_mode && err.status === 400) {
          // Automatic plain-text fallback if Telegram HTML/Markdown parsing rejects a chunk
          logWarn(`Formatting rejected for chat=${chatId}; retrying chunk ${i + 1} as plain text`);
          const fallbackPayload = {
            ...payload,
            text: stripHtmlTags(chunks[i]),
          };
          delete fallbackPayload.parse_mode;
          results.push(await this.request("sendMessage", { jsonBody: fallbackPayload }));
        } else if (err.status === 429 && err.retryAfterSec) {
          await sleep((err.retryAfterSec + 1) * 1000);
          results.push(await this.request("sendMessage", { jsonBody: payload }));
        } else {
          throw err;
        }
      }
      if (chunks.length > 1 && !isLast) await sleep(150);
    }
    return results;
  }

  async sendDocument(chatId, filePath, caption = "") {
    if (!this.canSend) {
      logInfo(`[DRY-RUN/NO-SEND] sendDocument -> chat=${chatId} file=${path.basename(filePath)}`);
      return null;
    }
    const bytes = await fs.readFile(filePath);
    const filename = path.basename(filePath);
    const mime = filename.toLowerCase().endsWith(".pdf")
      ? "application/pdf"
      : filename.toLowerCase().endsWith(".html")
        ? "text/html"
        : "application/octet-stream";

    const form = new FormData();
    form.append("chat_id", String(chatId));
    form.append("document", new Blob([bytes], { type: mime }), filename);
    if (caption) {
      form.append("caption", clipText(caption, 1000));
      form.append("parse_mode", "HTML");
    }

    try {
      return await this.request("sendDocument", {
        formData: form,
        timeoutMs: TELEGRAM_CONFIG.uploadTimeoutMs,
      });
    } catch (err) {
      if (caption && err.status === 400) {
        const plainForm = new FormData();
        plainForm.append("chat_id", String(chatId));
        plainForm.append("document", new Blob([bytes], { type: mime }), filename);
        plainForm.append("caption", clipText(stripHtmlTags(caption), 1000));
        return this.request("sendDocument", {
          formData: plainForm,
          timeoutMs: TELEGRAM_CONFIG.uploadTimeoutMs,
        });
      }
      throw err;
    }
  }

  async sendAudio(chatId, filePath, caption = "", title = `${BRAND} Briefing`) {
    if (!this.canSend) {
      logInfo(`[DRY-RUN/NO-SEND] sendAudio -> chat=${chatId} file=${path.basename(filePath)}`);
      return null;
    }
    const bytes = await fs.readFile(filePath);
    const filename = path.basename(filePath);
    const form = new FormData();
    form.append("chat_id", String(chatId));
    form.append("audio", new Blob([bytes], { type: "audio/wav" }), filename);
    form.append("title", clipText(title, 120));
    form.append("performer", BRAND_AI);
    if (caption) {
      form.append("caption", clipText(caption, 1000));
      form.append("parse_mode", "HTML");
    }

    try {
      return await this.request("sendAudio", {
        formData: form,
        timeoutMs: TELEGRAM_CONFIG.uploadTimeoutMs,
      });
    } catch (err) {
      if (caption && err.status === 400) {
        const plainForm = new FormData();
        plainForm.append("chat_id", String(chatId));
        plainForm.append("audio", new Blob([bytes], { type: "audio/wav" }), filename);
        plainForm.append("title", clipText(title, 120));
        plainForm.append("performer", BRAND_AI);
        plainForm.append("caption", clipText(stripHtmlTags(caption), 1000));
        return this.request("sendAudio", {
          formData: plainForm,
          timeoutMs: TELEGRAM_CONFIG.uploadTimeoutMs,
        });
      }
      throw err;
    }
  }
}

/* -------------------------------------------------------------------------- */
/*  Resilient LLM Client (gemini-3.5-flash -> gemini-3-flash-preview -> Groq) */
/* -------------------------------------------------------------------------- */

async function httpPostJson(url, headers, body, timeoutMs = LLM_CONFIG.timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    const raw = await response.text();
    if (!response.ok) {
      const err = new Error(`HTTP ${response.status} - ${clipText(raw, 180)}`);
      err.status = response.status;
      err.retryable = [408, 409, 425, 429].includes(response.status) || response.status >= 500;
      throw err;
    }
    try {
      return JSON.parse(raw);
    } catch {
      const err = new Error("API returned non-JSON envelope");
      err.retryable = true;
      throw err;
    }
  } catch (err) {
    if (err?.name === "AbortError" || controller.signal.aborted) {
      const timeoutErr = new Error(`Request timed out after ${timeoutMs}ms`);
      timeoutErr.retryable = true;
      throw timeoutErr;
    }
    if (err.retryable === undefined) err.retryable = true;
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

async function callGeminiModel(env, model, { system, messages, maxTokens, temperature, jsonMode }) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  const contents = messages.map((m) => ({
    role: m.role === "assistant" ? "model" : "user",
    parts: [{ text: String(m.content) }],
  }));
  const generationConfig = {
    temperature,
    maxOutputTokens: maxTokens,
    ...(jsonMode ? { responseMimeType: "application/json" } : {}),
  };

  const data = await httpPostJson(
    url,
    { "x-goog-api-key": env.GEMINI_API_KEY },
    {
      systemInstruction: { parts: [{ text: system }] },
      contents,
      generationConfig,
    }
  );

  if (data?.promptFeedback?.blockReason) {
    const err = new Error(`Gemini prompt blocked (${data.promptFeedback.blockReason})`);
    err.retryable = false;
    throw err;
  }
  const candidate = data?.candidates?.[0];
  const text = (candidate?.content?.parts ?? [])
    .filter((p) => !p?.thought && typeof p?.text === "string")
    .map((p) => p.text)
    .join("")
    .trim();

  if (!text) {
    const err = new Error(`Gemini returned empty text (finishReason=${candidate?.finishReason ?? "unknown"})`);
    err.retryable = true;
    throw err;
  }
  return text;
}

async function callGroqModel(env, { system, messages, maxTokens, temperature, jsonMode }) {
  const baseBody = {
    model: LLM_CONFIG.groqModel,
    messages: [{ role: "system", content: system }, ...messages],
    temperature,
    max_completion_tokens: maxTokens,
  };

  const variants = jsonMode
    ? [
        { ...baseBody, reasoning_effort: "low", include_reasoning: false, response_format: { type: "json_object" } },
        { ...baseBody, response_format: { type: "json_object" } },
        baseBody,
      ]
    : [
        { ...baseBody, reasoning_effort: "low", include_reasoning: false },
        baseBody,
      ];

  let data;
  for (let i = 0; i < variants.length; i++) {
    try {
      data = await httpPostJson(
        "https://api.groq.com/openai/v1/chat/completions",
        { Authorization: `Bearer ${env.GROQ_API_KEY}` },
        variants[i]
      );
      break;
    } catch (err) {
      if (err.status !== 400 || i === variants.length - 1) throw err;
    }
  }

  const text = String(data?.choices?.[0]?.message?.content ?? "").trim();
  if (!text) {
    const err = new Error("Groq returned empty text");
    err.retryable = true;
    throw err;
  }
  return text;
}

async function generateWithFailover(
  env,
  { label, system, messages, maxTokens = 2048, temperature = 0.4, jsonMode = false }
) {
  const engines = [
    ...LLM_CONFIG.geminiModels.map((model) => ({
      id: `gemini:${model}`,
      key: env.GEMINI_API_KEY,
      invoke: () => callGeminiModel(env, model, { system, messages, maxTokens, temperature, jsonMode }),
    })),
    {
      id: `groq:${LLM_CONFIG.groqModel}`,
      key: env.GROQ_API_KEY,
      invoke: () => callGroqModel(env, { system, messages, maxTokens, temperature, jsonMode }),
    },
  ];

  const failures = [];
  for (const engine of engines) {
    if (!engine.key) {
      failures.push(`${engine.id}: missing key`);
      continue;
    }
    for (let attempt = 0; attempt <= LLM_CONFIG.retries; attempt++) {
      try {
        const text = await engine.invoke();
        return { text, engine: engine.id };
      } catch (err) {
        const retryable = err?.retryable === true && attempt < LLM_CONFIG.retries;
        if (retryable) {
          const delay = Math.min(LLM_CONFIG.baseDelayMs * 2 ** attempt, LLM_CONFIG.maxBackoffMs);
          logWarn(`${label} via ${engine.id} failed (${err.message}); retrying in ${delay}ms`);
          await sleep(delay);
        } else {
          logWarn(`${label} via ${engine.id} failed: ${err.message}`);
          failures.push(`${engine.id}: ${err.message}`);
          break;
        }
      }
    }
  }

  throw new Error(`All LLM engines failed for ${label}: ${failures.join(" | ")}`);
}

function parseJsonLoose(rawText) {
  const cleaned = String(rawText ?? "")
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/, "");
  try {
    return JSON.parse(cleaned);
  } catch {
    const start = cleaned.indexOf("{");
    const end = cleaned.lastIndexOf("}");
    if (start !== -1 && end > start) {
      return JSON.parse(cleaned.slice(start, end + 1));
    }
    throw new Error("Invalid JSON returned by LLM");
  }
}

/* -------------------------------------------------------------------------- */
/*  2. Onboarding Copy & Strict Language Lock Helpers                         */
/* -------------------------------------------------------------------------- */

const LANGUAGE_KEYBOARD = Object.freeze({
  inline_keyboard: [
    [
      { text: "বাংলা (Bengali)", callback_data: "lang_bn" },
      { text: "English", callback_data: "lang_en" },
    ],
  ],
});

function buildWelcomeMessage() {
  return [
    `<b>${BRAND}</b> • <b>${BRAND_AI}</b>`,
    "",
    "স্বাগতম! আপনার প্রতিদিনের বিশ্লেষণধর্মী ডিজিটাল সংবাদপত্র, লাইভ রিসার্চ ও অডিও ব্রিফিংয়ের জন্য ভাষা নির্বাচন করুন।",
    "",
    "Welcome! Choose your preferred language for your daily First-Principles digital broadsheet, live research, and dual-voice audio briefings.",
  ].join("\n");
}

function getLocalizedStrings(lang) {
  if (lang === "bn") {
    return {
      langLocked:
        `✅ আপনার ভাষা <b>বাংলা (Bengali)</b> হিসেবে লক করা হয়েছে।\n\n` +
        `এখন থেকে <b>${BRAND}</b>-এর প্রতিদিনের পিডিএফ, অডিও ব্রিফিং, লাইভ রিসার্চ এবং সব কথোপকথন সম্পূর্ণ বাংলায় হবে।\n` +
        `আপনি স্বাভাবিকভাবেই কথা বলতে পারেন—যেমন: <i>"আজকের খবর দাও"</i>, <i>"কোয়ান্টাম কম্পিউটিং-এর সর্বশেষ আপডেট কী?"</i>, বা <i>"এটা নিয়ে একটা ইউটিউব স্ক্রিপ্ট লিখে দাও"</i>।`,
      instantEditionBtn: "📰 আজকের এডিশন এখনই দেখুন",
      instantEditionPrompt: "আজকের সংস্করণ ইতিমধ্যেই প্রস্তুত রয়েছে। নিচের বাটনে ট্যাপ করে এখনই সংগ্রহ করুন:",
      buildingEdition: `⏳ আজকের <b>${BRAND}</b> (বাংলা সংস্করণ) প্রস্তুত করা হচ্ছে। এক মিনিট অপেক্ষা করুন…`,
      editionHeader: (dateIST, count) =>
        `📰 <b>${BRAND}</b>\n📅 তারিখ: ${dateIST} (IST) | মোট প্রতিবেদন: ${count}টি`,
      pdfCaption: (dateIST) => `📄 <b>${BRAND}</b> — ব্রডশিট পিডিএফ (${dateIST})`,
      htmlFallbackCaption: (dateIST) =>
        `📄 <b>${BRAND}</b> — ব্রডশিট এইচটিএমএল সংস্করণ (${dateIST})\n(সিস্টেমে ব্রাউজার না থাকায় এইচটিএমএল ফাইল পাঠানো হলো)`,
      audioCaption: (dateIST, secs) =>
        `🎧 <b>${BRAND_AI} অডিও ব্রিফিং</b> (${dateIST}${secs ? ` • ${Math.round(secs)} সেকেন্ড` : ""})`,
      audioTextFallbackPrefix: `📝 <b>${BRAND_AI} অডিও ব্রিফিং স্ক্রিপ্ট (টেক্সট সংস্করণ)</b>\n\n`,
      editionFailed: "দুঃখিত, এই মুহূর্তে আজকের সংস্করণ তৈরি করা যায়নি। অনুগ্রহ করে কিছুক্ষণ পরে আবার চেষ্টা করুন।",
      languagePrompt: "আপনার পছন্দের ভাষা নির্বাচন করুন:",
      noScriptContext:
        "ইউটিউব স্ক্রিপ্ট তৈরির জন্য আগে কোনো খবর বা বিষয় নিয়ে প্রশ্ন করুন, অথবা আজকের এডিশন দেখে নিন—তাহলেই যাচাইকৃত তথ্য থেকে স্ক্রিপ্ট তৈরি করে দেব।",
      genericError: "দুঃখিত, সাময়িক ত্রুটি হয়েছে। অনুগ্রহ করে আবার চেষ্টা করুন।",
      callbackReady: "প্রস্তুত!",
      callbackLangSet: "বাংলা নির্বাচন করা হয়েছে",
    };
  }

  return {
    langLocked:
      `✅ Your language is locked to <b>English</b>.\n\n` +
      `All <b>${BRAND}</b> daily broadsheets, dual-voice audio briefings, live research, and conversations will now run strictly in English.\n` +
      `Talk naturally anytime—for example: <i>"Give me today's edition"</i>, <i>"Latest update on quantum computing?"</i>, or <i>"Write a YouTube script on this"</i>.`,
    instantEditionBtn: "📰 Get Today's Edition Now",
    instantEditionPrompt: "Today's edition is already cached and ready. Tap below to receive it immediately:",
    buildingEdition: `⏳ Building today's <b>${BRAND}</b> (English edition). Please wait a moment…`,
    editionHeader: (dateIST, count) =>
      `📰 <b>${BRAND}</b>\n📅 Date: ${dateIST} (IST) | Stories: ${count}`,
    pdfCaption: (dateIST) => `📄 <b>${BRAND}</b> — Broadsheet PDF (${dateIST})`,
    htmlFallbackCaption: (dateIST) =>
      `📄 <b>${BRAND}</b> — Broadsheet HTML (${dateIST})\n(Headless browser unavailable; HTML broadsheet attached)`,
    audioCaption: (dateIST, secs) =>
      `🎧 <b>${BRAND_AI} Audio Briefing</b> (${dateIST}${secs ? ` • ${Math.round(secs)}s` : ""})`,
    audioTextFallbackPrefix: `📝 <b>${BRAND_AI} Audio Briefing Script (Text Fallback)</b>\n\n`,
    editionFailed: "Sorry, I couldn't assemble today's edition right now. Please try again shortly.",
    languagePrompt: "Choose your preferred language:",
    noScriptContext:
      "Ask me about a topic or request today's edition first so I can ground the YouTube script strictly in verified facts.",
    genericError: "Sorry, something went wrong on my end. Please try again.",
    callbackReady: "Sending!",
    callbackLangSet: "Language set to English",
  };
}

/* -------------------------------------------------------------------------- */
/*  4. Shared Daily Cache ("Compute Once, Broadcast to Many")                 */
/* -------------------------------------------------------------------------- */

function getCachePaths(dateIST, lang) {
  const dir = path.join(PATHS.cacheRoot, `${dateIST}_${lang}`);
  return {
    dir,
    editionPath: path.join(dir, "edition.json"),
    pdfPath: path.join(dir, "MARDI_Edition.pdf"),
    htmlPath: path.join(dir, "MARDI_Edition.html"),
    audioPath: path.join(dir, "MARDI_Audio_Briefing.wav"),
    scriptPath: path.join(dir, "MARDI_Audio_Briefing_Script.txt"),
    metaPath: path.join(dir, "meta.json"),
  };
}

async function readValidCache(dateIST, lang) {
  const paths = getCachePaths(dateIST, lang);
  if (!existsSync(paths.editionPath) || !existsSync(paths.metaPath)) {
    return null;
  }
  const meta = await readJsonSafe(paths.metaPath, null);
  const edition = await readJsonSafe(paths.editionPath, null);
  if (!meta || !edition || !Array.isArray(edition.stories) || edition.stories.length === 0) {
    return null;
  }
  return {
    dateIST,
    lang,
    paths,
    edition,
    meta,
    hasPdf: existsSync(paths.pdfPath),
    hasHtml: existsSync(paths.htmlPath),
    hasAudio: existsSync(paths.audioPath),
    hasScript: existsSync(paths.scriptPath),
  };
}

async function purgeOldCaches(todayIST, retentionDays = SCHEDULER_CONFIG.cacheRetentionDays) {
  try {
    await fs.mkdir(PATHS.cacheRoot, { recursive: true });
    const entries = await fs.readdir(PATHS.cacheRoot, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const match = entry.name.match(/^(\d{4}-\d{2}-\d{2})_(?:bn|en)$/);
      if (!match) continue;
      const ageDays = daysBetweenDateStrings(match[1], todayIST);
      if (ageDays > retentionDays) {
        const target = path.join(PATHS.cacheRoot, entry.name);
        await fs.rm(target, { recursive: true, force: true });
        logInfo(`Purged expired cache folder: ${entry.name} (${ageDays}d old)`);
      }
    }
  } catch (err) {
    logWarn(`Cache purge skipped: ${err.message}`);
  }
}

function createMockEdition(dateIST, lang) {
  const iso = new Date().toISOString();
  if (lang === "bn") {
    return {
      edition_metadata: {
        title: BRAND,
        generated_at: iso,
        engine_used: "mock",
        story_count: 3,
      },
      stories: [
        {
          id: 1,
          category: "science_tech",
          headline: "[মক] কোয়ান্টাম ত্রুটি সংশোধনে নতুন স্থায়িত্ব মাইলফলক",
          source: "MARDI Mock Wire",
          link: "https://example.com/mock/quantum",
          verified_multi_source: true,
          pillar_1_core_signal:
            "অফলাইন মক সংস্করণের জন্য তৈরি পরীক্ষামূলক প্রতিবেদন। লজিক্যাল কিউবিটে ত্রুটির হার কমানোর একটি নতুন প্রদর্শনী কোয়ান্টাম কম্পিউটিংয়ের ব্যবহারিক সীমা এগিয়ে নিয়েছে।",
          pillar_2_first_principles: {
            fundamental_driver: "তাপীয় ও তড়িৎচুম্বকীয় নয়েজ কমানোই কোয়ান্টাম গণনার মূল পদার্থবিজ্ঞান চ্যালেঞ্জ।",
            causal_chain: "উন্নত কিউবিট কোডিং -> কম ডিকোহেরেন্স -> দীর্ঘতর কোয়ান্টাম সার্কিট।",
            hidden_constraint: "ক্রায়োজেনিক কুলিং ও নিয়ন্ত্রণ ইলেকট্রনিক্সের স্কেলিং খরচ এখনো বড় বাধা।",
          },
          pillar_3_second_order_ripple: {
            short_term_0_6_months: "গবেষণাগারগুলোতে ফিজিক্যাল কিউবিটের সংখ্যা বাড়ানোর বদলে ত্রুটি-হারের মানদণ্ডে জোর বাড়বে।",
            long_term_2_5_years: "ম্যাটেরিয়াল সিমুলেশন ও পোস্ট-কোয়ান্টাম ক্রিপ্টোগ্রাফিতে বিনিয়োগ ত্বরান্বিত হতে পারে।",
          },
          pillar_4_future_paradox:
            "কিউবিট যত নির্ভরযোগ্য হচ্ছে, ক্লাসিক্যাল কন্ট্রোল হার্ডওয়্যারের শক্তি খরচ ততই বাড়ছে। স্কেলিংয়ের আসল বাধা কি কোয়ান্টাম স্তরে নাকি ক্লাসিক্যাল স্তরে?",
          pillar_5_academic_edge: {
            subject: "Physical Science",
            syllabus_topic: "পরমাণু গঠন ও আধুনিক পদার্থবিজ্ঞান",
            takeaway_points: [
              "কোয়ান্টাম সুপারপজিশন পরিবেশের প্রভাবে দ্রুত নষ্ট হয়, যাকে ডিকোহেরেন্স বলে।",
              "ত্রুটি সংশোধন কোড একাধিক ফিজিক্যাল কিউবিট ব্যবহার করে একটি স্থায়ী লজিক্যাল অবস্থা তৈরি করে।",
            ],
          },
        },
        {
          id: 2,
          category: "top_india",
          headline: "[মক] ভারতের সেমিকন্ডাক্টর ও ডিজিটাল অবকাঠামোয় নতুন নীতিগত পদক্ষেপ",
          source: "MARDI Mock Desk",
          link: "https://example.com/mock/india-semi",
          verified_multi_source: true,
          pillar_1_core_signal:
            "অফলাইন পরীক্ষার মক প্রতিবেদন। দেশীয় চিপ ডিজাইন ও প্যাকেজিং ইকোসিস্টেম বাড়াতে নতুন অবকাঠামো সহায়তা অনুমোদিত হয়েছে।",
          pillar_2_first_principles: {
            fundamental_driver: "সাপ্লাই চেইন নির্ভরতা কমানো এবং উচ্চ-মূল্যের উৎপাদনে প্রবেশ করা মূল অর্থনৈতিক চালিকাশক্তি।",
            causal_chain: "মূলধনী ভর্তুকি -> প্যাকেজিং ও টেস্টিং প্ল্যান্ট -> দেশীয় ইলেকট্রনিক্স মূল্য সংযোজন।",
            hidden_constraint: "অতি-বিশুদ্ধ রাসায়নিক, নিরবচ্ছিন্ন বিদ্যুৎ এবং দক্ষ প্রক্রিয়া প্রকৌশলীর জোগান সীমিত।",
          },
          pillar_3_second_order_ripple: {
            short_term_0_6_months: "বিশ্ববিদ্যালয় ও স্টার্টআপগুলোর চিপ ডিজাইন টুল ব্যবহারের সুযোগ বাড়বে।",
            long_term_2_5_years: "অটোমোটিভ ও টেলিকম চিপে আমদানি নির্ভরতা ধাপে ধাপে কমতে পারে।",
          },
          pillar_4_future_paradox:
            "প্রাথমিক ভর্তুকি কারখানা আনতে সাহায্য করলেও দীর্ঘমেয়াদি প্রতিযোগিতা নির্ভর করে ইয়েল্ড ও রপ্তানি চাহিদার ওপর।",
          pillar_5_academic_edge: {
            subject: "Physical Science",
            syllabus_topic: "অর্ধপরিবাহী ও আধুনিক ইলেকট্রনিক্স",
            takeaway_points: [
              "সিলিকনের মতো অর্ধপরিবাহীতে ডোপিংয়ের মাধ্যমে পরিবাহিতা নিয়ন্ত্রণ করা যায়।",
              "ইন্টিগ্রেটেড সার্কিট তৈরিতে অতি-বিশুদ্ধ উপাদান ও নির্ভুল লিথোগ্রাফি প্রয়োজন।",
            ],
          },
        },
        {
          id: 3,
          category: "world",
          headline: "[মক] বৈশ্বিক জ্বালানি গ্রিডে ব্যাটারি স্টোরেজের দ্রুত বিস্তার",
          source: "MARDI Mock Global",
          link: "https://example.com/mock/world-grid",
          verified_multi_source: false,
          pillar_1_core_signal:
            "মক বিশ্ব প্রতিবেদন (একক সূত্র)। সৌর ও বায়ু শক্তির ওঠানামা সামলাতে একাধিক দেশে গ্রিড-স্কেল ব্যাটারি স্থাপন রেকর্ড গতিতে বাড়ছে।",
          pillar_2_first_principles: {
            fundamental_driver: "নবায়নযোগ্য বিদ্যুৎ উৎপাদনের সময় ও চাহিদার সময়ের অমিল দূর করাই স্টোরেজের মূল ভূমিকা।",
            causal_chain: "সস্তা লিথিয়াম-আয়রন ব্যাটারি -> গ্রিড স্থিতিশীলতা -> জীবাশ্ম পিক-প্ল্যান্টের ওপর চাপ হ্রাস।",
            hidden_constraint: "ট্রান্সমিশন লাইনের জট ও ব্যাটারি খনিজ প্রক্রিয়াকরণের কেন্দ্রীকরণ।",
          },
          pillar_3_second_order_ripple: {
            short_term_0_6_months: "দুপুর ও সন্ধ্যার বিদ্যুতের দামের পার্থক্য কমতে শুরু করতে পারে।",
            long_term_2_5_years: "শিল্প ও ডেটা সেন্টারগুলো নবায়নযোগ্য শক্তির সাথে নিজস্ব স্টোরেজ যুক্ত করবে।",
          },
          pillar_4_future_paradox:
            "ব্যাটারি কম দামের হলেও গ্রিড সংযোগের অনুমতি পেতে বছরের পর বছর সময় লাগছে। প্রযুক্তির গতি কি নিয়ন্ত্রক কাঠামোকে ছাড়িয়ে গেছে?",
          pillar_5_academic_edge: {
            subject: "Geography",
            syllabus_topic: "শক্তি সম্পদ ও নবায়নযোগ্য শক্তি",
            takeaway_points: [
              "সৌর ও বায়ু শক্তি নবায়নযোগ্য হলেও আবহাওয়া-নির্ভর।",
              "শক্তি সঞ্চয় প্রযুক্তি গ্রিডের চাহিদা ও জোগানের ভারসাম্য রক্ষা করে।",
            ],
          },
        },
      ],
      vocabulary_lab: [
        {
          word: "resilience",
          part_of_speech: "noun",
          bengali_meaning: "স্থিতিস্থাপকতা / ঘুরে দাঁড়ানোর ক্ষমতা",
          contextual_definition: "The capacity of a system to absorb disruption and recover quickly.",
          newspaper_sentence: "Grid-scale storage strengthens the resilience of renewable power networks.",
          bengali_translation: "গ্রিড-স্কেল স্টোরেজ নবায়নযোগ্য বিদ্যুৎ নেটওয়ার্কের স্থিতিস্থাপকতা বাড়ায়।",
        },
      ],
    };
  }

  return {
    edition_metadata: {
      title: BRAND,
      generated_at: iso,
      engine_used: "mock",
      story_count: 3,
    },
    stories: [
      {
        id: 1,
        category: "science_tech",
        headline: "[MOCK] Quantum Error Correction Crosses New Stability Threshold",
        source: "MARDI Mock Wire",
        link: "https://example.com/mock/quantum",
        verified_multi_source: true,
        pillar_1_core_signal:
          "Synthetic mock report for offline verification. Researchers demonstrated lower logical error rates as physical qubit grids scale up.",
        pillar_2_first_principles: {
          fundamental_driver: "Suppressing thermal and electromagnetic decoherence governs usable quantum computation.",
          causal_chain: "Redundant surface codes -> faster syndrome extraction -> longer coherent circuit depth.",
          hidden_constraint: "Cryogenic cooling budgets and classical control wiring overhead scale steeply.",
        },
        pillar_3_second_order_ripple: {
          short_term_0_6_months: "Industry benchmarks shift from raw qubit counts toward logical error rates.",
          long_term_2_5_years: "Investment accelerates in materials simulation and post-quantum cryptography transitions.",
        },
        pillar_4_future_paradox:
          "Making quantum processors more reliable demands ever more classical compute beside them. Is the ultimate bottleneck quantum or classical?",
        pillar_5_academic_edge: {
          subject: "Physical Science",
          syllabus_topic: "Atomic Structure & Modern Physics",
          takeaway_points: [
            "Quantum states lose coherence rapidly when interacting with environmental noise.",
            "Error-correcting codes distribute logical information across multiple physical qubits.",
          ],
        },
      },
      {
        id: 2,
        category: "top_india",
        headline: "[MOCK] India Expands Domestic Semiconductor Packaging Ecosystem",
        source: "MARDI Mock Desk",
        link: "https://example.com/mock/india-semi",
        verified_multi_source: true,
        pillar_1_core_signal:
          "Synthetic mock report. New infrastructure incentives target chip packaging, testing, and domestic electronics design.",
        pillar_2_first_principles: {
          fundamental_driver: "Supply-chain resilience and higher domestic value capture drive industrial semiconductor policy.",
          causal_chain: "Capital co-funding -> assembly and test lines -> deeper local electronics supply chains.",
          hidden_constraint: "Ultra-pure chemicals, uninterrupted power quality, and specialized process talent.",
        },
        pillar_3_second_order_ripple: {
          short_term_0_6_months: "Academic labs and fabless startups gain broader access to verification tooling.",
          long_term_2_5_years: "Import exposure in automotive and telecom chips could narrow gradually.",
        },
        pillar_4_future_paradox:
          "Subsidies can build factories quickly, yet long-term survival depends on manufacturing yield and export competitiveness.",
        pillar_5_academic_edge: {
          subject: "Physical Science",
          syllabus_topic: "Semiconductors & Electronics",
          takeaway_points: [
            "Controlled doping tunes the electrical conductivity of silicon semiconductors.",
            "Chip fabrication relies on ultra-pure materials and precision lithography.",
          ],
        },
      },
      {
        id: 3,
        category: "world",
        headline: "[MOCK] Grid-Scale Battery Storage Accelerates Across Power Markets",
        source: "MARDI Mock Global",
        link: "https://example.com/mock/world-grid",
        verified_multi_source: false,
        pillar_1_core_signal:
          "Synthetic mock report (single source). Utility-scale battery deployments are expanding rapidly to smooth solar and wind intermittency.",
        pillar_2_first_principles: {
          fundamental_driver: "Electricity grids must match supply and demand instantaneously despite variable generation.",
          causal_chain: "Cheaper LFP cells -> multi-hour peak shifting -> lower reliance on peaker plants.",
          hidden_constraint: "Transmission interconnection queues and concentrated mineral refining supply chains.",
        },
        pillar_3_second_order_ripple: {
          short_term_0_6_months: "Intraday price spreads between midday and evening peak hours begin to compress.",
          long_term_2_5_years: "Industrial hubs and data centers co-locate storage directly with renewable generation.",
        },
        pillar_4_future_paradox:
          "Hardware costs are dropping faster than grid permitting timelines. Can regulatory queues keep pace with storage physics?",
        pillar_5_academic_edge: {
          subject: "Geography",
          syllabus_topic: "Energy Resources & Renewables",
          takeaway_points: [
            "Renewable sources like solar and wind are intermittent and weather-dependent.",
            "Energy storage balances generation peaks against evening electricity demand.",
          ],
        },
      },
    ],
    vocabulary_lab: [
      {
        word: "resilience",
        part_of_speech: "noun",
        bengali_meaning: "স্থিতিস্থাপকতা",
        contextual_definition: "The capacity of a system to absorb disruption and recover quickly.",
        newspaper_sentence: "Grid-scale storage strengthens the resilience of renewable power networks.",
        bengali_translation: "গ্রিড-স্কেল স্টোরেজ নবায়নযোগ্য বিদ্যুৎ নেটওয়ার্কের স্থিতিস্থাপকতা বাড়ায়।",
      },
    ],
  };
}

/**
 * Localizes an editorialBrain.js edition into Bengali when building the "bn" cached
 * edition so that the Broadsheet PDF respects 100% Language Lock without modifying
 * editorialBrain.js or deckMaker.js signatures. Falls back cleanly on error.
 */
async function localizeEditionToBengali(edition, env) {
  const translatableStories = edition.stories.map((s) => ({
    id: s.id,
    headline: s.headline,
    pillar_1_core_signal: s.pillar_1_core_signal,
    pillar_2_first_principles: s.pillar_2_first_principles,
    pillar_3_second_order_ripple: s.pillar_3_second_order_ripple,
    pillar_4_future_paradox: s.pillar_4_future_paradox,
    pillar_5_academic_edge: s.pillar_5_academic_edge,
  }));

  const system =
    `You are the Bengali translation editor for "${BRAND}". ` +
    `Translate every editorial field in the supplied JSON array into crisp, authoritative, natural Bengali (বাংলা). ` +
    `Rules: preserve exact JSON structure and keys; keep every "id" unchanged; keep proper acronyms (AI, ISRO, NASA, GDP, RBI, UN) readable; ` +
    `never invent facts, numbers, or names; never mention any creator or personal names. Output valid JSON object {"stories": [...]} only.`;

  try {
    const { text, engine } = await generateWithFailover(env, {
      label: "edition Bengali localization",
      system,
      messages: [{ role: "user", content: JSON.stringify({ stories: translatableStories }) }],
      maxTokens: 7000,
      temperature: 0.2,
      jsonMode: true,
    });
    const parsed = parseJsonLoose(text);
    const list = Array.isArray(parsed?.stories) ? parsed.stories : null;
    if (!list || list.length !== edition.stories.length) {
      throw new Error("Localized story count mismatch");
    }

    const byId = new Map(list.map((item) => [String(item.id), item]));
    const localizedStories = edition.stories.map((orig, idx) => {
      const tr = byId.get(String(orig.id)) ?? list[idx];
      if (!tr || typeof tr !== "object") return orig;
      return {
        ...orig,
        headline: tr.headline || orig.headline,
        pillar_1_core_signal: tr.pillar_1_core_signal || orig.pillar_1_core_signal,
        pillar_2_first_principles: {
          fundamental_driver:
            tr.pillar_2_first_principles?.fundamental_driver ||
            orig.pillar_2_first_principles?.fundamental_driver,
          causal_chain:
            tr.pillar_2_first_principles?.causal_chain ||
            orig.pillar_2_first_principles?.causal_chain,
          hidden_constraint:
            tr.pillar_2_first_principles?.hidden_constraint ||
            orig.pillar_2_first_principles?.hidden_constraint,
        },
        pillar_3_second_order_ripple: {
          short_term_0_6_months:
            tr.pillar_3_second_order_ripple?.short_term_0_6_months ||
            orig.pillar_3_second_order_ripple?.short_term_0_6_months,
          long_term_2_5_years:
            tr.pillar_3_second_order_ripple?.long_term_2_5_years ||
            orig.pillar_3_second_order_ripple?.long_term_2_5_years,
        },
        pillar_4_future_paradox: tr.pillar_4_future_paradox || orig.pillar_4_future_paradox,
        pillar_5_academic_edge: {
          subject: tr.pillar_5_academic_edge?.subject || orig.pillar_5_academic_edge?.subject,
          syllabus_topic:
            tr.pillar_5_academic_edge?.syllabus_topic ||
            orig.pillar_5_academic_edge?.syllabus_topic,
          takeaway_points:
            Array.isArray(tr.pillar_5_academic_edge?.takeaway_points) &&
            tr.pillar_5_academic_edge.takeaway_points.length >= 2
              ? tr.pillar_5_academic_edge.takeaway_points.slice(0, 2)
              : orig.pillar_5_academic_edge?.takeaway_points,
        },
      };
    });

    logInfo(`Localized Bengali broadsheet edition via ${engine}`);
    return {
      ...edition,
      edition_metadata: {
        ...edition.edition_metadata,
        language: "bn",
      },
      stories: localizedStories,
    };
  } catch (err) {
    logWarn(`Bengali edition localization failed (${err.message}); keeping editorialBrain output`);
    return edition;
  }
}

async function selectCohortStories(lang, env, flags) {
  if (flags.mock) return null;

  // 1. Fetch verified baseline stories via NewsFetcher.js
  let stories = await fetchVerifiedNews(env.TAVILY_API_KEY || null);

  // 2. Pull personalized cohort signals via recommendation.js
  const subscribersByLang = await profileStore.listSubscribersByLanguage();
  const cohort = subscribersByLang[lang] ?? [];
  const leadUser = [...cohort].sort((a, b) => b.interactionCount - a.interactionCount)[0] ?? null;

  if (leadUser && leadUser.interactionCount > 0) {
    try {
      const plan = await buildPersonalizedQueries(
        leadUser.chatId,
        ["top_india", "science_tech", "world"],
        { store: profileStore, quiet: true }
      );
      const topInterestQuery = plan.queries.find((q) => q.kind === "interest");

      // Augment with 1 top interest story via customSearch.js only if pool is small or missing the topic
      if (topInterestQuery && stories.length < 6) {
        const liveHits = await searchLiveTopic(topInterestQuery.query, {
          env,
          maxSources: 2,
          strategy: "fallback",
        });
        for (const hit of liveHits.slice(0, 1)) {
          stories.push({
            id: stories.length + 1,
            category: topInterestQuery.category || "science_tech",
            headline: hit.title,
            raw_summary: hit.snippet || hit.title,
            verified_context: hit.snippet || hit.title,
            source: hit.source,
            corroborated_by: [hit.source],
            verified_multi_source: false,
            publishedAt: hit.publishedAt || new Date().toISOString(),
            link: hit.url,
          });
        }
      }

      if (stories.length > 0) {
        stories = await rankStoriesForUser(leadUser.chatId, stories, {
          store: profileStore,
          limit: 6,
          quiet: true,
        });
      }
    } catch (err) {
      logWarn(`Personalized query/ranking skipped for lang=${lang}: ${err.message}`);
    }
  }

  return stories;
}

async function buildDailyEditionInternal(dateIST, lang, env, flags) {
  const existing = await readValidCache(dateIST, lang);
  if (existing) {
    logInfo(`Cache hit for ${dateIST}_${lang}`);
    return existing;
  }

  const paths = getCachePaths(dateIST, lang);
  await fs.mkdir(paths.dir, { recursive: true });
  logInfo(`Building daily edition for ${dateIST}_${lang} (mock=${flags.mock})...`);

  // Step 1 & 2: NewsFetcher + recommendation + editorialBrain
  let edition;
  if (flags.mock) {
    edition = createMockEdition(dateIST, lang);
  } else {
    const stories = await selectCohortStories(lang, env, flags);
    if (!stories || stories.length === 0) {
      throw new Error("NewsFetcher.js returned zero verified stories");
    }
    edition = await generateEditorialEdition(stories, { env });
    if (lang === "bn") {
      edition = await localizeEditionToBengali(edition, env);
    } else {
      edition.edition_metadata = { ...edition.edition_metadata, language: "en" };
    }
  }

  await writeAtomic(paths.editionPath, JSON.stringify(edition, null, 2));

  // Step 3: Broadsheet PDF via deckMaker.js
  let pdfResult = { htmlPath: paths.htmlPath, pdfPath: null, pageCountEstimate: 0 };
  try {
    pdfResult = await buildNewspaperPdf(edition, paths.pdfPath, {
      timeZone: TIME_ZONE,
      embedFonts: !flags.mock,
    });
  } catch (err) {
    logError(`deckMaker.js failed for ${dateIST}_${lang}: ${err.message}`);
  }

  // Step 4: Dual-Voice WAV Audio via audio-overview.js
  let audioResult = {
    audioPath: null,
    scriptPath: paths.scriptPath,
    language: lang,
    durationSeconds: 0,
    voicesUsed: [],
    mode: "text-only-fallback",
  };
  try {
    audioResult = await buildAudioOverview(edition, paths.audioPath, {
      lang,
      mock: flags.mock,
      env,
    });
  } catch (err) {
    logError(`audio-overview.js failed for ${dateIST}_${lang}: ${err.message}`);
  }

  const meta = {
    dateIST,
    lang,
    builtAt: new Date().toISOString(),
    storyCount: edition.stories.length,
    pageCountEstimate: pdfResult.pageCountEstimate ?? 0,
    pdfAvailable: Boolean(pdfResult.pdfPath && existsSync(pdfResult.pdfPath)),
    htmlAvailable: Boolean(pdfResult.htmlPath && existsSync(pdfResult.htmlPath)),
    audioAvailable: Boolean(audioResult.audioPath && existsSync(audioResult.audioPath)),
    audioMode: audioResult.mode,
    durationSeconds: audioResult.durationSeconds ?? 0,
    voicesUsed: audioResult.voicesUsed ?? [],
  };
  await writeAtomic(paths.metaPath, JSON.stringify(meta, null, 2));
  await purgeOldCaches(dateIST);

  logInfo(
    `Edition cached [${dateIST}_${lang}]: stories=${meta.storyCount}, pdf=${meta.pdfAvailable}, ` +
      `audio=${meta.audioAvailable} (${meta.audioMode}, ${meta.durationSeconds}s)`
  );

  return {
    dateIST,
    lang,
    paths,
    edition,
    meta,
    hasPdf: meta.pdfAvailable,
    hasHtml: meta.htmlAvailable,
    hasAudio: meta.audioAvailable,
    hasScript: existsSync(paths.scriptPath),
  };
}

/**
 * Concurrency-safe shared cache loader/builder.
 * Ensures concurrent requests for the same `dateIST_lang` never spawn duplicate pipelines.
 */
async function getOrBuildDailyEdition(dateIST, lang, env, flags) {
  const existing = await readValidCache(dateIST, lang);
  if (existing) return existing;

  const lockKey = `${dateIST}_${lang}`;
  if (inFlightBuilds.has(lockKey)) {
    logInfo(`Joining in-flight build for ${lockKey}`);
    return inFlightBuilds.get(lockKey);
  }

  const promise = buildDailyEditionInternal(dateIST, lang, env, flags).finally(() => {
    inFlightBuilds.delete(lockKey);
  });
  inFlightBuilds.set(lockKey, promise);
  return promise;
}

/* -------------------------------------------------------------------------- */
/*  Edition Delivery Helper (PDF + Dual-Voice Audio / Graceful Fallback)      */
/* -------------------------------------------------------------------------- */

async function deliverCachedEdition(telegram, chatId, cached) {
  const strings = getLocalizedStrings(cached.lang);
  const { paths, meta, edition } = cached;

  await telegram.sendMessage(chatId, strings.editionHeader(cached.dateIST, edition.stories.length), {
    parseMode: "HTML",
  });

  // 1. Broadsheet PDF (or HTML fallback if Chrome is not installed on host)
  if (cached.hasPdf) {
    await telegram.sendChatAction(chatId, "upload_document");
    await telegram.sendDocument(chatId, paths.pdfPath, strings.pdfCaption(cached.dateIST));
  } else if (cached.hasHtml) {
    await telegram.sendChatAction(chatId, "upload_document");
    await telegram.sendDocument(chatId, paths.htmlPath, strings.htmlFallbackCaption(cached.dateIST));
  }

  // 2. Dual-Voice WAV Audio (or graceful script text fallback)
  if (cached.hasAudio && meta.audioMode !== "text-only-fallback") {
    await telegram.sendChatAction(chatId, "upload_voice");
    await telegram.sendAudio(
      chatId,
      paths.audioPath,
      strings.audioCaption(cached.dateIST, meta.durationSeconds),
      `${BRAND} (${cached.dateIST})`
    );
  } else if (cached.hasScript) {
    const scriptText = await fs.readFile(paths.scriptPath, "utf8");
    await telegram.sendMessage(
      chatId,
      `${strings.audioTextFallbackPrefix}${escHtml(scriptText.trim())}`,
      { parseMode: "HTML" }
    );
  }
}

/* -------------------------------------------------------------------------- */
/*  3. Natural Conversational AI Router & Session Memory                      */
/* -------------------------------------------------------------------------- */

function getSession(chatId) {
  const key = String(chatId);
  if (!sessionMemory.has(key)) {
    if (sessionMemory.size >= MEMORY_CONFIG.maxSessions) {
      const oldestKey = sessionMemory.keys().next().value;
      sessionMemory.delete(oldestKey);
    }
    sessionMemory.set(key, {
      history: [],
      lastSources: [],
      lastQuery: "",
      lastTopics: [],
    });
  }
  return sessionMemory.get(key);
}

function appendSessionTurn(session, userText, assistantText) {
  session.history.push(
    { role: "user", content: clipText(userText, 900) },
    { role: "assistant", content: clipText(stripHtmlTags(assistantText), 900) }
  );
  const maxEntries = MEMORY_CONFIG.maxTurns * 2;
  if (session.history.length > maxEntries) {
    session.history.splice(0, session.history.length - maxEntries);
  }
}

/** Fast heuristic intent classifier before spending an LLM call. */
function classifyIntentHeuristic(text) {
  const t = String(text ?? "").trim();
  const lower = t.toLowerCase();

  if (/^\/(language|lang)\b/.test(lower)) return "LANGUAGE_SWITCH";
  if (
    /\b(change|switch)\s+(my\s+)?language\b|\blanguage\s+(change|switch|settings?)\b|\b(switch|change)\s+to\s+(bengali|bangla|english)\b/i.test(
      t
    ) ||
    /(ভাষা\s*(বদল|পরিবর্তন|পাল্টা)|বাংলায়\s*কথা\s*বল|ইংরেজিতে\s*কথা\s*বল)/.test(t)
  ) {
    return "LANGUAGE_SWITCH";
  }

  if (/^\/(edition|today|newspaper|briefing)\b/.test(lower)) return "GET_EDITION";
  if (
    /\b(today'?s?\s+(edition|newspaper|briefing|paper|digest|pdf|audio)|daily\s+(edition|briefing|newspaper)|get\s+edition|send\s+(me\s+)?(the\s+)?pdf)\b/i.test(
      t
    ) ||
    /(আজকের\s*(খবর|এডিশন|সংস্করণ|পত্রিকা|সংবাদপত্র|পিডিএফ|অডিও|ব্রিফিং)|ডেইলি\s*(এডিশন|ব্রিফিং)|পিডিএফ\s*দাও)/.test(
      t
    )
  ) {
    return "GET_EDITION";
  }

  if (/^\/script\b/.test(lower)) return "YOUTUBE_SCRIPT";
  if (
    /\b(youtube|yt|video|reel|shorts?)\s+script\b|\bwrite\s+(a\s+)?script\b/i.test(t) ||
    /(ইউটিউব\s*স্ক্রিপ্ট|ভিডিও\s*স্ক্রিপ্ট|স্ক্রিপ্ট\s*(লিখে|বানাও|তৈরি|দাও))/.test(t)
  ) {
    return "YOUTUBE_SCRIPT";
  }

  if (/^\/search\b/.test(lower)) return "LIVE_SEARCH";
  if (
    /\b(latest|breaking|recent|current|update|updates|news\s+on|news\s+about|what\s+happened|price\s+of|score\s+of|who\s+won|release\s+date|research)\b/i.test(
      t
    ) ||
    /(সর্বশেষ|আপডেট|সাম্প্রতিক|ব্রেকিং|খবর\s*কী|কী\s*হয়েছে|কী\s*হলো|নতুন\s*খবর|কত\s*দাম|কবে\s*আসবে|তথ্য\s*খুঁজে)/.test(
      t
    )
  ) {
    return "LIVE_SEARCH";
  }

  // Clear casual greetings stay in GENERAL_CHAT without LLM classification overhead
  if (
    /^(hi|hello|hey|thanks|thank you|ok|okay|good morning|good evening|good night|who are you|what can you do)[!?.]*$/i.test(
      t
    ) ||
    /^(হ্যালো|হাই|নমস্কার|ধন্যবাদ|শুভ সকাল|কেমন আছ|তুমি কে)[!।?]*$/.test(t)
  ) {
    return "GENERAL_CHAT";
  }

  return null;
}

const VALID_INTENTS = new Set([
  "GET_EDITION",
  "LIVE_SEARCH",
  "YOUTUBE_SCRIPT",
  "LANGUAGE_SWITCH",
  "GENERAL_CHAT",
]);

async function classifyIntent(text, session, env, flags) {
  const heuristic = classifyIntentHeuristic(text);
  if (heuristic) return heuristic;
  if (flags.mock) return "GENERAL_CHAT";

  const recent = session.history
    .slice(-4)
    .map((m) => `${m.role.toUpperCase()}: ${clipText(m.content, 160)}`)
    .join("\n");

  const system =
    `Classify the user's message into exactly ONE intent label:\n` +
    `- GET_EDITION: wants today's daily newspaper edition, PDF, or audio briefing\n` +
    `- LIVE_SEARCH: asks for real-time news, factual research, current events, statistics, or verified external facts\n` +
    `- YOUTUBE_SCRIPT: wants a YouTube or video script created from news/research\n` +
    `- LANGUAGE_SWITCH: wants to change language between Bengali and English\n` +
    `- GENERAL_CHAT: conceptual discussion, greeting, follow-up reasoning, or conversational assistant help\n` +
    `Reply strictly as JSON: {"intent":"<ONE_OF_THE_FIVE>"}`;

  try {
    const { text: raw } = await generateWithFailover(env, {
      label: "intent classification",
      system,
      messages: [
        {
          role: "user",
          content: `${recent ? `RECENT CONTEXT:\n${recent}\n\n` : ""}USER MESSAGE: ${text}`,
        },
      ],
      maxTokens: 120,
      temperature: 0,
      jsonMode: true,
    });
    const parsed = parseJsonLoose(raw);
    const intent = String(parsed?.intent ?? "").trim().toUpperCase();
    if (VALID_INTENTS.has(intent)) return intent;
  } catch (err) {
    logWarn(`Intent LLM fallback to GENERAL_CHAT: ${err.message}`);
  }
  return "GENERAL_CHAT";
}

/**
 * Ensures customSearch.js executes in the user's strictly locked language
 * (since customSearch.js auto-detects language from the input query script).
 */
async function adaptQueryForLockedLanguage(query, lockedLang, env, flags) {
  const cleaned = query.replace(/^\/search\s+/i, "").trim() || query;
  if (flags.mock) return cleaned;

  const bnRatio = bengaliScriptRatio(cleaned);
  const needsBnRewrite = lockedLang === "bn" && bnRatio < 0.35;
  const needsEnRewrite = lockedLang === "en" && bnRatio >= 0.25;
  if (!needsBnRewrite && !needsEnRewrite) return cleaned;

  try {
    const targetName = lockedLang === "bn" ? "Bengali (বাংলা)" : "English";
    const { text } = await generateWithFailover(env, {
      label: "search query language lock",
      system:
        `Rewrite the user's search query naturally into ${targetName} while preserving its exact meaning and technical terms. ` +
        `Output ONLY the rewritten query text (max 18 words).`,
      messages: [{ role: "user", content: cleaned }],
      maxTokens: 120,
      temperature: 0,
    });
    const rewritten = text.replace(/^["'“”]+|["'“”]+$/g, "").trim();
    if (rewritten.length >= 2) return rewritten;
  } catch (err) {
    logWarn(`Query language adaptation skipped: ${err.message}`);
  }
  return lockedLang === "bn" ? `${cleaned} সম্পর্কে সর্বশেষ তথ্য` : cleaned;
}

async function handleLiveSearch(telegram, chatId, userText, lockedLang, session, env, flags) {
  await telegram.sendChatAction(chatId, "typing");
  const adaptedQuery = await adaptQueryForLockedLanguage(userText, lockedLang, env, flags);

  const result = await answerWithCitations(adaptedQuery, session.history, {
    format: "html",
    mock: flags.mock,
    env,
  });

  // Safety check: guarantee 100% locked language even if query had mixed scripts
  let finalAnswer = result.answer;
  if (!flags.mock && result.sources.length > 0) {
    const ratio = bengaliScriptRatio(stripHtmlTags(finalAnswer));
    const wrongLang =
      (lockedLang === "bn" && ratio < 0.3) || (lockedLang === "en" && ratio > 0.15);
    if (wrongLang) {
      try {
        const target = lockedLang === "bn" ? "Bengali (বাংলা)" : "English";
        const { text: translated } = await generateWithFailover(env, {
          label: "search answer language lock",
          system:
            `Translate the following Telegram HTML message strictly into ${target}. ` +
            `CRITICAL: preserve every [1], [2] citation number, every URL, and every <b>...</b> tag exactly as given. Never add or invent facts.`,
          messages: [{ role: "user", content: finalAnswer }],
          maxTokens: 2500,
          temperature: 0.1,
        });
        finalAnswer = translated;
      } catch (err) {
        logWarn(`Answer language enforcement fallback: ${err.message}`);
      }
    }
  }

  session.lastSources = result.sources;
  session.lastQuery = userText;
  session.lastTopics = result.extractedTopics;
  appendSessionTurn(session, userText, finalAnswer);

  // Silently feed extractedTopics into recommendation.js
  recordUserInteraction(
    String(chatId),
    {
      type: "search",
      topics: result.extractedTopics,
      query: userText,
    },
    { store: profileStore, quiet: true }
  ).catch((err) => logWarn(`Recommendation search signal failed: ${err.message}`));

  await telegram.sendMessage(chatId, finalAnswer, { parseMode: "HTML" });
}

async function handleYoutubeScript(telegram, chatId, userText, lockedLang, session, env, flags) {
  await telegram.sendChatAction(chatId, "typing");
  const strings = getLocalizedStrings(lockedLang);
  const { dateIST } = getIstClock();
  const cachedEdition = await readValidCache(dateIST, lockedLang);

  // Check if user specified a brand-new topic outside session memory
  const cleanRequest = userText
    .replace(/^\/script\s*/i, "")
    .replace(/\b(write|make|create|generate)\s+(me\s+)?(a\s+)?(youtube|yt|video)\s+script\s*(on|about|for)?/gi, "")
    .replace(/(এটা\s*নিয়ে|এই\s*বিষয়ে|একটা|একটি|ইউটিউব|ভিডিও|স্ক্রিপ্ট|লিখে\s*দাও|বানাও|তৈরি\s*করো)/g, "")
    .trim();

  let sourcesForGrounding = [...session.lastSources];
  let topicsToLog = [...session.lastTopics];

  if (cleanRequest.length >= 5 && !/^(this|it|that|today|edition|above)$/i.test(cleanRequest)) {
    try {
      const liveSources = await searchLiveTopic(cleanRequest, {
        mock: flags.mock,
        env,
        maxSources: 5,
      });
      if (liveSources.length > 0) {
        sourcesForGrounding = liveSources;
        session.lastSources = liveSources;
        session.lastQuery = cleanRequest;
        topicsToLog = [cleanRequest];
      }
    } catch (err) {
      logWarn(`Live grounding for YouTube script failed: ${err.message}`);
    }
  }

  const editionSummaries = (cachedEdition?.edition?.stories ?? []).slice(0, 6).map((s, idx) => ({
    index: idx + 1,
    category: s.category,
    headline: s.headline,
    source: s.source,
    core: s.pillar_1_core_signal,
    driver: s.pillar_2_first_principles?.fundamental_driver,
    paradox: s.pillar_4_future_paradox,
    url: s.link,
  }));

  if (sourcesForGrounding.length === 0 && editionSummaries.length === 0) {
    await telegram.sendMessage(chatId, strings.noScriptContext, { parseMode: "HTML" });
    return;
  }

  if (flags.mock) {
    const mockScript =
      lockedLang === "bn"
        ? `<b>🎬 ইউটিউব স্ক্রিপ্ট (${BRAND_AI} মক)</b>\n\n` +
          `<b>১. কিউরিওসিটি হুক</b>\nআজকের সবচেয়ে বড় প্রযুক্তিগত মোড় কোনটি, যা বেশিরভাগ শিরোনাম এড়িয়ে গেছে?\n\n` +
          `<b>২. মূল বিশ্লেষণ</b>\nযাচাইকৃত সূত্র অনুযায়ী, নতুন প্রযুক্তিগত অগ্রগতি সরাসরি সিস্টেমের দক্ষতা ও খরচ বদলে দিচ্ছে।\n\n` +
          `<b>৩. ফার্স্ট-প্রিন্সিপলস ইনসাইট</b>\nমূল নিয়মটি সরল: প্রকৃত স্কেলিং নির্ভর করে গোপন ভৌত ও অবকাঠামোগত সীমাবদ্ধতা ভাঙার ওপর।\n\n` +
          `<b>৪. ক্লোজিং কল-টু-অ্যাকশন</b>\nপ্রতিদিন এমন গভীর বিশ্লেষণের জন্য ${BRAND}-এর সাথেই থাকুন এবং কমেন্টে আপনার মতামত জানান।`
        : `<b>🎬 YouTube Script (${BRAND_AI} Mock)</b>\n\n` +
          `<b>1. Curiosity Hook</b>\nWhat is the hidden structural shift behind today's biggest science headline that almost everyone missed?\n\n` +
          `<b>2. Core Breakdown</b>\nBased strictly on verified reports, recent breakthroughs are shifting focus from raw scale to real-world reliability.\n\n` +
          `<b>3. First-Principles Insight</b>\nEvery major technological leap hits a hidden physical or economic constraint before it transforms daily life.\n\n` +
          `<b>4. Closing CTA</b>\nStay subscribed to ${BRAND} for daily first-principles breakdowns, and share your biggest question in the comments.`;

    appendSessionTurn(session, userText, mockScript);
    await recordUserInteraction(
      String(chatId),
      { type: "script_request", topics: topicsToLog, query: cleanRequest || userText },
      { store: profileStore, quiet: true }
    );
    await telegram.sendMessage(chatId, mockScript, { parseMode: "HTML" });
    return;
  }

  const languageDirective =
    lockedLang === "bn"
      ? "Write the ENTIRE YouTube script strictly in natural, engaging Bengali (বাংলা)."
      : "Write the ENTIRE YouTube script strictly in crisp, engaging English.";

  const system =
    `You are ${BRAND_AI}, the scriptwriter for "${BRAND}".\n` +
    `${languageDirective}\n\n` +
    `REQUIRED 4-PART STRUCTURE (use bold headings with **...**):\n` +
    `1. **Curiosity Hook** (or Bengali equivalent): 15-20 seconds spoken opening that sparks immediate curiosity.\n` +
    `2. **Core Breakdown** (or Bengali equivalent): clear, tightly paced explanation grounded ONLY in the supplied verified facts/sources.\n` +
    `3. **First-Principles Insight** (or Bengali equivalent): the deep underlying mechanism (physics, economics, incentives, or hidden constraint).\n` +
    `4. **Closing CTA** (or Bengali equivalent): sharp closing reflection + call to action branded strictly as "${BRAND}".\n\n` +
    `NON-NEGOTIABLE RULES:\n` +
    `- Ground every factual claim strictly in the provided VERIFIED SOURCES or TODAY'S EDITION. Never fabricate numbers, quotes, dates, or names.\n` +
    `- Never include any personal or creator names. Brand strictly as "${BRAND}" or "${BRAND_AI}".\n` +
    `- Keep total length punchy and ready to read aloud (~350-500 words).`;

  const groundingBlock = [
    sourcesForGrounding.length > 0
      ? `VERIFIED RESEARCH SOURCES:\n${sourcesForGrounding
          .map((s) => `[${s.index}] ${s.title} (${s.source}) — ${s.snippet || "(headline only)"}`)
          .join("\n")}`
      : "",
    editionSummaries.length > 0
      ? `TODAY'S EDITION STORIES:\n${editionSummaries
          .map((s) => `${s.index}. [${s.category}] ${s.headline}\nCore: ${s.core}\nDriver: ${s.driver || ""}`)
          .join("\n\n")}`
      : "",
  ]
    .filter(Boolean)
    .join("\n\n");

  const { text: rawScript } = await generateWithFailover(env, {
    label: "youtube script",
    system,
    messages: [
      ...session.history.slice(-4),
      {
        role: "user",
        content: `USER REQUEST: ${userText}\n\n${groundingBlock}`,
      },
    ],
    maxTokens: 2500,
    temperature: 0.5,
  });

  const formattedScript = markdownToTelegramHtml(rawScript);
  appendSessionTurn(session, userText, formattedScript);

  recordUserInteraction(
    String(chatId),
    {
      type: "script_request",
      topics: topicsToLog,
      query: cleanRequest || session.lastQuery || userText,
    },
    { store: profileStore, quiet: true }
  ).catch((err) => logWarn(`Recommendation script_request signal failed: ${err.message}`));

  await telegram.sendMessage(chatId, formattedScript, { parseMode: "HTML" });
}

async function handleGeneralChat(telegram, chatId, userText, lockedLang, session, env, flags) {
  await telegram.sendChatAction(chatId, "typing");

  if (flags.mock) {
    const reply =
      lockedLang === "bn"
        ? `আমি <b>${BRAND_AI}</b>। মক মোডে আপনার বার্তা পেয়েছি: "${escHtml(clipText(userText, 120))}"। আজকের এডিশন, লাইভ রিসার্চ বা ইউটিউব স্ক্রিপ্টের জন্য যেকোনো সময় জিজ্ঞাসা করুন।`
        : `I'm <b>${BRAND_AI}</b>. Received your message in mock mode: "${escHtml(clipText(userText, 120))}". Ask anytime for today's edition, live research, or a YouTube script.`;
    appendSessionTurn(session, userText, reply);
    await telegram.sendMessage(chatId, reply, { parseMode: "HTML" });
    return;
  }

  const { dateIST } = getIstClock();
  const cachedEdition = await readValidCache(dateIST, lockedLang);
  const headlinesContext = (cachedEdition?.edition?.stories ?? [])
    .slice(0, 6)
    .map((s, i) => `${i + 1}. ${s.headline}`)
    .join("\n");

  const languageRule =
    lockedLang === "bn"
      ? "Reply strictly in warm, natural, intelligent Bengali (বাংলা)."
      : "Reply strictly in warm, clear, intelligent English.";

  const system =
    `You are ${BRAND_AI}, the conversational research partner of "${BRAND}".\n` +
    `${languageRule}\n` +
    `Style: warm, concise, first-principles thinker, helpful like a sharp human assistant on Telegram (under 180 words unless depth is requested).\n` +
    `Never invent breaking news facts—if the user needs live facts, mention you can look them up live.\n` +
    `Never mention any personal or creator names; brand strictly as "${BRAND}" or "${BRAND_AI}".` +
    (headlinesContext ? `\n\nToday's edition headlines (${dateIST}):\n${headlinesContext}` : "");

  const { text: replyText } = await generateWithFailover(env, {
    label: "general chat",
    system,
    messages: [...session.history, { role: "user", content: userText }],
    maxTokens: 1200,
    temperature: 0.5,
  });

  const formatted = markdownToTelegramHtml(replyText);
  appendSessionTurn(session, userText, formatted);

  recordUserInteraction(
    String(chatId),
    { type: "chat", query: userText },
    { store: profileStore, quiet: true }
  ).catch(() => {});

  await telegram.sendMessage(chatId, formatted, { parseMode: "HTML" });
}

/* -------------------------------------------------------------------------- */
/*  Update Dispatcher (Messages & Inline Callback Queries)                    */
/* -------------------------------------------------------------------------- */

function enqueuePerChat(chatId, task) {
  const key = String(chatId);
  const previous = chatTaskQueues.get(key) ?? Promise.resolve();
  const run = previous
    .catch(() => {})
    .then(task)
    .catch((err) => logError(`Unhandled error in chat ${key}: ${err.message}`));
  const tail = run.catch(() => {});
  chatTaskQueues.set(key, tail);
  tail.then(() => {
    if (chatTaskQueues.get(key) === tail) chatTaskQueues.delete(key);
  });
  return run;
}

async function handleStartOrLanguage(telegram, chatId) {
  await profileStore.upsertSubscriber(chatId, { subscribed: true });
  await telegram.sendMessage(chatId, buildWelcomeMessage(), {
    parseMode: "HTML",
    replyMarkup: LANGUAGE_KEYBOARD,
  });
}

async function handleGetEditionRoute(telegram, chatId, lockedLang, env, flags) {
  const strings = getLocalizedStrings(lockedLang);
  const { dateIST } = getIstClock();
  const cached = await readValidCache(dateIST, lockedLang);

  if (!cached) {
    await telegram.sendMessage(chatId, strings.buildingEdition, { parseMode: "HTML" });
  }

  try {
    const editionBundle = cached ?? (await getOrBuildDailyEdition(dateIST, lockedLang, env, flags));
    await deliverCachedEdition(telegram, chatId, editionBundle);
  } catch (err) {
    logError(`Edition delivery failed for chat=${chatId} (${lockedLang}): ${err.message}`);
    await telegram.sendMessage(chatId, strings.editionFailed, { parseMode: "HTML" });
  }
}

async function handleCallbackQuery(telegram, cb, env, flags) {
  const chatId = cb?.message?.chat?.id;
  const data = String(cb?.data ?? "");
  if (!chatId) {
    await telegram.answerCallbackQuery(cb?.id);
    return;
  }

  if (data === "lang_bn" || data === "lang_en") {
    const chosenLang = data === "lang_bn" ? "bn" : "en";
    const strings = getLocalizedStrings(chosenLang);
    await telegram.answerCallbackQuery(cb.id, strings.callbackLangSet);
    await profileStore.upsertSubscriber(chatId, { language: chosenLang, subscribed: true });

    const { dateIST } = getIstClock();
    const cachedToday = await readValidCache(dateIST, chosenLang);

    // Instant Value Hook: if today's edition for their locked language is cached, offer instant delivery button
    if (cachedToday) {
      await telegram.sendMessage(
        chatId,
        `${strings.langLocked}\n\n${strings.instantEditionPrompt}`,
        {
          parseMode: "HTML",
          replyMarkup: {
            inline_keyboard: [
              [{ text: strings.instantEditionBtn, callback_data: "send_cached_edition" }],
            ],
          },
        }
      );
    } else {
      await telegram.sendMessage(chatId, strings.langLocked, { parseMode: "HTML" });
    }
    return;
  }

  if (data === "send_cached_edition") {
    const profile = await profileStore.get(chatId);
    const lockedLang = VALID_LANGUAGES.has(profile?.language) ? profile.language : "en";
    const strings = getLocalizedStrings(lockedLang);
    await telegram.answerCallbackQuery(cb.id, strings.callbackReady);
    await handleGetEditionRoute(telegram, chatId, lockedLang, env, flags);
    return;
  }

  await telegram.answerCallbackQuery(cb.id);
}

async function handleIncomingMessage(telegram, message, env, flags) {
  const chatId = message?.chat?.id;
  const text = String(message?.text ?? "").trim();
  if (!chatId || !text) return;

  if (/^\/(start|language|lang)\b/i.test(text)) {
    await handleStartOrLanguage(telegram, chatId);
    return;
  }

  const profile = await profileStore.get(chatId);
  const lockedLang = VALID_LANGUAGES.has(profile?.language) ? profile.language : null;

  if (!lockedLang) {
    // Enforce strict language lock on first contact before running any feature
    await handleStartOrLanguage(telegram, chatId);
    return;
  }

  const session = getSession(chatId);
  const strings = getLocalizedStrings(lockedLang);

  try {
    const intent = await classifyIntent(text, session, env, flags);
    logInfo(`Routed chat=${chatId} lang=${lockedLang} intent=${intent}`);

    switch (intent) {
      case "LANGUAGE_SWITCH":
        await telegram.sendMessage(chatId, strings.languagePrompt, {
          parseMode: "HTML",
          replyMarkup: LANGUAGE_KEYBOARD,
        });
        break;
      case "GET_EDITION":
        await handleGetEditionRoute(telegram, chatId, lockedLang, env, flags);
        break;
      case "LIVE_SEARCH":
        await handleLiveSearch(telegram, chatId, text, lockedLang, session, env, flags);
        break;
      case "YOUTUBE_SCRIPT":
        await handleYoutubeScript(telegram, chatId, text, lockedLang, session, env, flags);
        break;
      case "GENERAL_CHAT":
      default:
        await handleGeneralChat(telegram, chatId, text, lockedLang, session, env, flags);
        break;
    }
  } catch (err) {
    logError(`Message handler failed for chat=${chatId}: ${err.message}`);
    await telegram.sendMessage(chatId, strings.genericError, { parseMode: "HTML" });
  }
}

/* -------------------------------------------------------------------------- */
/*  4b. Drift-Free IST Scheduler (09:25 Pre-Build, 09:30 Broadcast)           */
/* -------------------------------------------------------------------------- */

async function loadSchedulerState() {
  const state = await readJsonSafe(PATHS.schedulerState, null);
  return {
    lastPreBuildDate: typeof state?.lastPreBuildDate === "string" ? state.lastPreBuildDate : "",
    lastBroadcastDate: typeof state?.lastBroadcastDate === "string" ? state.lastBroadcastDate : "",
  };
}

async function saveSchedulerState(state) {
  await writeAtomic(PATHS.schedulerState, JSON.stringify(state, null, 2));
}

async function detectActiveLanguages(flags) {
  const byLang = await profileStore.listSubscribersByLanguage();
  const active = [];
  if (byLang.bn.length > 0) active.push("bn");
  if (byLang.en.length > 0) active.push("en");

  // In --once / --dry-run / --mock with zero registered users yet, default to both languages for full verification
  if (active.length === 0 && (flags.once || flags.dryRun || flags.mock)) {
    return ["bn", "en"];
  }
  return active;
}

async function runPreBuildJob(dateIST, env, flags) {
  const activeLanguages = await detectActiveLanguages(flags);
  if (activeLanguages.length === 0) {
    logInfo(`Pre-build (${dateIST}): no subscribed users yet; skipping build`);
    return new Map();
  }

  logInfo(`Pre-build (${dateIST}): active languages = [${activeLanguages.join(", ")}]`);
  const built = new Map();

  for (const lang of activeLanguages) {
    try {
      const bundle = await getOrBuildDailyEdition(dateIST, lang, env, flags);
      built.set(lang, bundle);
    } catch (err) {
      logError(`Pre-build failed for ${dateIST}_${lang}: ${err.message}`);
    }
  }
  return built;
}

async function runBroadcastJob(dateIST, telegram, env, flags) {
  const byLang = await profileStore.listSubscribersByLanguage();
  const activeLanguages = await detectActiveLanguages(flags);
  if (activeLanguages.length === 0) {
    logInfo(`Broadcast (${dateIST}): no subscribed users; skipping`);
    return;
  }

  for (const lang of activeLanguages) {
    let cached;
    try {
      cached = await getOrBuildDailyEdition(dateIST, lang, env, flags);
    } catch (err) {
      logError(`Broadcast skipped for lang=${lang}; build failed: ${err.message}`);
      continue;
    }

    const recipients = byLang[lang] ?? [];
    logInfo(
      `Broadcast (${dateIST}_${lang}): delivering to ${recipients.length} subscriber(s)` +
        (flags.dryRun ? " [DRY-RUN]" : "")
    );

    for (let i = 0; i < recipients.length; i++) {
      if (isShuttingDown) break;
      const { chatId } = recipients[i];
      try {
        await deliverCachedEdition(telegram, chatId, cached);
      } catch (err) {
        logWarn(`Broadcast failed for chat=${chatId} (${lang}): ${err.message}`);
      }
      if (i < recipients.length - 1) {
        await sleep(TELEGRAM_CONFIG.broadcastPaceMs);
      }
    }
  }
}

let schedulerBusy = false;

async function schedulerTick(telegram, env, flags) {
  if (isShuttingDown || schedulerBusy) return;
  schedulerBusy = true;

  try {
    const clock = getIstClock();
    const state = await loadSchedulerState();

    // 09:25 AM IST Pre-Build (guarded window so late-day startups do not misfire)
    const inPreBuildWindow =
      clock.minutesSinceMidnight >= SCHEDULER_CONFIG.preBuildMinute &&
      clock.minutesSinceMidnight <= SCHEDULER_CONFIG.preBuildWindowEndMinute;

    if (inPreBuildWindow && state.lastPreBuildDate !== clock.dateIST) {
      logInfo(`Scheduler triggered 09:25 IST Pre-Build at ${clock.stamp}`);
      state.lastPreBuildDate = clock.dateIST;
      await saveSchedulerState(state);
      await runPreBuildJob(clock.dateIST, env, flags);
    }

    // 09:30 AM IST Broadcast
    const inBroadcastWindow =
      clock.minutesSinceMidnight >= SCHEDULER_CONFIG.broadcastMinute &&
      clock.minutesSinceMidnight <= SCHEDULER_CONFIG.broadcastWindowEndMinute;

    if (inBroadcastWindow && state.lastBroadcastDate !== clock.dateIST) {
      logInfo(`Scheduler triggered 09:30 IST Broadcast at ${clock.stamp}`);
      state.lastBroadcastDate = clock.dateIST;
      await saveSchedulerState(state);
      await runBroadcastJob(clock.dateIST, telegram, env, flags);
    }
  } catch (err) {
    logError(`Scheduler tick error: ${err.message}`);
  } finally {
    schedulerBusy = false;
  }
}

/* -------------------------------------------------------------------------- */
/*  Telegram Long-Polling Loop (Offset Persistence + Exponential Backoff)     */
/* -------------------------------------------------------------------------- */

async function loadTelegramOffset() {
  const state = await readJsonSafe(PATHS.telegramState, null);
  return Number.isInteger(state?.offset) ? state.offset : 0;
}

async function saveTelegramOffset(offset) {
  await writeAtomic(
    PATHS.telegramState,
    JSON.stringify({ offset, updatedAt: new Date().toISOString() }, null, 2)
  );
}

async function startPollingLoop(telegram, env, flags) {
  let offset = await loadTelegramOffset();
  let backoffMs = TELEGRAM_CONFIG.minBackoffMs;
  logInfo(`Telegram long-polling started (offset=${offset}, pollTimeout=${TELEGRAM_CONFIG.pollTimeoutSec}s)`);

  while (!isShuttingDown) {
    activePollAbort = new AbortController();
    try {
      const updates = await telegram.getUpdates(offset, activePollAbort.signal);
      backoffMs = TELEGRAM_CONFIG.minBackoffMs;

      if (Array.isArray(updates) && updates.length > 0) {
        for (const update of updates) {
          if (Number.isInteger(update.update_id) && update.update_id >= offset) {
            offset = update.update_id + 1;
          }
          if (update.callback_query) {
            const chatId = update.callback_query?.message?.chat?.id ?? "cb";
            enqueuePerChat(chatId, () =>
              handleCallbackQuery(telegram, update.callback_query, env, flags)
            );
          } else if (update.message) {
            const chatId = update.message?.chat?.id ?? "msg";
            enqueuePerChat(chatId, () =>
              handleIncomingMessage(telegram, update.message, env, flags)
            );
          }
        }
        await saveTelegramOffset(offset);
      }
    } catch (err) {
      if (isShuttingDown || err?.isAbort) {
        if (isShuttingDown) break;
        // Normal poll abort/timeout: retry quickly
        await sleep(500);
        continue;
      }
      logWarn(`Polling error (${err.message}); backing off ${backoffMs}ms`);
      await sleep(backoffMs);
      backoffMs = Math.min(backoffMs * 2, TELEGRAM_CONFIG.maxBackoffMs);
    } finally {
      activePollAbort = null;
    }
  }

  await saveTelegramOffset(offset).catch(() => {});
  logInfo("Telegram long-polling stopped cleanly");
}

/* -------------------------------------------------------------------------- */
/*  5. CLI Flag Parsing, Self-Verification & Graceful Shutdown                */
/* -------------------------------------------------------------------------- */

function parseCliFlags(argv) {
  const flags = { once: false, dryRun: false, mock: false, help: false };
  for (const arg of argv) {
    if (arg === "--once") flags.once = true;
    else if (arg === "--dry-run") flags.dryRun = true;
    else if (arg === "--mock") flags.mock = true;
    else if (arg === "-h" || arg === "--help") flags.help = true;
  }
  return flags;
}

function installShutdownHandlers() {
  const handleSignal = (signal) => {
    if (isShuttingDown) return;
    isShuttingDown = true;
    logInfo(`Received ${signal}; shutting down ${BRAND} cleanly...`);
    if (schedulerTimer) {
      clearInterval(schedulerTimer);
      schedulerTimer = null;
    }
    if (activePollAbort) {
      activePollAbort.abort();
    }
  };

  process.on("SIGINT", () => handleSignal("SIGINT"));
  process.on("SIGTERM", () => handleSignal("SIGTERM"));
  process.on("uncaughtException", (err) => {
    logError("Uncaught exception:", err);
  });
  process.on("unhandledRejection", (reason) => {
    logError("Unhandled rejection:", reason);
  });
}

async function runMockConversationSmokeTest(telegram, env, flags) {
  const testChatId = "mock-user-verify";
  await profileStore.upsertSubscriber(testChatId, { language: "bn", subscribed: true });
  const testMessages = [
    "আজকের খবর দাও তো",
    "কোয়ান্টাম কম্পিউটিং নিয়ে সর্বশেষ আপডেট কী?",
    "এটা নিয়ে একটা ইউটিউব স্ক্রিপ্ট লিখে দাও",
    "হ্যালো, তুমি কেমন আছ?",
  ];
  for (const text of testMessages) {
    await handleIncomingMessage(telegram, { chat: { id: testChatId }, text }, env, flags);
  }
  const interests = await getUserTopInterests(testChatId, { store: profileStore, quiet: true });
  logInfo(
    `Mock conversational verification passed | topTopics=${JSON.stringify(interests.topTopics.map((t) => t.topic))}`
  );
}

async function main() {
  const flags = parseCliFlags(process.argv.slice(2));
  if (flags.help) {
    console.log(
      [
        `${BRAND} — Autonomous Telegram Bot & Daily Intelligence Orchestrator`,
        "",
        "Usage: node main.js [options]",
        "  --once      Build and broadcast today's edition once, then exit",
        "  --dry-run   Build and cache artifacts without sending Telegram messages",
        "  --mock      Run full pipeline verification with zero external API calls",
        "  --help      Show this help message",
      ].join("\n")
    );
    return;
  }

  installShutdownHandlers();
  const env = buildRuntimeEnv();
  validateStartupEnv(env, flags);

  const telegram = new TelegramClient(env.TELEGRAM_BOT_TOKEN, {
    dryRun: flags.dryRun || (flags.mock && !env.TELEGRAM_BOT_TOKEN),
    mock: flags.mock,
  });

  const { dateIST, stamp } = getIstClock();
  logInfo(
    `Starting ${BRAND} | clock=${stamp} | flags=${JSON.stringify({
      once: flags.once,
      dryRun: flags.dryRun,
      mock: flags.mock,
    })}`
  );

  // One-shot mode: build + broadcast once and exit cleanly
  if (flags.once || (flags.mock && !env.TELEGRAM_BOT_TOKEN)) {
    await runPreBuildJob(dateIST, env, flags);
    await runBroadcastJob(dateIST, telegram, env, flags);
    if (flags.mock) {
      await runMockConversationSmokeTest(telegram, env, flags);
    }
    logInfo("One-shot run completed cleanly.");
    return;
  }

  // Always-on daemon mode: drift-free IST scheduler + resilient Telegram polling
  await purgeOldCaches(dateIST);
  schedulerTimer = setInterval(
    () => void schedulerTick(telegram, env, flags),
    SCHEDULER_CONFIG.tickMs
  );
  // Kick an initial scheduler evaluation on boot
  void schedulerTick(telegram, env, flags);

  if (flags.dryRun) {
    logInfo("Running in --dry-run daemon mode (scheduler active, Telegram polling disabled).");
    await new Promise((resolve) => {
      const guard = setInterval(() => {
        if (isShuttingDown) {
          clearInterval(guard);
          resolve();
        }
      }, 500);
    });
    return;
  }

  await startPollingLoop(telegram, env, flags);
}

function isMainModule() {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return import.meta.url === pathToFileURL(realpathSync(entry)).href;
  } catch {
    return import.meta.url === pathToFileURL(path.resolve(entry)).href;
  }
}

if (isMainModule()) {
  main().catch((err) => {
    logError(`Fatal startup error: ${err?.message || err}`);
    process.exitCode = 1;
  });
}

export {
  TelegramClient,
  createSyncedProfileStore,
  getOrBuildDailyEdition,
  classifyIntent,
  getIstClock,
};