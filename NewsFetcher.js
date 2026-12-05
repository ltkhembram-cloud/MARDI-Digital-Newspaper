/**
 * newsFetcher.js — MARDI Digital Newspaper
 * Zero-dependency ES Module news ingestion, cross-source consensus verification,
 * and credit-conserving Tavily context enrichment engine.
 *
 * Runtime: Cloudflare Workers Edge Runtime & Node.js 22+
 */

const RSS_FEEDS = Object.freeze([
  {
    id: "google_india_top",
    name: "Google News India Top Stories",
    defaultSource: "Google News India",
    category: "top_india",
    url: "https://news.google.com/rss?hl=en-IN&gl=IN&ceid=IN:en",
    isAggregator: true,
  },
  {
    id: "google_india_scitech",
    name: "Google News India Science & Tech",
    defaultSource: "Google News Science",
    category: "science_tech",
    url: "https://news.google.com/rss/headlines/section/topic/SCIENCE?hl=en-IN&gl=IN&ceid=IN:en",
    isAggregator: true,
  },
  {
    id: "google_world",
    name: "Google News World",
    defaultSource: "Google News World",
    category: "world",
    url: "https://news.google.com/rss/headlines/section/topic/WORLD?hl=en-IN&gl=IN&ceid=IN:en",
    isAggregator: true,
  },
  {
    id: "bbc_india",
    name: "BBC News India",
    defaultSource: "BBC News",
    category: "top_india",
    url: "https://feeds.bbci.co.uk/news/world/asia/india/rss.xml",
    isAggregator: false,
  },
  {
    id: "the_hindu_national",
    name: "The Hindu National",
    defaultSource: "The Hindu",
    category: "top_india",
    url: "https://www.thehindu.com/news/national/feeder/default.rss",
    isAggregator: false,
  },
]);

const TRUSTED_AUTHORITIES = Object.freeze([
  "bbc",
  "the hindu",
  "indian express",
  "reuters",
  "ndtv",
  "al jazeera",
  "nasa",
  "isro",
]);

const STOP_WORDS = new Set([
  "a", "an", "the", "and", "or", "but", "if", "in", "on", "at", "to", "for",
  "of", "by", "with", "from", "up", "about", "into", "over", "after", "under",
  "between", "out", "against", "during", "without", "before", "around", "among",
  "as", "is", "are", "was", "were", "be", "been", "being", "have", "has", "had",
  "do", "does", "did", "will", "would", "shall", "should", "can", "could", "may",
  "might", "must", "that", "this", "these", "those", "it", "its", "they", "them",
  "their", "he", "him", "his", "she", "her", "we", "our", "you", "your", "who",
  "whom", "which", "what", "when", "where", "why", "how", "all", "any", "both",
  "each", "few", "more", "most", "other", "some", "such", "no", "nor", "not",
  "only", "own", "same", "so", "than", "too", "very", "just", "now", "new",
  "says", "say", "said", "amid", "here", "why", "live", "updates", "update",
  "latest", "watch", "video", "news", "report", "reports", "today", "day",
  "days", "week", "year", "years", "first", "two", "three", "also", "still",
]);

const ALLOWED_SHORT_TOKENS = new Set([
  "ai", "uk", "us", "un", "eu", "pm", "cm", "ev", "it", "5g", "6g", "gp",
  "mp", "up", "tn", "wb", "sc", "hc", "ed", "it", "ia", "op",
]);

const NAMED_HTML_ENTITIES = Object.freeze({
  "&amp;": "&",
  "&quot;": '"',
  "&#39;": "'",
  "&apos;": "'",
  "&lt;": "<",
  "&gt;": ">",
  "&nbsp;": " ",
  "&ndash;": "-",
  "&mdash;": "—",
  "&lsquo;": "'",
  "&rsquo;": "'",
  "&ldquo;": '"',
  "&rdquo;": '"',
  "&hellip;": "...",
});

const FETCH_TIMEOUT_MS = 6000;
const TAVILY_TIMEOUT_MS = 8000;
const MAX_ARTICLE_AGE_MS = 24 * 60 * 60 * 1000;
const FUTURE_SKEW_TOLERANCE_MS = 5 * 60 * 1000;
const JACCARD_DUPLICATE_THRESHOLD = 0.35;
const MAX_FINAL_ARTICLES = 6;
const TAVILY_SEARCH_URL = "https://api.tavily.com/search";
const MAX_TAVILY_QUERY_LENGTH = 360;

/* -------------------------------------------------------------------------- */
/*  Sanitization & XML Parsing Utilities                                      */
/* -------------------------------------------------------------------------- */

function stripCdata(raw) {
  if (!raw) return "";
  return raw.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/gi, "$1");
}

function decodeHtmlEntities(raw) {
  if (!raw) return "";
  return raw
    .replace(
      /&(?:amp|quot|apos|lt|gt|nbsp|ndash|mdash|lsquo|rsquo|ldquo|rdquo|hellip|#39);/gi,
      (match) => NAMED_HTML_ENTITIES[match.toLowerCase()] ?? match
    )
    .replace(/&#(\d+);/g, (_, dec) => {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : "";
    })
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : "";
    });
}

function cleanText(raw) {
  if (!raw) return "";
  let text = stripCdata(String(raw));
  // Pass 1: decode escaped HTML tags (common inside Google News <description>)
  text = decodeHtmlEntities(text);
  // Strip all HTML tags while keeping word separation
  text = text.replace(/<[^>]*>/g, " ");
  // Pass 2: decode any double-encoded entities remaining after tag removal
  text = decodeHtmlEntities(text);
  return text.replace(/\s+/g, " ").trim();
}

function extractTagValue(xmlBlock, tagName) {
  const regex = new RegExp(
    `<${tagName}(?:\\s+[^>]*)?>([\\s\\S]*?)<\\/${tagName}>`,
    "i"
  );
  const match = xmlBlock.match(regex);
  return match ? match[1] : "";
}

function isValidHttpUrl(candidate) {
  if (!candidate) return false;
  try {
    const parsed = new URL(candidate);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

function isGoogleNewsRedirect(urlStr) {
  try {
    const host = new URL(urlStr).hostname.toLowerCase();
    return host === "news.google.com" || host.endsWith(".news.google.com");
  } catch {
    return false;
  }
}

function parseHeadlineAndSource(rawTitle, rawSourceTag, feed) {
  const cleanedTitle = cleanText(rawTitle);
  let source = cleanText(rawSourceTag) || feed.defaultSource;
  let headline = cleanedTitle;

  if (source) {
    const escapedSource = source.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const exactSuffixRegex = new RegExp(
      `\\s+[-–—|]\\s+${escapedSource}\\s*$`,
      "i"
    );
    if (exactSuffixRegex.test(headline)) {
      headline = headline.replace(exactSuffixRegex, "").trim();
    }
  }

  // Fallback for trailing " - Publisher" suffix when <source> tag differs or is absent
  const genericSuffixMatch = headline.match(/\s+[-–—|]\s+([^–—|-]{2,55})$/);
  if (genericSuffixMatch) {
    const candidatePublisher = genericSuffixMatch[1].trim();
    const wordCount = candidatePublisher.split(/\s+/).length;
    const looksLikePublisher =
      wordCount <= 6 && !/[?!.;:]/.test(candidatePublisher);

    if (looksLikePublisher) {
      headline = headline.slice(0, genericSuffixMatch.index).trim();
      if (feed.isAggregator && (!rawSourceTag || source === feed.defaultSource)) {
        source = candidatePublisher;
      }
    }
  }

  return {
    headline: headline || cleanedTitle,
    source: source || feed.defaultSource,
  };
}

function cleanRssSummary(rawDescription, headline, source) {
  let summary = cleanText(rawDescription);
  if (!summary) return "";

  // Remove redundant publisher suffix or exact headline echo from Google News descriptions
  if (source) {
    const escapedSource = source.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    summary = summary
      .replace(new RegExp(`\\s+[-–—|]?\\s*${escapedSource}\\s*$`, "i"), "")
      .trim();
  }

  const normSummary = summary.toLowerCase().replace(/[^a-z0-9]+/g, "");
  const normHeadline = headline.toLowerCase().replace(/[^a-z0-9]+/g, "");
  if (!summary || normSummary === normHeadline) {
    return headline;
  }

  return summary;
}

function parseRssFeed(xmlText, feed, nowMs) {
  const articles = [];
  const itemRegex = /<item\b[^>]*>([\s\S]*?)<\/item>/gi;
  let match;

  while ((match = itemRegex.exec(xmlText)) !== null) {
    const block = match[1];
    const rawTitle = extractTagValue(block, "title");
    const rawLink = cleanText(extractTagValue(block, "link"));
    const rawDescription = extractTagValue(block, "description");
    const rawPubDate =
      extractTagValue(block, "pubDate") || extractTagValue(block, "dc:date");
    const rawSource = extractTagValue(block, "source");

    if (!rawTitle || !isValidHttpUrl(rawLink)) continue;

    const publishedMs = Date.parse(cleanText(rawPubDate));
    if (!Number.isFinite(publishedMs)) continue;

    const ageMs = nowMs - publishedMs;
    if (ageMs > MAX_ARTICLE_AGE_MS || publishedMs > nowMs + FUTURE_SKEW_TOLERANCE_MS) {
      continue;
    }

    const { headline, source } = parseHeadlineAndSource(rawTitle, rawSource, feed);
    if (!headline || headline.length < 12) continue;

    const rawSummary = cleanRssSummary(rawDescription, headline, source);

    articles.push({
      category: feed.category,
      headline,
      raw_summary: rawSummary || headline,
      source,
      publishedMs,
      publishedAt: new Date(publishedMs).toISOString(),
      link: rawLink,
    });
  }

  return articles;
}

/* -------------------------------------------------------------------------- */
/*  Tier 1 — Concurrent Multi-Source RSS Ingestion                            */
/* -------------------------------------------------------------------------- */

async function fetchSingleFeed(feed, nowMs) {
  const response = await fetch(feed.url, {
    method: "GET",
    headers: {
      "User-Agent":
        "Mozilla/5.0 (compatible; MARDI-Digital-Newspaper/1.0; +https://mardi.news)",
      Accept:
        "application/rss+xml, application/xml, text/xml;q=0.9, */*;q=0.8",
    },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });

  if (!response.ok) {
    throw new Error(`HTTP ${response.status} from ${feed.name}`);
  }

  const xmlText = await response.text();
  return parseRssFeed(xmlText, feed, nowMs);
}

async function ingestRssFeeds(nowMs) {
  const settled = await Promise.allSettled(
    RSS_FEEDS.map((feed) => fetchSingleFeed(feed, nowMs))
  );

  const collected = [];
  for (let i = 0; i < settled.length; i++) {
    const outcome = settled[i];
    if (outcome.status === "fulfilled") {
      collected.push(...outcome.value);
    } else {
      console.warn(
        `[newsFetcher] RSS feed skipped (${RSS_FEEDS[i].name}): ${
          outcome.reason?.message || outcome.reason
        }`
      );
    }
  }

  return collected;
}

/* -------------------------------------------------------------------------- */
/*  Tier 2 — Cross-Source Consensus, Deduplication & Authority Ranking        */
/* -------------------------------------------------------------------------- */

function normalizePublisherKey(publisher) {
  return String(publisher || "")
    .toLowerCase()
    .replace(/^the\s+/i, "")
    .replace(/\.(com|in|org|co\.uk|net)\b/gi, "")
    .replace(/\bnews\b/gi, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function isTrustedAuthority(publisher) {
  const normalized = String(publisher || "").toLowerCase();
  return TRUSTED_AUTHORITIES.some((authority) => normalized.includes(authority));
}

function tokenizeSignificantWords(text) {
  const tokens = new Set();
  if (!text) return tokens;

  const cleaned = String(text)
    .toLowerCase()
    .replace(/['’]s\b/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();

  if (!cleaned) return tokens;

  for (const rawWord of cleaned.split(" ")) {
    if (!rawWord || STOP_WORDS.has(rawWord)) continue;
    const isNumber = /^\d+$/.test(rawWord);
    if (
      rawWord.length >= 3 ||
      isNumber ||
      ALLOWED_SHORT_TOKENS.has(rawWord)
    ) {
      tokens.add(rawWord);
    }
  }

  return tokens;
}

function jaccardSimilarity(setA, setB) {
  if (!setA.size || !setB.size) return 0;
  let intersection = 0;
  const [smaller, larger] = setA.size <= setB.size ? [setA, setB] : [setB, setA];

  for (const token of smaller) {
    if (larger.has(token)) intersection++;
  }

  const union = setA.size + setB.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

function pickBetterRepresentative(current, candidate) {
  const scoreItem = (item) => {
    let score = 0;
    if (isTrustedAuthority(item.source)) score += 40;
    if (!isGoogleNewsRedirect(item.link)) score += 25;
    if (item.raw_summary && item.raw_summary !== item.headline) score += 15;
    score += Math.min(item.raw_summary.length, 240) / 24;
    return score;
  };

  const currentScore = scoreItem(current);
  const candidateScore = scoreItem(candidate);
  if (candidateScore !== currentScore) {
    return candidateScore > currentScore ? candidate : current;
  }
  return candidate.publishedMs > current.publishedMs ? candidate : current;
}

function resolveClusterCategory(existingCategory, incomingCategory) {
  // Preserve specific section tags when a story overlaps across broad and topic feeds
  if (existingCategory === "science_tech" || incomingCategory === "science_tech") {
    return "science_tech";
  }
  if (existingCategory === "world" || incomingCategory === "world") {
    return "world";
  }
  return "top_india";
}

function deduplicateAndRank(rawItems, nowMs) {
  // Sort newest and highest-authority first to form stable cluster centroids
  const ordered = [...rawItems].sort((a, b) => {
    const authDiff =
      Number(isTrustedAuthority(b.source)) - Number(isTrustedAuthority(a.source));
    if (authDiff !== 0) return authDiff;
    return b.publishedMs - a.publishedMs;
  });

  const clusters = [];

  for (const item of ordered) {
    const itemTokens = tokenizeSignificantWords(item.headline);
    if (itemTokens.size < 2) continue;

    const itemPublisherKey = normalizePublisherKey(item.source);
    let matchedCluster = null;
    let bestSimilarity = 0;

    for (const cluster of clusters) {
      const sameLink =
        !isGoogleNewsRedirect(item.link) && item.link === cluster.primary.link;
      const similarity = sameLink
        ? 1
        : jaccardSimilarity(itemTokens, cluster.centroidTokens);

      if (similarity >= JACCARD_DUPLICATE_THRESHOLD && similarity > bestSimilarity) {
        bestSimilarity = similarity;
        matchedCluster = cluster;
      }
    }

    if (matchedCluster) {
      if (!matchedCluster.publishersByKey.has(itemPublisherKey)) {
        matchedCluster.publishersByKey.set(itemPublisherKey, item.source);
      }
      matchedCluster.primary = pickBetterRepresentative(
        matchedCluster.primary,
        item
      );
      matchedCluster.category = resolveClusterCategory(
        matchedCluster.category,
        item.category
      );
      if (item.publishedMs > matchedCluster.latestPublishedMs) {
        matchedCluster.latestPublishedMs = item.publishedMs;
      }
    } else {
      const publishersByKey = new Map([[itemPublisherKey, item.source]]);
      clusters.push({
        primary: item,
        category: item.category,
        centroidTokens: itemTokens,
        publishersByKey,
        latestPublishedMs: item.publishedMs,
      });
    }
  }

  const ranked = clusters.map((cluster) => {
    const publishers = Array.from(cluster.publishersByKey.values());
    // Ensure primary publisher appears first in corroborated_by
    const primaryKey = normalizePublisherKey(cluster.primary.source);
    const corroboratedBy = [
      cluster.primary.source,
      ...publishers.filter((pub) => normalizePublisherKey(pub) !== primaryKey),
    ];

    const verifiedMultiSource = corroboratedBy.length >= 2;
    const trustedCount = corroboratedBy.filter(isTrustedAuthority).length;
    const ageMs = Math.max(0, nowMs - cluster.latestPublishedMs);
    const recencyScore = Math.max(0, 20 * (1 - ageMs / MAX_ARTICLE_AGE_MS));

    let rankScore = recencyScore;
    if (verifiedMultiSource) {
      rankScore += 100 + (corroboratedBy.length - 1) * 35;
    }
    if (isTrustedAuthority(cluster.primary.source)) {
      rankScore += 30;
    }
    rankScore += Math.min(trustedCount, 3) * 12;
    if (!isGoogleNewsRedirect(cluster.primary.link)) {
      rankScore += 8;
    }
    if (
      cluster.primary.raw_summary &&
      cluster.primary.raw_summary !== cluster.primary.headline
    ) {
      rankScore += 6;
    }

    return {
      category: cluster.category,
      headline: cluster.primary.headline,
      raw_summary: cluster.primary.raw_summary,
      verified_context: cluster.primary.raw_summary,
      source: cluster.primary.source,
      corroborated_by: corroboratedBy,
      verified_multi_source: verifiedMultiSource,
      publishedAt: new Date(cluster.latestPublishedMs).toISOString(),
      link: cluster.primary.link,
      _tokens: tokenizeSignificantWords(cluster.primary.headline),
      _rankScore: rankScore,
    };
  });

  ranked.sort((a, b) => b._rankScore - a._rankScore);

  // Final serious-news filter + 2-2-2 category balanced distinctness pass
  const GOSSIP_REGEX = /\b(box office|box-office|boxoffice|movie review|film review|trailer|teaser|bollywood|ott release|bigg boss|celebrity|horoscope|astrology|rashifal|box office collection)\b/i;
  const cleanRanked = ranked.filter(
    (story) => !GOSSIP_REGEX.test(`${story.headline || ""} ${story.raw_summary || ""}`)
  );

  const selected = [];
  const used = new Set();
  const quotas = [
    { cat: "top_india", max: 2 },
    { cat: "science_tech", max: 2 },
    { cat: "world", max: 2 },
  ];

  // ধাপ ১: প্রতিটি ক্যাটাগরি থেকে বাধ্যতামূলক ২টি করে আলাদা সিরিয়াস খবর নেওয়া
  for (const { cat, max } of quotas) {
    let taken = 0;
    for (const story of cleanRanked) {
      if (selected.length >= MAX_FINAL_ARTICLES || taken >= max) break;
      if (story.category !== cat || used.has(story)) continue;
      const tooClose = selected.some(
        (existing) => jaccardSimilarity(story._tokens, existing._tokens) >= 0.3
      );
      if (!tooClose) {
        selected.push(story);
        used.add(story);
        taken++;
      }
    }
  }

  // ধাপ ২: কোনো ক্যাটাগরিতে ২টির কম খবর থাকলে বাকি সেরা সিরিয়াস খবর দিয়ে ৬টি পূর্ণ করা
  for (const story of cleanRanked) {
    if (selected.length >= MAX_FINAL_ARTICLES) break;
    if (used.has(story)) continue;
    const tooClose = selected.some(
      (existing) => jaccardSimilarity(story._tokens, existing._tokens) >= 0.3
    );
    if (!tooClose) {
      selected.push(story);
      used.add(story);
    }
  }

  return selected;
}

/* -------------------------------------------------------------------------- */
/*  Tier 3 — Credit-Conserving Tavily API Deep Context Enrichment             */
/* -------------------------------------------------------------------------- */

function resolveTavilyApiKey(explicitKey) {
  if (typeof explicitKey === "string" && explicitKey.trim()) {
    return explicitKey.trim();
  }
  if (
    typeof process !== "undefined" &&
    process?.env &&
    typeof process.env.TAVILY_API_KEY === "string" &&
    process.env.TAVILY_API_KEY.trim()
  ) {
    return process.env.TAVILY_API_KEY.trim();
  }
  return null;
}

function buildConsolidatedQuery(stories) {
  // Enrich top 4 verified headlines inside a single credit-conserving query (<= 360 chars)
  const targetStories = stories.slice(0, 4);
  const segments = [];

  for (const story of targetStories) {
    const compactWords = story.headline
      .replace(/['’]s\b/g, "")
      .replace(/[^a-zA-Z0-9\s-]/g, " ")
      .split(/\s+/)
      .filter((w) => {
        const lower = w.toLowerCase();
        return (
          w.length >= 2 &&
          !STOP_WORDS.has(lower) &&
          (w.length >= 3 || /^\d+$/.test(w) || ALLOWED_SHORT_TOKENS.has(lower))
        );
      })
      .slice(0, 6);

    if (compactWords.length > 0) {
      segments.push(compactWords.join(" "));
    }
  }

  let query = segments.join(" | ");
  if (query.length > MAX_TAVILY_QUERY_LENGTH) {
    query = query
      .slice(0, MAX_TAVILY_QUERY_LENGTH)
      .replace(/\s+\S*$/, "")
      .trim();
  }

  return query;
}

function truncateCleanly(text, maxLength = 650) {
  const cleaned = cleanText(text);
  if (cleaned.length <= maxLength) return cleaned;

  const sliced = cleaned.slice(0, maxLength);
  const lastSentenceEnd = Math.max(
    sliced.lastIndexOf(". "),
    sliced.lastIndexOf("? "),
    sliced.lastIndexOf("! ")
  );

  if (lastSentenceEnd > maxLength * 0.55) {
    return sliced.slice(0, lastSentenceEnd + 1).trim();
  }
  return `${sliced.replace(/\s+\S*$/, "").trim()}...`;
}

function scoreTavilyMatch(storyTokens, resultTitleTokens, resultBodyTokens) {
  if (!storyTokens.size) return { matched: false, score: 0 };

  let titleOverlap = 0;
  let combinedOverlap = 0;

  for (const token of storyTokens) {
    const inTitle = resultTitleTokens.has(token);
    const inBody = resultBodyTokens.has(token);
    if (inTitle) titleOverlap++;
    if (inTitle || inBody) combinedOverlap++;
  }

  const titleJaccard = jaccardSimilarity(storyTokens, resultTitleTokens);
  const storyCoverage = combinedOverlap / storyTokens.size;

  const matched =
    combinedOverlap >= 2 &&
    (titleJaccard >= 0.22 ||
      (titleOverlap >= 2 && storyCoverage >= 0.4) ||
      storyCoverage >= 0.55);

  const score = titleJaccard * 2 + storyCoverage + titleOverlap * 0.15;
  return { matched, score, titleJaccard, storyCoverage };
}

async function enrichWithTavily(stories, tavilyApiKey) {
  const apiKey = resolveTavilyApiKey(tavilyApiKey);
  if (!apiKey || stories.length === 0) {
    return stories;
  }

  const query = buildConsolidatedQuery(stories);
  if (!query) return stories;

  let tavilyResults = [];

  try {
    const response = await fetch(TAVILY_SEARCH_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        query,
        topic: "news",
        search_depth: "basic",
        time_range: "day",
        max_results: 6,
        include_answer: false,
        exclude_domains: ["linkedin.com", "imdb.com", "instagram.com", "facebook.com", "youtube.com", "zoominfo.com", "crunchbase.com"],
        include_raw_content: false,
      }),
      signal: AbortSignal.timeout(TAVILY_TIMEOUT_MS),
    });

    if (!response.ok) {
      console.warn(
        `[newsFetcher] Tavily enrichment skipped (HTTP ${response.status}); returning RSS-verified stories.`
      );
      return stories;
    }

    const payload = await response.json();
    if (Array.isArray(payload?.results)) {
      tavilyResults = payload.results.map((entry) => ({
        title: cleanText(entry?.title || ""),
        url: isValidHttpUrl(entry?.url) ? entry.url : "",
        content: cleanText(entry?.content || ""),
        publishedDate: entry?.published_date || "",
        titleTokens: tokenizeSignificantWords(entry?.title || ""),
        bodyTokens: tokenizeSignificantWords(entry?.content || ""),
      }));
    }
  } catch (err) {
    console.warn(
      `[newsFetcher] Tavily enrichment failed (${
        err?.message || err
      }); falling back to RSS summaries.`
    );
    return stories;
  }

  if (tavilyResults.length === 0) {
    return stories;
  }

  // Match Tavily excerpts back to the top 5 RSS stories
  const enrichLimit = Math.min(stories.length, 5);

  for (let i = 0; i < enrichLimit; i++) {
    const story = stories[i];
    const matches = [];

    for (const result of tavilyResults) {
      if (!result.content) continue;
      const evaluation = scoreTavilyMatch(
        story._tokens,
        result.titleTokens,
        result.bodyTokens
      );
      if (evaluation.matched) {
        matches.push({ result, evaluation });
      }
    }

    if (matches.length === 0) continue;

    matches.sort((a, b) => b.evaluation.score - a.evaluation.score);
    const bestMatches = matches.slice(0, 2);

    const excerpts = bestMatches
      .map((m) => truncateCleanly(m.result.content, 420))
      .filter(Boolean);

    if (excerpts.length > 0) {
      story.verified_context = truncateCleanly(excerpts.join(" "), 800);
    }

    // Upgrade opaque Google News redirect URLs to a verified direct article URL on high-confidence match
    const topMatch = bestMatches[0];
    if (
      isGoogleNewsRedirect(story.link) &&
      topMatch.result.url &&
      (topMatch.evaluation.titleJaccard >= 0.35 ||
        topMatch.evaluation.storyCoverage >= 0.6)
    ) {
      story.link = topMatch.result.url;
    }
  }

  return stories;
}

/* -------------------------------------------------------------------------- */
/*  Public API                                                                */
/* -------------------------------------------------------------------------- */

/**
 * Fetches, verifies, deduplicates, ranks, and optionally enriches live news.
 *
 * @param {string|null} [tavilyApiKey=null] Optional Tavily API key (falls back to process.env.TAVILY_API_KEY in Node.js)
 * @returns {Promise<Array<{
 *   id: number,
 *   category: "top_india" | "science_tech" | "world",
 *   headline: string,
 *   raw_summary: string,
 *   verified_context: string,
 *   source: string,
 *   corroborated_by: string[],
 *   verified_multi_source: boolean,
 *   publishedAt: string,
 *   link: string
 * }>>}
 */
export async function fetchVerifiedNews(tavilyApiKey = null) {
  const nowMs = Date.now();

  // Tier 1: Concurrent RSS Ingestion (zero credits, 6s timeout per feed)
  const rawStories = await ingestRssFeeds(nowMs);
  if (rawStories.length === 0) {
    return [];
  }

  // Tier 2: Cross-Source Consensus, Deduplication & Authority Ranking
  const topStories = deduplicateAndRank(rawStories, nowMs);

  // Tier 3: Credit-Conserving Tavily Context Enrichment (graceful fallback)
  const enrichedStories = await enrichWithTavily(topStories, tavilyApiKey);

  // Strip internal scoring/token fields and enforce strict output schema
  return enrichedStories.map((story, index) => ({
    id: index + 1,
    category: story.category,
    headline: story.headline,
    raw_summary: story.raw_summary,
    verified_context:
      story.verified_context &&
      !/(LinkedIn:|Headquarters:|Company type:|Industry codes:|Current role:|followers|Privately Held|SIC \d+|NAICS \d+)/i.test(
        story.verified_context
      )
        ? story.verified_context
        : story.raw_summary || story.headline,
    source: story.source,
    corroborated_by: story.corroborated_by,
    verified_multi_source: story.verified_multi_source,
    publishedAt: story.publishedAt,
    link: story.link,
  }));
}

/* -------------------------------------------------------------------------- */
/*  Safe CLI Test Harness (Node.js 22+ / Google Colab; No-op on Workers)      */
/* -------------------------------------------------------------------------- */

function isDirectCliExecution() {
  if (
    typeof process === "undefined" ||
    !Array.isArray(process.argv) ||
    typeof process.argv[1] !== "string"
  ) {
    return false;
  }
  try {
    const modulePath = decodeURIComponent(new URL(import.meta.url).pathname);
    const argvPath = process.argv[1].replace(/\\/g, "/");
    return (
      modulePath === argvPath ||
      modulePath.endsWith(`/${argvPath}`) ||
      modulePath.endsWith(argvPath)
    );
  } catch {
    return false;
  }
}

if (isDirectCliExecution()) {
  const startedAt = Date.now();
  const hasTavilyKey = Boolean(resolveTavilyApiKey(null));

  console.error(
    `[MARDI newsFetcher] Running live verification (Tavily enrichment: ${
      hasTavilyKey ? "ENABLED" : "RSS-ONLY FALLBACK"
    })...`
  );

  fetchVerifiedNews()
    .then((verifiedNews) => {
      const elapsedMs = Date.now() - startedAt;
      console.error(
        `[MARDI newsFetcher] Completed in ${elapsedMs}ms — ${verifiedNews.length} verified stories returned.`
      );
      console.log(JSON.stringify(verifiedNews, null, 2));
    })
    .catch((err) => {
      console.error("[MARDI newsFetcher] Fatal test error:", err);
      if (typeof process !== "undefined" && typeof process.exit === "function") {
        process.exit(1);
      }
    });
}