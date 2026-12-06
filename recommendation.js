/**
 * recommendation.js
 * MARDI Digital Newspaper — Adaptive Feedback Loop (self-learning user interest engine)
 *
 * Learns what each reader cares about from their behaviour, then uses it to
 * personalise the next 9:30 AM IST edition without ever trapping them in a bubble.
 *
 *   recordUserInteraction   capture a signal (search, chat, script request, click, like, mute)
 *   getUserTopInterests     read the time-decayed interest profile
 *   buildPersonalizedQueries  daily search plan = editorial core + top learned interests + serendipity
 *   rankStoriesForUser      re-order candidate stories by interest overlap, dropping muted topics
 *
 * Design
 *   - Scores decay exponentially: effective = score * exp(-lambda * daysElapsed), evaluated
 *     lazily on every read and write (default half-life 14 days). Dead entries are pruned.
 *   - All scoring lives in pure, deterministic functions (see `core`): same profile + same
 *     `now` => same output. Randomness (the serendipity pick) is seeded by userId + IST date.
 *   - Persistence is pluggable. Default: one local JSON file written atomically
 *     (temp file + fsync + rename, guarded by an in-process queue and a lock file), so a crash
 *     can never leave a half-written profile. For Cloudflare Workers or tests pass
 *     `options.store`: createMemoryStore(), or any object { get(userId), update(userId, fn) }
 *     backed by KV / D1 / Durable Objects.
 *   - Zero npm dependencies; Node-only modules are imported lazily, so the file also loads on Workers.
 *
 * Typical daily flow
 *   // during the day (bot / customSearch.js)
 *   const { extractedTopics } = await answerWithCitations(query, history);
 *   await recordUserInteraction(userId, { type: "search", topics: extractedTopics, query });
 *   // at 09:30 IST (cron)
 *   const plan = await buildPersonalizedQueries(userId);      // plan.queries -> NewsFetcher / customSearch
 *   const ranked = await rankStoriesForUser(userId, stories, { limit: 6 });  // -> editorialBrain
 *
 * CLI
 *   node recommendation.js --demo                    simulated multi-day journey (memory only)
 *   node recommendation.js <userId> [--queries] [--json] [--profile ./user_profiles.json]
 */

const LOG_PREFIX = "[recommendation]";
const DAY_MS = 86400000;
const IST_OFFSET_MS = 330 * 60000;
const DEFAULT_PROFILE_PATH = "./user_profiles.json";
const DB_VERSION = 1;
const LOCK_STALE_MS = 15000;
const LOCK_TIMEOUT_MS = 8000;

// Node-only modules are imported lazily through variables so Workers bundlers never see them.
const NODE_FS = "node:fs/promises";
const NODE_PATH = "node:path";
const NODE_URL = "node:url";

/** Signal strength per interaction type. Overridable with options.weights. */
export const EVENT_WEIGHTS = Object.freeze({
  explicit_like: 5.0,
  script_request: 3.5,
  search: 2.5,
  story_click: 1.5,
  chat: 1.0,
  explicit_mute: -10.0,
});

const DEFAULT_CONFIG = Object.freeze({
  halfLifeDays: 14, // lambda = ln(2) / halfLife
  secondaryTopicFactor: 0.6, // topics[1..] of one event get 60% of the primary boost
  categoryShare: 0.5, // category receives 50% of the event weight
  maxScore: 25, // soft ceiling so spamming one topic cannot dominate forever
  minScore: -20,
  pruneBelow: 0.05, // |effective score| under this is dead weight
  maxTopics: 200,
  maxTopicsPerEvent: 8,
  userTtlDays: 365, // users silent for a year are dropped from the file store
  muteTtlDays: 0, // 0 = a mute lasts until the user un-mutes it
  unmuteTypes: Object.freeze(["explicit_like", "search", "script_request"]),
  minInterestScore: 1.0, // weakest signal that may drive a query
  maxInterestQueries: 4,
  maxQueries: 8,
  maxPersonalization: 0.6, // at most 60% of the plan follows the profile
  confidenceScale: 10, // evidence needed before personalisation saturates
  serendipityShare: 0.08,
  maxPersonalShare: 0.67, // at most ~2/3 of a ranked edition may be interest-matched
  matchThreshold: 0.25,
});

const RANK_WEIGHTS = Object.freeze({ interest: 0.6, category: 0.1, base: 0.3 });

/* -------------------------------------------------------------------------- */
/*  Generic helpers                                                           */
/* -------------------------------------------------------------------------- */

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const round3 = (v) => Math.round(v * 1000) / 1000;
const round4 = (v) => Math.round(v * 10000) / 10000;
const own = (obj, key) => (obj && Object.hasOwn(obj, key) ? obj[key] : undefined);
const clone = (v) => (v == null ? v : JSON.parse(JSON.stringify(v)));
const uniq = (list) => [...new Set(list)];

function toMs(value) {
  if (value instanceof Date && Number.isFinite(value.getTime())) return value.getTime();
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return Date.now();
}

const istDate = (ms) => new Date(ms + IST_OFFSET_MS).toISOString().slice(0, 10);

function hashString(text) {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function resolveConfig(options = {}) {
  const num = (v, d, min = -Infinity, max = Infinity) => (Number.isFinite(v) ? clamp(v, min, max) : d);
  const halfLifeDays = num(options.halfLifeDays, DEFAULT_CONFIG.halfLifeDays, 0.1);
  const weights = { ...EVENT_WEIGHTS };
  for (const [type, value] of Object.entries(options.weights ?? {})) {
    if (Object.hasOwn(EVENT_WEIGHTS, type) && Number.isFinite(value)) weights[type] = value;
  }
  const cfg = {
    halfLifeDays,
    lambda: num(options.lambda, Math.LN2 / halfLifeDays, 0),
    weights,
    secondaryTopicFactor: num(options.secondaryTopicFactor, DEFAULT_CONFIG.secondaryTopicFactor, 0, 1),
    categoryShare: num(options.categoryShare, DEFAULT_CONFIG.categoryShare, 0, 1),
    maxScore: num(options.maxScore, DEFAULT_CONFIG.maxScore, 1),
    minScore: num(options.minScore, DEFAULT_CONFIG.minScore, -1000, -1),
    pruneBelow: num(options.pruneBelow, DEFAULT_CONFIG.pruneBelow, 0),
    maxTopics: Math.floor(num(options.maxTopics, DEFAULT_CONFIG.maxTopics, 10)),
    maxTopicsPerEvent: Math.floor(num(options.maxTopicsPerEvent, DEFAULT_CONFIG.maxTopicsPerEvent, 1)),
    userTtlDays: num(options.userTtlDays, DEFAULT_CONFIG.userTtlDays, 1),
    muteTtlDays: num(options.muteTtlDays, DEFAULT_CONFIG.muteTtlDays, 0),
    unmuteTypes: Array.isArray(options.unmuteTypes) ? options.unmuteTypes : DEFAULT_CONFIG.unmuteTypes,
    minInterestScore: num(options.minInterestScore, DEFAULT_CONFIG.minInterestScore, 0),
    maxInterestQueries: Math.floor(num(options.maxInterestQueries, DEFAULT_CONFIG.maxInterestQueries, 0)),
    maxQueries: Math.floor(num(options.maxQueries, DEFAULT_CONFIG.maxQueries, 1)),
    maxPersonalization: num(options.maxPersonalization, DEFAULT_CONFIG.maxPersonalization, 0, 0.9),
    confidenceScale: num(options.confidenceScale, DEFAULT_CONFIG.confidenceScale, 0.1),
    serendipityShare: num(options.serendipityShare, DEFAULT_CONFIG.serendipityShare, 0, 0.5),
    maxPersonalShare: num(options.maxPersonalShare, DEFAULT_CONFIG.maxPersonalShare, 0.1, 1),
    matchThreshold: num(options.matchThreshold, DEFAULT_CONFIG.matchThreshold, 0, 1),
    nowMs: toMs(options.now),
  };
  cfg.log = options.quiet ? () => {} : (...parts) => console.error(LOG_PREFIX, ...parts);
  return cfg;
}

function normalizeUserId(userId) {
  const id = String(userId ?? "").trim();
  if (!id) throw new TypeError("recommendation: userId must be a non-empty string or number");
  return id.length > 128 ? id.slice(0, 128) : id;
}

const userKey = (id) => (id === "__proto__" ? "~__proto__" : id);

/* -------------------------------------------------------------------------- */
/*  Topic & category normalisation                                            */
/* -------------------------------------------------------------------------- */

const EN_STOP = new Set(
  ("a an the and or but if then of to in on at by for with about from into over under between among through during " +
    "before after above below up down out off again further once here there when where why how what which who whom whose " +
    "this that these those is are was were be been being am do does did doing have has had having will would shall should " +
    "can could may might must i me my we our you your he him his she her it its they them their tell explain describe " +
    "give show find search latest news today update updates please vs versus like just also very more most some any each " +
    "other such only own same so than too now much many well new best top").split(" ")
);

const BN_STOP = new Set(
  ("এবং ও কি কী কেন কিভাবে কীভাবে কোথায় কখন কে কাকে কার কোন কোনো এর এই ওই সেই এটা এটি ওটা সেটা সেটি জন্য থেকে " +
    "সম্পর্কে বলো বল বলুন আমাকে আমার একটি একটা এক হয় হয়েছে হল হলো করে করা করতে না তার তাদের আর যে যা যার সব সকল " +
    "কিছু খবর সর্বশেষ আজ আজকের ব্যাখ্যা করো দাও জানাও জানতে চাই বিষয়ে নিয়ে কত কতটা").split(" ")
);

// Words that describe what someone wants to know about a subject, never the subject itself.
const GENERIC_WORDS = new Set(
  ("release date dates price prices cost review reviews guide guides tips ways meaning definition example examples " +
    "list details info information facts overview summary explained").split(" ")
);

const isStop = (tok) => EN_STOP.has(tok) || BN_STOP.has(tok) || (tok.length === 1 && /[a-z]/.test(tok));

function cleanToken(raw) {
  return raw
    .replace(/[’‘]/g, "'")
    .replace(/'s$/, "")
    .replace(/^[-.'&]+|[-.'&]+$/g, "");
}

function stem(tok) {
  if (tok.length > 4 && /^[a-z]+$/.test(tok)) {
    if (tok.endsWith("ies")) return `${tok.slice(0, -3)}y`;
    if (tok.endsWith("s") && !tok.endsWith("ss")) return tok.slice(0, -1);
  }
  return tok;
}

/** Cleans one topic: lowercase, trimmed, punctuation-light, stop words trimmed from the edges. "" = reject. */
export function normalizeTopic(raw) {
  const text = String(raw ?? "")
    .normalize("NFC")
    .toLowerCase()
    .replace(/[’‘]/g, "'")
    .replace(/[_/\\|,;:!?"“”()[\]{}<>*~`^=@]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const tokens = text.split(" ").map(cleanToken).filter(Boolean);
  while (tokens.length && isStop(tokens[0])) tokens.shift();
  while (tokens.length && isStop(tokens[tokens.length - 1])) tokens.pop();
  if (!tokens.length || tokens.length > 5) return ""; // a sentence is not a topic
  if (tokens.every((t) => GENERIC_WORDS.has(t))) return ""; // "release date" alone says nothing
  const joined = tokens.join(" ");
  if (joined.length < 2 || joined.length > 60 || !/\p{L}/u.test(joined)) return "";
  return joined;
}

/** Normalises, de-duplicates and caps a topic list (also accepts "a; b, c"). */
export function normalizeTopics(raw, max = DEFAULT_CONFIG.maxTopicsPerEvent) {
  const list = Array.isArray(raw) ? raw : typeof raw === "string" ? raw.split(/[;,|]/) : [];
  return uniq(list.map(normalizeTopic).filter(Boolean)).slice(0, max);
}

/** Keyword fallback when an event carries only a raw query string. */
function deriveTopicsFromQuery(query, max) {
  const runs = [];
  let run = [];
  const flush = () => {
    if (run.length) runs.push(run.slice(0, 3).join(" "));
    run = [];
  };
  for (const raw of String(query ?? "").normalize("NFC").toLowerCase().split(/[^\p{L}\p{M}\p{N}&+#'’.-]+/u)) {
    const tok = cleanToken(raw);
    if (!tok || isStop(tok) || !/\p{L}/u.test(tok)) flush();
    else run.push(tok);
  }
  flush();
  return normalizeTopics(runs, max);
}

const CATEGORY_ALIASES = {
  top_india: ["india", "national", "indian", "top_india_news"],
  science_tech: ["science", "tech", "technology", "sci_tech", "science_technology", "science_tech_news"],
  world: ["international", "global", "world_news", "foreign"],
};

/** "SCIENCE & TECH" -> "science_tech", "Top India" -> "top_india", "World" -> "world". */
export function normalizeCategory(raw) {
  const key = String(raw ?? "")
    .normalize("NFC")
    .toLowerCase()
    .replace(/&/g, " ")
    .replace(/\band\b/g, " ")
    .replace(/[^\p{L}\p{N}]+/gu, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 40);
  if (!key) return "";
  for (const [canonical, aliases] of Object.entries(CATEGORY_ALIASES)) {
    if (key === canonical || aliases.includes(key)) return canonical;
  }
  return key;
}

const humanize = (key) => key.replace(/_/g, " ");

/** Small keyword lexicon so topics without an explicit category still teach category affinity. */
const CATEGORY_LEXICON = {
  science_tech: [
    "ai", "artificial intelligence", "quantum", "physics", "chemistry", "biology", "space", "isro", "nasa", "rocket",
    "satellite", "chip", "semiconductor", "software", "startup", "cyber", "robot", "genome", "vaccine", "research",
    "technology", "tech", "gadget", "smartphone", "iphone", "android", "gpu", "llm", "openai", "gemini", "blockchain",
    "algorithm", "battery", "gta", "gaming", "game", "error correction", "কোয়ান্টাম", "বিজ্ঞান", "প্রযুক্তি", "মহাকাশ",
  ],
  top_india: [
    "india", "indian", "modi", "delhi", "mumbai", "kolkata", "bengal", "parliament", "lok sabha", "supreme court",
    "rbi", "sebi", "gst", "bjp", "congress", "election commission", "rupee", "sensex", "nifty", "ipl", "bcci",
    "repo rate", "ভারত", "কলকাতা", "পশ্চিমবঙ্গ", "দিল্লি", "মাধ্যমিক",
  ],
  world: [
    "us", "usa", "china", "russia", "ukraine", "gaza", "israel", "un", "nato", "eu", "europe", "trump", "biden",
    "war", "ceasefire", "geopolitics", "sanction", "g20", "brics", "middle east", "oil", "opec", "pakistan",
    "bangladesh", "global", "ইউক্রেন", "রাশিয়া", "যুদ্ধ", "বাংলাদেশ",
  ],
};

const LEXICON_STEMMED = Object.fromEntries(
  Object.entries(CATEGORY_LEXICON).map(([cat, words]) => [cat, words.map((w) => ` ${w.split(" ").map(stem).join(" ")} `)])
);

function inferCategory(topics) {
  const text = ` ${topics.flatMap((t) => t.split(" ")).map(stem).join(" ")} `;
  let best = null;
  let bestHits = 0;
  let tie = false;
  for (const [cat, words] of Object.entries(LEXICON_STEMMED)) {
    const hits = words.filter((w) => text.includes(w)).length;
    if (hits > bestHits) {
      best = cat;
      bestHits = hits;
      tie = false;
    } else if (hits === bestHits && hits > 0) {
      tie = true;
    }
  }
  return bestHits > 0 && !tie ? best : null;
}

/* -------------------------------------------------------------------------- */
/*  Pure profile math                                                         */
/* -------------------------------------------------------------------------- */

/** exp(-lambda * daysElapsed); never grows for timestamps in the future. */
export function decayFactor(thenMs, nowMs, lambda) {
  return Math.exp(-lambda * Math.max(0, (nowMs - thenMs) / DAY_MS));
}

function effective(entry, cfg, nowMs) {
  if (!entry || !Number.isFinite(entry.score)) return 0;
  const last = Date.parse(entry.lastSeen);
  return Number.isFinite(last) ? entry.score * decayFactor(last, nowMs, cfg.lambda) : 0;
}

function emptyProfile(nowMs) {
  const iso = new Date(nowMs).toISOString();
  return {
    createdAt: iso,
    updatedAt: iso,
    interactionCount: 0,
    typeCounts: {},
    topics: {},
    categories: {},
    muted: {},
    mutedCategories: {},
  };
}

function coerceProfile(profile, nowMs) {
  const base = emptyProfile(nowMs);
  if (!profile || typeof profile !== "object") return base;
  const obj = (v) => (v && typeof v === "object" && !Array.isArray(v) ? v : {});
  return {
    createdAt: typeof profile.createdAt === "string" ? profile.createdAt : base.createdAt,
    updatedAt: typeof profile.updatedAt === "string" ? profile.updatedAt : base.updatedAt,
    interactionCount: Number.isFinite(profile.interactionCount) ? profile.interactionCount : 0,
    typeCounts: obj(profile.typeCounts),
    topics: obj(profile.topics),
    categories: obj(profile.categories),
    muted: obj(profile.muted),
    mutedCategories: obj(profile.mutedCategories),
  };
}

function activeMutes(map, cfg, nowMs) {
  const out = new Map();
  for (const [key, value] of Object.entries(map ?? {})) {
    const at = Date.parse(value?.at);
    if (!Number.isFinite(at)) continue;
    if (cfg.muteTtlDays > 0 && nowMs - at > cfg.muteTtlDays * DAY_MS) continue;
    out.set(key, at);
  }
  return out;
}

function pruneScores(map, max, cfg, nowMs) {
  const rows = Object.entries(map)
    .map(([key, entry]) => [key, entry, Math.abs(effective(entry, cfg, nowMs))])
    .filter(([, , magnitude]) => magnitude >= cfg.pruneBelow)
    .sort((a, b) => b[2] - a[2])
    .slice(0, max);
  return Object.fromEntries(rows.map(([key, entry]) => [key, entry]));
}

function pruneProfile(p, cfg, nowMs) {
  const toMap = (mutes) =>
    Object.fromEntries([...mutes].map(([key, at]) => [key, { at: new Date(at).toISOString() }]));
  p.muted = toMap(activeMutes(p.muted, cfg, nowMs));
  p.mutedCategories = toMap(activeMutes(p.mutedCategories, cfg, nowMs));
  p.topics = pruneScores(p.topics, cfg.maxTopics, cfg, nowMs);
  p.categories = pruneScores(p.categories, 30, cfg, nowMs);
}

/**
 * Pure: folds one validated event into a profile. Returns a NEW profile plus a summary.
 * `event` = { type, topics: string[] (already normalised), category: string|null }.
 */
function applyInteraction(profile, event, cfg, nowMs) {
  const p = clone(coerceProfile(profile, nowMs));
  const iso = new Date(nowMs).toISOString();
  const weight = cfg.weights[event.type];
  const canUnmute = cfg.unmuteTypes.includes(event.type);
  const isMute = event.type === "explicit_mute";
  const category = event.category || (isMute ? null : inferCategory(event.topics));

  const applied = [];
  const unmuted = [];
  event.topics.forEach((topic, i) => {
    const delta = weight * (i === 0 ? 1 : cfg.secondaryTopicFactor);
    const previous = own(p.topics, topic);
    let current = effective(previous, cfg, nowMs);
    if (canUnmute && own(p.muted, topic)) {
      delete p.muted[topic];
      unmuted.push(topic);
      current = Math.max(current, 0); // forget the negative residue of the old mute
    }
    const score = clamp(current + delta, cfg.minScore, cfg.maxScore);
    const cat = category || previous?.cat;
    p.topics[topic] = {
      score: round4(score),
      lastSeen: iso,
      hits: (previous?.hits ?? 0) + 1,
      ...(cat ? { cat } : {}),
    };
    if (isMute) p.muted[topic] = { at: iso };
    applied.push({ topic, delta: round3(delta), score: round3(score) });
  });

  let categoryDelta = 0;
  if (category) {
    const previous = own(p.categories, category);
    categoryDelta = weight * cfg.categoryShare;
    const score = clamp(effective(previous, cfg, nowMs) + categoryDelta, cfg.minScore, cfg.maxScore);
    p.categories[category] = { score: round4(score), lastSeen: iso };
    if (event.topics.length === 0) {
      // A category-only signal acts on the category itself.
      if (isMute) p.mutedCategories[category] = { at: iso };
      else if (canUnmute) delete p.mutedCategories[category];
    }
  }

  p.interactionCount += 1;
  p.typeCounts[event.type] = (own(p.typeCounts, event.type) ?? 0) + 1;
  p.updatedAt = iso;
  pruneProfile(p, cfg, nowMs);

  return {
    profile: p,
    summary: {
      type: event.type,
      applied,
      category: category || null,
      categoryDelta: round3(categoryDelta),
      muted: isMute ? event.topics : [],
      unmuted,
      interactionCount: p.interactionCount,
    },
  };
}

const compareTopics = (a, b) =>
  b.score - a.score ||
  (Date.parse(b.lastSeen) || 0) - (Date.parse(a.lastSeen) || 0) ||
  (a.topic < b.topic ? -1 : a.topic > b.topic ? 1 : 0);

/** Pure: decays everything to `nowMs` and returns the readable profile summary. */
function summarizeProfile(profile, cfg, nowMs, { limit = 10, minScore = 0.25 } = {}) {
  const p = coerceProfile(profile, nowMs);
  const mutes = activeMutes(p.muted, cfg, nowMs);
  const categoryMutes = activeMutes(p.mutedCategories, cfg, nowMs);

  const allTopics = [];
  for (const [topic, entry] of Object.entries(p.topics)) {
    if (mutes.has(topic)) continue;
    const score = effective(entry, cfg, nowMs);
    if (score >= minScore) allTopics.push({ topic, score, lastSeen: entry.lastSeen, category: entry.cat ?? null });
  }
  allTopics.sort(compareTopics);

  const categoryScores = {};
  for (const [category, entry] of Object.entries(p.categories)) {
    const score = effective(entry, cfg, nowMs);
    if (score > 0 && !categoryMutes.has(category)) categoryScores[category] = score;
  }
  const preferredCategories = Object.entries(categoryScores)
    .filter(([, score]) => score >= minScore)
    .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
    .map(([category]) => category);

  return {
    topTopics: allTopics.slice(0, limit).map((t) => ({ topic: t.topic, score: round3(t.score), lastSeen: t.lastSeen })),
    preferredCategories,
    mutedTopics: [...mutes.keys()].sort(),
    interactionCount: p.interactionCount,
    // internal, used by planning and ranking
    allTopics,
    categoryScores,
    mutedCategories: [...categoryMutes.keys()].sort(),
  };
}

/* -------------------------------------------------------------------------- */
/*  Pure query planning                                                       */
/* -------------------------------------------------------------------------- */

const DEFAULT_BASE_CATEGORIES = ["top_india", "science_tech", "world"];

const EDITORIAL_QUERIES = {
  top_india: "top India news today",
  science_tech: "science and technology breakthroughs today",
  world: "world news and geopolitics today",
};

const SERENDIPITY_BANK = {
  top_india: ["India policy and economy explained", "Indian science and space milestones", "what changed in India this week"],
  science_tech: ["scientific discovery this week", "emerging technology explained", "breakthrough in physics or biology"],
  world: ["global affairs analysis this week", "world economy trends", "climate and energy developments worldwide"],
};

function topicTokens(topic) {
  return topic.split(" ").map(cleanToken).filter(Boolean).map(stem);
}

const isSubset = (a, b) => [...a].every((x) => b.has(x));

/** Collapses variants of one subject ("quantum", "error correction", "quantum error correction"). */
function mergeOverlaps(sortedTopics) {
  const picked = [];
  for (const t of sortedTopics) {
    const tokens = new Set(topicTokens(t.topic));
    const at = picked.findIndex((p) => isSubset(tokens, p.tokens) || isSubset(p.tokens, tokens));
    if (at === -1) {
      picked.push({ ...t, tokens });
    } else if (tokens.size > picked[at].tokens.size && t.score >= picked[at].score * 0.6) {
      picked[at] = { ...t, score: Math.max(t.score, picked[at].score), tokens }; // keep the sharper phrase
    }
  }
  return picked.map(({ tokens, ...rest }) => rest);
}

function interestQuery(topic) {
  return /\p{Script=Bengali}/u.test(topic) ? `${topic} সর্বশেষ খবর` : `${topic} latest news`;
}

/**
 * Pure + deterministic. Blends learned interests with an editorial core:
 *  - every base category always keeps an editorial query (unless explicitly muted),
 *  - interest queries never outnumber the non-interest ones,
 *  - one seeded serendipity query probes the least-served category.
 */
function planQueries(summary, baseCategories, cfg, nowMs, userId) {
  let bases = uniq((Array.isArray(baseCategories) ? baseCategories : []).map(normalizeCategory).filter(Boolean));
  if (!bases.length) bases = [...DEFAULT_BASE_CATEGORIES];
  const active = bases.filter((c) => !summary.mutedCategories.includes(c));
  const categories = active.length ? active : bases; // never starve the edition completely

  // Interests: strongest first, overlapping variants merged, weak signals ignored.
  const candidates = summary.allTopics.filter((t) => t.score >= cfg.minInterestScore);
  const merged = mergeOverlaps(candidates);
  const hasInterests = merged.length > 0;
  const serendipityCount = hasInterests ? 1 : 0;
  const interestCap = Math.max(
    0,
    Math.min(cfg.maxInterestQueries, categories.length + serendipityCount, cfg.maxQueries - categories.length - serendipityCount)
  );
  const interests = merged.slice(0, interestCap);

  // Category weights: uniform editorial base blended with learned affinity, bounded by maxPersonalization.
  const affinity = categories.map((c) => summary.categoryScores[c] ?? 0);
  const affinityTotal = affinity.reduce((a, b) => a + b, 0);
  const interestTotal = interests.reduce((a, t) => a + t.score, 0);
  const evidence = Math.max(affinityTotal, 0.5 * interestTotal);
  const strength = cfg.maxPersonalization * (1 - Math.exp(-evidence / cfg.confidenceScale));
  const rawWeights = categories.map(
    (_, i) => (1 - strength) / categories.length + strength * (affinityTotal > 0 ? affinity[i] / affinityTotal : 1 / categories.length)
  );
  const weightSum = rawWeights.reduce((a, b) => a + b, 0);
  const categoryWeights = Object.fromEntries(categories.map((c, i) => [c, round3(rawWeights[i] / weightSum)]));

  // Share of the plan: interests / serendipity / editorial core.
  const interestShare = interests.length ? clamp(strength, 0, cfg.maxPersonalization) : 0;
  const serendipityShare = serendipityCount ? cfg.serendipityShare : 0;
  const editorialShare = 1 - interestShare - serendipityShare;

  const queries = [];
  for (const category of categories) {
    queries.push({
      query: EDITORIAL_QUERIES[category] ?? `${humanize(category)} news today`,
      kind: "editorial",
      category,
      topic: null,
      weight: round3(editorialShare * categoryWeights[category]),
    });
  }
  for (const t of interests) {
    queries.push({
      query: interestQuery(t.topic),
      kind: "interest",
      category: t.category ?? inferCategory([t.topic]),
      topic: t.topic,
      weight: round3(interestShare * (t.score / interestTotal)),
    });
  }
  if (serendipityCount) {
    const rng = mulberry32(hashString(`${userId}|${istDate(nowMs)}`));
    const lowest = Math.min(...categories.map((c) => categoryWeights[c]));
    const underServed = categories.filter((c) => categoryWeights[c] === lowest);
    const target = underServed[Math.floor(rng() * underServed.length)];
    const bank = SERENDIPITY_BANK[target] ?? [`${humanize(target)} highlights this week`];
    queries.push({
      query: bank[Math.floor(rng() * bank.length)],
      kind: "serendipity",
      category: target,
      topic: null,
      weight: round3(serendipityShare),
    });
  }

  return {
    categoryWeights,
    personalizationStrength: round3(interests.length ? strength : 0),
    interests: interests.map((t) => ({ topic: t.topic, score: round3(t.score) })),
    queries,
  };
}

/* -------------------------------------------------------------------------- */
/*  Pure story ranking                                                        */
/* -------------------------------------------------------------------------- */

function tokenizeText(text) {
  return String(text ?? "")
    .normalize("NFC")
    .toLowerCase()
    .split(/[^\p{L}\p{M}\p{N}&+#'’.-]+/u)
    .map(cleanToken)
    .filter(Boolean)
    .map(stem);
}

function containsPhrase(tokens, phrase) {
  if (!phrase.length || tokens.length < phrase.length) return false;
  for (let i = 0; i <= tokens.length - phrase.length; i++) {
    let ok = true;
    for (let j = 0; j < phrase.length; j++) {
      if (tokens[i + j] !== phrase[j]) {
        ok = false;
        break;
      }
    }
    if (ok) return true;
  }
  return false;
}

function fieldMatch(phrase, tokens) {
  if (!phrase.length || !tokens.length) return 0;
  if (containsPhrase(tokens, phrase)) return 1;
  if (phrase.length === 1) return 0;
  const set = new Set(tokens);
  const hits = phrase.filter((t) => set.has(t)).length;
  if (hits === phrase.length) return 0.7;
  if (phrase.length >= 3 && hits / phrase.length >= 0.67) return 0.4;
  return 0;
}

function storyView(story, index) {
  const s = story && typeof story === "object" ? story : {};
  const text = (v) => (typeof v === "string" ? v : "");
  const title = text(s.headline) || text(s.title);
  const summary = text(s.raw_summary) || text(s.snippet) || text(s.summary) || text(s.description);
  const context = text(s.verified_context).slice(0, 3000);
  const published = Date.parse(s.publishedAt ?? "");
  return {
    index,
    category: normalizeCategory(s.category),
    titleTokens: tokenizeText(title),
    summaryTokens: tokenizeText(summary),
    bodyTokens: tokenizeText(`${summary} ${context}`),
    publishedMs: Number.isFinite(published) ? published : null,
    multiSource: Boolean(s.verified_multi_source),
  };
}

const matchStrength = (phrase, view) =>
  Math.max(fieldMatch(phrase, view.titleTokens), 0.55 * fieldMatch(phrase, view.bodyTokens));

// Muting is stricter than interest matching: phrase in headline/summary, or every word in the headline.
function mutedMatch(phrase, view) {
  if (containsPhrase(view.titleTokens, phrase) || containsPhrase(view.summaryTokens, phrase)) return true;
  if (phrase.length < 2) return false;
  const title = new Set(view.titleTokens);
  return phrase.every((t) => title.has(t));
}

function recencyScore(ms, nowMs) {
  if (ms == null) return 0.4;
  const hours = (nowMs - ms) / 3600000;
  if (hours <= 6) return 1;
  if (hours <= 24) return 0.8;
  if (hours <= 72) return 0.5;
  return 0.2;
}

/**
 * Pure: scores, filters and re-orders stories. Does not mutate its inputs.
 * Returns { ranked: [{ story, score, interest, matchedTopics }], filtered: [{ story, reason }] }.
 */
function rankStories(summary, stories, cfg, nowMs, opts = {}) {
  const n = stories.length;
  const interests = summary.allTopics.slice(0, 30).map((t) => ({
    topic: t.topic,
    phrase: topicTokens(t.topic),
    weight: 1 - Math.exp(-t.score / 4), // 2.5 -> 0.46, 5 -> 0.71, 10 -> 0.92
  }));
  const mutedTopics = summary.mutedTopics.map((topic) => ({ topic, phrase: topicTokens(topic) }));
  const hasSignal = interests.length > 0 || Object.keys(summary.categoryScores).length > 0;

  const scored = [];
  const filtered = [];
  stories.forEach((story, index) => {
    const view = storyView(story, index);

    if (view.category && summary.mutedCategories.includes(view.category)) {
      filtered.push({ story, reason: `muted category: ${view.category}` });
      return;
    }
    const muteHit = mutedTopics.find((m) => mutedMatch(m.phrase, view));
    if (muteHit) {
      filtered.push({ story, reason: `muted topic: ${muteHit.topic}` });
      return;
    }

    let miss = 1;
    const matches = [];
    for (const t of interests) {
      const strength = matchStrength(t.phrase, view);
      if (strength > 0) {
        miss *= 1 - t.weight * strength;
        matches.push({ topic: t.topic, contribution: t.weight * strength });
      }
    }
    const interest = 1 - miss;
    const catAffinity = view.category ? 1 - Math.exp(-(summary.categoryScores[view.category] ?? 0) / 4) : 0;
    const orderPrior = n > 1 ? 1 - index / n : 1;
    const base = 0.55 * orderPrior + 0.25 * recencyScore(view.publishedMs, nowMs) + 0.2 * (view.multiSource ? 1 : 0);
    const score = hasSignal
      ? RANK_WEIGHTS.interest * interest + RANK_WEIGHTS.category * catAffinity + RANK_WEIGHTS.base * base
      : orderPrior; // cold start: keep the editorial order untouched

    // Report distinct subjects only: "quantum" and "error correction" fold into "quantum error correction".
    matches.sort((a, b) => b.contribution - a.contribution);
    const shown = [];
    for (const m of matches) {
      const tokens = new Set(topicTokens(m.topic));
      if (!shown.some((x) => isSubset(tokens, x.tokens) || isSubset(x.tokens, tokens))) shown.push({ topic: m.topic, tokens });
    }
    scored.push({
      story,
      index,
      score,
      interest,
      matchedTopics: shown.slice(0, 3).map((m) => m.topic),
    });
  });

  scored.sort((a, b) => b.score - a.score || a.index - b.index);

  // Anti filter-bubble: cap interest-matched stories inside the visible window; push extras behind.
  const window = Math.min(opts.limit ?? scored.length, scored.length);
  const cap = Math.max(1, Math.ceil(window * cfg.maxPersonalShare));
  const isMatched = (s) => s.interest >= cfg.matchThreshold;
  const picked = [];
  const deferred = [];
  let matchedCount = 0;
  for (const s of scored) {
    if (isMatched(s) && matchedCount >= cap) {
      deferred.push(s);
      continue;
    }
    if (isMatched(s)) matchedCount += 1;
    picked.push(s);
  }

  return { ranked: [...picked, ...deferred], filtered };
}

/** Pure building blocks, exported for Workers / KV / unit tests. */
export const core = Object.freeze({
  normalizeTopic,
  normalizeTopics,
  normalizeCategory,
  decayFactor,
  applyInteraction,
  summarizeProfile,
  planQueries,
  rankStories,
  resolveConfig,
});

/* -------------------------------------------------------------------------- */
/*  Persistence: stores                                                       */
/* -------------------------------------------------------------------------- */

// A store is { get(userId) -> profile|null, update(userId, mutator, ctx) -> profile|null }.
// update() must apply mutator(profile|null) atomically; a null return means "no change".

const queues = new Map();

/** Serialises async tasks per key inside this process. */
function runExclusive(key, task) {
  const previous = queues.get(key) ?? Promise.resolve();
  const run = previous.catch(() => {}).then(task);
  const tail = run.catch(() => {});
  queues.set(key, tail);
  tail.then(() => {
    if (queues.get(key) === tail) queues.delete(key);
  });
  return run;
}

let memoryStoreCounter = 0;

/** In-memory store: tests, demos, and Cloudflare Workers (per-isolate). */
export function createMemoryStore(initialUsers = {}) {
  const id = `memory-store-${++memoryStoreCounter}`;
  const users = new Map(Object.entries(initialUsers).map(([k, v]) => [userKey(k), clone(v)]));
  return {
    kind: "memory",
    async get(userId) {
      const found = users.get(userKey(userId));
      return found ? clone(found) : null;
    },
    update(userId, mutator) {
      return runExclusive(id, async () => {
        const key = userKey(userId);
        const next = await mutator(users.has(key) ? clone(users.get(key)) : null);
        if (next == null) return users.get(key) ?? null;
        users.set(key, clone(next));
        return clone(next);
      });
    },
    snapshot() {
      return Object.fromEntries([...users].map(([k, v]) => [k, clone(v)]));
    },
  };
}

let nodeModulesPromise;
function nodeModules() {
  nodeModulesPromise ??= Promise.all([import(NODE_FS), import(NODE_PATH)]).then(([fs, path]) => ({ fs, path }));
  return nodeModulesPromise.catch(() => {
    throw new Error("File persistence needs Node.js. On Workers/KV pass options.store (see createMemoryStore).");
  });
}

function emptyDb() {
  return { version: DB_VERSION, updatedAt: new Date().toISOString(), users: {} };
}

async function readDb(file, log) {
  const { fs } = await nodeModules();
  let text;
  try {
    text = await fs.readFile(file, "utf8");
  } catch (err) {
    if (err?.code === "ENOENT") return emptyDb();
    throw err;
  }
  if (!text.trim()) return emptyDb();
  try {
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== "object" || !parsed.users || typeof parsed.users !== "object") {
      throw new Error("unexpected schema");
    }
    return { version: DB_VERSION, updatedAt: parsed.updatedAt ?? new Date().toISOString(), users: parsed.users };
  } catch (err) {
    const aside = `${file}.corrupt-${Date.now()}`;
    await fs.rename(file, aside).catch(() => {});
    log(`WARNING: ${file} was unreadable (${err.message}); moved to ${aside} and starting fresh`);
    return emptyDb();
  }
}

/** temp file -> fsync -> rename: readers see the old or the new profile file, never a partial one. */
async function writeAtomic(file, data) {
  const { fs, path } = await nodeModules();
  await fs.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${globalThis.process?.pid ?? 0}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  let handle;
  try {
    handle = await fs.open(tmp, "w", 0o600);
    await handle.writeFile(data, "utf8");
    await handle.sync();
    await handle.close();
    handle = null;
    await fs.rename(tmp, file);
  } catch (err) {
    if (handle) await handle.close().catch(() => {});
    await fs.rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
  try {
    const dir = await fs.open(path.dirname(file), "r");
    await dir.sync(); // make the rename itself durable (best effort; unsupported on some platforms)
    await dir.close();
  } catch {
    /* not supported here */
  }
}

/** Cross-process mutex via an exclusive lock file (bot process + cron process share one profile file). */
async function withFileLock(file, task) {
  const { fs, path } = await nodeModules();
  await fs.mkdir(path.dirname(file), { recursive: true });
  const lockPath = `${file}.lock`;
  const started = Date.now();
  for (;;) {
    try {
      const handle = await fs.open(lockPath, "wx");
      await handle.writeFile(`${globalThis.process?.pid ?? 0} ${Date.now()}`);
      await handle.close();
      break;
    } catch (err) {
      if (err?.code !== "EEXIST") throw err;
      try {
        const info = await fs.stat(lockPath);
        if (Date.now() - info.mtimeMs > LOCK_STALE_MS) {
          await fs.rm(lockPath, { force: true }); // left behind by a crashed process
          continue;
        }
      } catch {
        continue; // lock vanished between checks
      }
      if (Date.now() - started > LOCK_TIMEOUT_MS) throw new Error(`could not acquire ${lockPath} within ${LOCK_TIMEOUT_MS}ms`);
      await sleep(20 + Math.floor(Math.random() * 40));
    }
  }
  try {
    return await task();
  } finally {
    await fs.rm(lockPath, { force: true }).catch(() => {});
  }
}

/** Single-JSON-file store with atomic writes. */
export function createFileStore(profilePath = DEFAULT_PROFILE_PATH, { log = () => {} } = {}) {
  let resolved;
  const fileOf = async () => {
    resolved ??= (await nodeModules()).path.resolve(profilePath);
    return resolved;
  };
  return {
    kind: "file",
    get path() {
      return resolved ?? profilePath;
    },
    async get(userId) {
      const db = await readDb(await fileOf(), log);
      const key = userKey(userId);
      return Object.hasOwn(db.users, key) ? clone(db.users[key]) : null;
    },
    async update(userId, mutator, ctx = {}) {
      const file = await fileOf();
      return runExclusive(`file:${file}`, () =>
        withFileLock(file, async () => {
          const db = await readDb(file, log);
          const key = userKey(userId);
          const current = Object.hasOwn(db.users, key) ? db.users[key] : null;
          const next = await mutator(current ? clone(current) : null);
          if (next == null) return current;
          db.users[key] = next;

          // Compaction: forget readers who have been silent for a long time.
          const nowMs = ctx.nowMs ?? Date.now();
          const ttl = (ctx.userTtlDays ?? DEFAULT_CONFIG.userTtlDays) * DAY_MS;
          for (const [k, profile] of Object.entries(db.users)) {
            const last = Date.parse(profile?.updatedAt);
            if (k !== key && Number.isFinite(last) && nowMs - last > ttl) delete db.users[k];
          }
          db.updatedAt = new Date(nowMs).toISOString();
          await writeAtomic(file, JSON.stringify(db));
          return next;
        })
      );
    },
  };
}

const fileStores = new Map();
function resolveStore(options, cfg) {
  if (options.store) {
    if (typeof options.store.get !== "function" || typeof options.store.update !== "function") {
      throw new TypeError("recommendation: options.store must implement get(userId) and update(userId, mutator)");
    }
    return options.store;
  }
  const profilePath = options.profilePath ?? DEFAULT_PROFILE_PATH;
  if (!fileStores.has(profilePath)) fileStores.set(profilePath, createFileStore(profilePath, { log: cfg.log }));
  return fileStores.get(profilePath);
}

/* -------------------------------------------------------------------------- */
/*  Public API                                                                */
/* -------------------------------------------------------------------------- */

function validateEvent(event, cfg) {
  if (!event || typeof event !== "object") throw new TypeError("recommendation: event must be an object");
  const type = String(event.type ?? "");
  if (!Object.hasOwn(EVENT_WEIGHTS, type)) {
    throw new TypeError(`recommendation: unknown event type "${type}" (use ${Object.keys(EVENT_WEIGHTS).join(", ")})`);
  }
  let topics = normalizeTopics(event.topics, cfg.maxTopicsPerEvent);
  if (!topics.length && event.query) topics = deriveTopicsFromQuery(event.query, cfg.maxTopicsPerEvent);
  return { type, topics, category: normalizeCategory(event.category) || null };
}

/**
 * Records one behavioural signal and updates the user's time-decayed profile atomically.
 *
 * @param {string|number} userId
 * @param {{type: "search"|"chat"|"script_request"|"story_click"|"explicit_like"|"explicit_mute",
 *          topics?: string[], category?: string, query?: string}} event
 *        `topics` accepts customSearch.js `extractedTopics` directly; the first topic is treated as
 *        the primary one. If `topics` is empty, keywords are derived from `query`.
 * @param {object} [options] profilePath, store, now, halfLifeDays | lambda, weights, quiet, ...
 * @returns {Promise<{userId:string, type:string, applied:Array<{topic:string,delta:number,score:number}>,
 *          category:string|null, categoryDelta:number, muted:string[], unmuted:string[],
 *          interactionCount:number, ignored?:boolean}>}
 */
export async function recordUserInteraction(userId, event, options = {}) {
  const cfg = resolveConfig(options);
  const id = normalizeUserId(userId);
  const ev = validateEvent(event, cfg);

  if (!ev.topics.length && !ev.category) {
    cfg.log(`ignored ${ev.type} for ${id}: no usable topics or category`);
    return { userId: id, type: ev.type, applied: [], category: null, categoryDelta: 0, muted: [], unmuted: [], interactionCount: 0, ignored: true };
  }

  const store = resolveStore(options, cfg);
  let summary;
  await store.update(
    id,
    (profile) => {
      const out = applyInteraction(profile, ev, cfg, cfg.nowMs);
      summary = out.summary;
      return out.profile;
    },
    { nowMs: cfg.nowMs, userTtlDays: cfg.userTtlDays }
  );

  const changes = summary.applied.map((a) => `${a.delta >= 0 ? "+" : ""}${a.delta} ${a.topic}`).join(", ");
  cfg.log(`${ev.type} from ${id}: ${changes || `category ${summary.category}`}${summary.unmuted.length ? ` (un-muted: ${summary.unmuted.join(", ")})` : ""}`);
  return { userId: id, ...summary };
}

/**
 * The user's current, time-decayed interest profile.
 * @param {object} [options] limit (10), minScore (0.25), profilePath, store, now, halfLifeDays | lambda, quiet
 * @returns {Promise<{userId:string, topTopics:Array<{topic:string,score:number,lastSeen:string}>,
 *          preferredCategories:string[], mutedTopics:string[], interactionCount:number}>}
 */
export async function getUserTopInterests(userId, options = {}) {
  const cfg = resolveConfig(options);
  const id = normalizeUserId(userId);
  const profile = await resolveStore(options, cfg).get(id);
  const limit = Math.max(1, Math.floor(Number.isFinite(options.limit) ? options.limit : 10));
  const minScore = Number.isFinite(options.minScore) ? options.minScore : 0.25;
  const s = summarizeProfile(profile, cfg, cfg.nowMs, { limit, minScore });
  return {
    userId: id,
    topTopics: s.topTopics,
    preferredCategories: s.preferredCategories,
    mutedTopics: s.mutedTopics,
    interactionCount: s.interactionCount,
  };
}

/**
 * Daily 9:30 AM IST search plan: editorial core + the user's top learned interests + one serendipity probe.
 * Deterministic for a given user, profile, and IST date.
 *
 * @param {string[]} [baseCategories=["top_india","science_tech","world"]] (also accepts "TOP INDIA", "SCIENCE & TECH", ...)
 * @returns {Promise<{userId:string, generatedAt:string, editionDateIST:string,
 *   categoryWeights:Object<string,number>, personalizationStrength:number,
 *   interests:Array<{topic:string,score:number}>, mutedTopics:string[],
 *   queries:Array<{query:string, kind:"editorial"|"interest"|"serendipity", category:string|null, topic:string|null, weight:number}>}>}
 */
export async function buildPersonalizedQueries(userId, baseCategories = DEFAULT_BASE_CATEGORIES, options = {}) {
  const cfg = resolveConfig(options);
  const id = normalizeUserId(userId);
  const profile = await resolveStore(options, cfg).get(id);
  const summary = summarizeProfile(profile, cfg, cfg.nowMs, { limit: 50, minScore: 0.05 });
  const plan = planQueries(summary, baseCategories, cfg, cfg.nowMs, id);

  cfg.log(
    `plan for ${id}: ${plan.queries.length} queries (${plan.interests.length} interest-driven, strength ${plan.personalizationStrength})`
  );
  return {
    userId: id,
    generatedAt: new Date(cfg.nowMs).toISOString(),
    editionDateIST: istDate(cfg.nowMs),
    categoryWeights: plan.categoryWeights,
    personalizationStrength: plan.personalizationStrength,
    interests: plan.interests,
    mutedTopics: summary.mutedTopics,
    queries: plan.queries,
  };
}

/**
 * Re-orders candidate stories for one reader and drops anything about their muted topics/categories.
 * Accepts NewsFetcher.js stories (headline, raw_summary, verified_context, category, ...) and
 * customSearch.js sources (title, snippet, ...). Never mutates its input.
 *
 * @param {object[]} stories
 * @param {object} [options] limit, annotate (adds `personalization` to shallow copies), maxPersonalShare (0.67), store, profilePath, now
 * @returns {Promise<object[]>} the same story objects, best first (copies with `personalization` when annotate is true)
 */
export async function rankStoriesForUser(userId, stories, options = {}) {
  if (!Array.isArray(stories)) throw new TypeError("recommendation: stories must be an array");
  const cfg = resolveConfig(options);
  const id = normalizeUserId(userId);
  const profile = await resolveStore(options, cfg).get(id);
  const summary = summarizeProfile(profile, cfg, cfg.nowMs, { limit: 50, minScore: 0.05 });
  const limit = Number.isFinite(options.limit) ? Math.max(1, Math.floor(options.limit)) : undefined;

  const { ranked, filtered } = rankStories(summary, stories, cfg, cfg.nowMs, { limit });
  const matched = ranked.filter((r) => r.matchedTopics.length).length;
  cfg.log(`ranked ${ranked.length} stories for ${id}: ${matched} interest-matched, ${filtered.length} filtered as muted`);
  for (const f of filtered) cfg.log(`  filtered "${String(f.story?.headline ?? f.story?.title ?? "").slice(0, 70)}" (${f.reason})`);

  const out = ranked.map((r, position) =>
    options.annotate
      ? {
          ...r.story,
          personalization: {
            rank: position + 1,
            score: round3(r.score),
            interest: round3(r.interest),
            matchedTopics: r.matchedTopics,
          },
        }
      : r.story
  );
  return limit ? out.slice(0, limit) : out;
}

/* -------------------------------------------------------------------------- */
/*  CLI                                                                       */
/* -------------------------------------------------------------------------- */

function parseCliArgs(argv) {
  const args = { userId: null, demo: false, json: false, queries: false, profile: null, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "-h" || a === "--help") args.help = true;
    else if (a === "--demo") args.demo = true;
    else if (a === "--json") args.json = true;
    else if (a === "--queries") args.queries = true;
    else if (a === "--profile") args.profile = argv[++i] ?? null;
    else if (!a.startsWith("--") && args.userId === null) args.userId = a;
  }
  return args;
}

const pad = (v, n) => String(v).padEnd(n);

function printProfile(summary) {
  console.log(`User ${summary.userId}   interactions: ${summary.interactionCount}`);
  if (!summary.topTopics.length) console.log("  (no active interests)");
  summary.topTopics.forEach((t, i) =>
    console.log(`  ${String(i + 1).padStart(2)}. ${pad(t.topic, 30)} ${String(t.score.toFixed(2)).padStart(6)}   last seen ${t.lastSeen.slice(0, 10)}`)
  );
  console.log(`  preferred categories: ${summary.preferredCategories.join(", ") || "-"}`);
  console.log(`  muted topics:         ${summary.mutedTopics.join(", ") || "-"}`);
}

function printPlan(plan) {
  console.log(`  personalization strength ${plan.personalizationStrength} | category weights ${JSON.stringify(plan.categoryWeights)}`);
  for (const q of plan.queries) {
    console.log(`   - [${pad(q.kind, 11)}] w=${String(q.weight.toFixed(3)).padStart(5)}  ${pad(q.category ?? "-", 13)} ${q.query}`);
  }
}

async function runDemo() {
  console.error(`${LOG_PREFIX} DEMO: in-memory only, no files are read or written`);
  const store = createMemoryStore();
  const user = "demo-reader";
  const t0 = Date.parse("2026-12-01T04:00:00Z"); // 09:30 IST
  const at = (day) => new Date(t0 + day * DAY_MS);
  const opts = (day) => ({ store, now: at(day), quiet: true });
  const record = (day, event) => recordUserInteraction(user, event, opts(day));

  // The journey, in order. Topics are exactly what customSearch.js returns as `extractedTopics`.
  const timeline = [
    // Day 0-2: a quantum computing obsession
    [0, { type: "search", topics: ["quantum error correction", "error correction", "quantum"], query: "Quantum Error Correction" }],
    [0.2, { type: "chat", topics: ["quantum computing"] }],
    [1, { type: "script_request", topics: ["quantum error correction"], category: "science_tech" }],
    [2, { type: "story_click", topics: ["quantum computing"], category: "SCIENCE & TECH" }],
    // Day 3-5: attention shifts to GTA VI
    [3, { type: "search", topics: ["gta vi", "release date"], query: "GTA VI release date" }],
    [4, { type: "story_click", topics: ["gta vi", "rockstar games"] }],
    [5, { type: "explicit_like", topics: ["gta vi"] }],
    [5.1, { type: "chat", topics: ["gta vi trailer"] }],
    // Day 6: not interested in cricket. Day 8: a one-off RBI search
    [6, { type: "explicit_mute", topics: ["cricket"] }],
    [8, { type: "search", topics: ["rbi repo rate", "home loans"], category: "top_india" }],
  ];

  const sampleStories = [
    { id: "n1", category: "TOP INDIA", headline: "Parliament passes data protection amendment", raw_summary: "The bill clears the Lok Sabha after a long debate.", verified_multi_source: true },
    { id: "n2", category: "TOP INDIA", headline: "Cricket: India face Australia in series decider", raw_summary: "The cricket world awaits Sunday's match.", verified_multi_source: true },
    { id: "n3", category: "SCIENCE & TECH", headline: "Lab shows logical qubits with lower error rates", raw_summary: "Quantum error correction experiment reduces noise.", verified_multi_source: true },
    { id: "n4", category: "SCIENCE & TECH", headline: "Rockstar shares fresh GTA VI trailer details", raw_summary: "Fans dissect the new GTA VI footage.", verified_multi_source: false },
    { id: "n5", category: "WORLD", headline: "OPEC+ extends output cuts into next quarter", raw_summary: "Oil markets react to the extension.", verified_multi_source: true },
    { id: "n6", category: "SCIENCE & TECH", headline: "New monsoon forecasting model released", raw_summary: "Researchers publish an open weather model.", verified_multi_source: true },
  ];

  const checkpoints = [
    { day: 2, show: ["profile"] },
    { day: 5, show: ["profile", "plan"] },
    { day: 8, show: ["rank"] },
    { day: 14, show: ["profile"] },
    { day: 30, show: ["profile", "plan"] },
    { day: 120, show: ["profile", "prune"] },
  ];

  let next = 0;
  for (const { day, show } of checkpoints) {
    while (next < timeline.length && timeline[next][0] <= day) {
      await record(...timeline[next]);
      next += 1;
    }
    console.log(`\n=== Day ${day} (${istDate(at(day).getTime())} IST)`);
    if (show.includes("profile")) printProfile(await getUserTopInterests(user, { ...opts(day), limit: 6 }));
    if (show.includes("plan")) {
      console.log("  --- 09:30 IST edition plan");
      printPlan(await buildPersonalizedQueries(user, ["top_india", "science_tech", "world"], opts(day)));
    }
    if (show.includes("rank")) {
      console.log("  Candidate stories (synthetic headlines), editorial order: " + sampleStories.map((s) => s.id).join(" "));
      const ranked = await rankStoriesForUser(user, sampleStories, { ...opts(day), annotate: true });
      ranked.forEach((s) =>
        console.log(`   ${s.personalization.rank}. ${pad(s.id, 3)} score=${s.personalization.score.toFixed(3)} ${pad(s.headline.slice(0, 48), 48)} ${s.personalization.matchedTopics.length ? `<- ${s.personalization.matchedTopics.join(", ")}` : ""}`)
      );
      const dropped = sampleStories.filter((s) => !ranked.some((r) => r.id === s.id)).map((s) => s.id);
      console.log(`   filtered (muted topic "cricket"): ${dropped.join(", ") || "-"}`);
      const a = JSON.stringify(await buildPersonalizedQueries(user, undefined, opts(day)));
      const b = JSON.stringify(await buildPersonalizedQueries(user, undefined, opts(day)));
      console.log(`   deterministic planning (same profile + same date): ${a === b}`);
    }
    if (show.includes("prune")) {
      const count = () => Object.keys(store.snapshot()[user].topics).length;
      const before = count();
      await record(day, { type: "chat", topics: ["monsoon"] });
      console.log(`  pruning: stored topic entries ${before} -> ${count()} on the next write (faded topics dropped, "monsoon" added); the cricket mute persists`);
    }
  }
}

async function runCli(argv) {
  const args = parseCliArgs(argv);
  if (args.help || (!args.demo && !args.userId)) {
    console.error(
      [
        "Usage: node recommendation.js --demo",
        "       node recommendation.js <userId> [--queries] [--json] [--profile ./user_profiles.json]",
        "  --demo       simulated multi-day journey, memory only (touches no files)",
        "  --queries    also preview today's personalized query plan",
        "  --json       machine-readable output",
      ].join("\n")
    );
    if (!args.help) globalThis.process.exitCode = 1;
    return;
  }

  try {
    if (args.demo) return await runDemo();

    const store = createFileStore(args.profile ?? DEFAULT_PROFILE_PATH, { log: (...a) => console.error(LOG_PREFIX, ...a) });
    const summary = await getUserTopInterests(args.userId, { store, limit: 15 });
    const plan = args.queries ? await buildPersonalizedQueries(args.userId, undefined, { store }) : null;
    if (!summary.interactionCount) console.error(`${LOG_PREFIX} no recorded interactions for "${args.userId}" in ${store.path}`);

    if (args.json) console.log(JSON.stringify({ profile: summary, plan }, null, 2));
    else {
      printProfile(summary);
      if (plan) {
        console.log("  --- today's query plan");
        printPlan(plan);
      }
    }
  } catch (err) {
    console.error(`${LOG_PREFIX} fatal: ${err?.message || err}`);
    globalThis.process.exitCode = 1;
  }
}

async function isMainModule() {
  const proc = globalThis.process;
  if (!proc?.versions?.node || !proc.argv?.[1]) return false; // e.g. Cloudflare Workers
  try {
    const { pathToFileURL } = await import(NODE_URL);
    return import.meta.url === pathToFileURL(proc.argv[1]).href;
  } catch {
    return false;
  }
}

isMainModule().then((isMain) => {
  if (isMain) return runCli(globalThis.process.argv.slice(2));
});
