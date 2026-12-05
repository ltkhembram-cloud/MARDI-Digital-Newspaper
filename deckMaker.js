/**
 * deckMaker.js
 * MARDI Digital Newspaper — Broadsheet Designer & PDF Press
 *
 * Takes the edition JSON produced by editorialBrain.js and publishes it as
 *   1. MARDI_Digital_Newspaper.html  (self-contained, print-ready broadsheet)
 *   2. MARDI_Digital_Newspaper.pdf   (via system Chrome/Chromium, headless)
 *
 * Runtime : Node.js 22+ on Linux / Colab / Raspberry Pi (macOS & Windows work too).
 * Deps    : none (no npm packages). Needs ONE system browser for the PDF step:
 *           google-chrome, chromium or chromium-browser. Without one, the HTML is
 *           still written and clear install guidance is printed.
 *
 * Layout (A4 portrait)
 *   Page 1      Front page: masthead, issue metadata, engine badge, executive
 *               index grouped by section, how-to-read legend, vocabulary preview
 *   Page 2..n   Story dossiers, two per page, five pillars each
 *   Last page   The MARDI Vocabulary Lab + colophon
 *   Text auto-fits: a tiny script in the HTML picks the largest font size at
 *   which each page's content fits (never clipping; if even the floor size is not
 *   enough, the page spills onto an extra sheet instead of losing text).
 *
 * Fonts: Playfair Display, Source Serif 4 and Noto Sans Bengali are downloaded
 * once from Google Fonts and embedded in the HTML as data URIs (cached in the OS
 * temp dir). Offline, the page falls back to installed fonts.
 *
 * Usage (module)
 *   import { buildNewspaperPdf } from "./deckMaker.js";
 *   const { htmlPath, pdfPath, pageCountEstimate } =
 *     await buildNewspaperPdf(edition, "./MARDI_Digital_Newspaper.pdf");
 *
 * Usage (CLI / Google Colab / Raspberry Pi)
 *   node deckMaker.js                  # ./edition_output.json, else generates one
 *   node deckMaker.js edition.json -o out/today.pdf
 *   node deckMaker.js --fresh          # ignore edition_output.json, regenerate
 *   node deckMaker.js --save-edition   # keep a generated edition as edition_output.json
 *   CHROME_BIN=/path/to/chrome node deckMaker.js
 */

import { execFile } from "node:child_process";
import { constants as fsConstants, existsSync, realpathSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const LOG = "[deckMaker]";
const log = (...args) => console.error(LOG, ...args);

const MASTHEAD_TITLE = "MARDI DIGITAL NEWSPAPER";
const SUBTITLE = "First-Principles Intelligence • Science, Geopolitics & Academic Synthesis";
const COLOPHON =
  "Generated autonomously by MARDI Engine — Mardi’s Advanced Research & Deep Tech Invention";
const DEFAULT_PDF_PATH = "./MARDI_Digital_Newspaper.pdf";
const DEFAULT_TIME_ZONE = "Asia/Kolkata";

const PAGE_W_MM = 210;
const PAGE_H_MM = 296.4; // A4 minus a hair, so rounding never spawns a blank sheet

const SECTION_ORDER = ["TOP INDIA", "SCIENCE & TECH", "WORLD"];

/* -------------------------------------------------------------------------- */
/*  Text safety                                                               */
/* -------------------------------------------------------------------------- */

const HTML_ENTITIES = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
// Strips characters that are illegal in HTML/XML. ZWNJ/ZWJ (U+200C/D) are kept: Bengali needs them.
const CONTROL_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\uFFFE\uFFFF]/g;

function esc(value) {
  return String(value ?? "")
    .replace(CONTROL_CHARS, "")
    .replace(/[&<>"']/g, (ch) => HTML_ENTITIES[ch]);
}

/** Collapses whitespace in a model/user string; accepts strings, numbers, arrays. */
function str(value) {
  if (value == null) return "";
  if (Array.isArray(value)) return value.map(str).filter(Boolean).join(" ");
  if (typeof value === "string" || typeof value === "number") {
    return String(value).replace(/\s+/g, " ").trim();
  }
  return "";
}

const text = (value) => esc(str(value));
const bn = (value) => `<span lang="bn">${text(value)}</span>`;
const pad2 = (n) => String(n).padStart(2, "0");

function sourceName(value) {
  if (value && typeof value === "object") return str(value.name ?? value.title ?? value.domain);
  return str(value);
}

function safeUrl(value) {
  const raw = str(value);
  if (!raw) return "";
  try {
    const url = new URL(raw);
    return url.protocol === "http:" || url.protocol === "https:" ? url.href : "";
  } catch {
    return "";
  }
}

function hostOf(url) {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return "";
  }
}

/** Escapes, then turns "->" / "→" in a causal chain into a drawn arrow (font-independent). */
function chainHtml(value) {
  return text(value).replace(
    /\s*(?:-{1,2}&gt;|=&gt;|→|⇒)\s*/g,
    ' <svg class="arr" viewBox="0 0 16 8" aria-hidden="true"><path d="M0 4H14M10.6 .9L14 4 10.6 7.1" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/></svg> '
  );
}

function excerpt(value, max = 300) {
  const s = str(value);
  if (s.length <= max) return s;
  let out = "";
  for (const sentence of s.split(/(?<=[.!?])\s+/)) {
    const next = out ? `${out} ${sentence}` : sentence;
    if (next.length > max) break;
    out = next;
  }
  if (out) return out;
  const cut = s.slice(0, max);
  const space = cut.lastIndexOf(" ");
  return `${(space > max * 0.6 ? cut.slice(0, space) : cut).replace(/[\s,;:–—-]+$/, "")}…`;
}

/* -------------------------------------------------------------------------- */
/*  Edition normalisation & page plan                                         */
/* -------------------------------------------------------------------------- */

function sectionLabel(category) {
  const c = category.toLowerCase();
  if (/india|national|domestic/.test(c)) return SECTION_ORDER[0];
  if (/science|tech|innovation|space|research|\bai\b/.test(c)) return SECTION_ORDER[1];
  if (/world|global|international|geopolit|foreign/.test(c)) return SECTION_ORDER[2];
  return category.toUpperCase();
}

function normalizeStory(raw, index) {
  const p2 = raw.pillar_2_first_principles ?? {};
  const p3 = raw.pillar_3_second_order_ripple ?? {};
  const p5 = raw.pillar_5_academic_edge ?? {};
  const category = str(raw.category) || "General";
  return {
    id: raw.id ?? `story-${index + 1}`,
    category,
    section: sectionLabel(category),
    headline: str(raw.headline) || "Untitled story",
    source: sourceName(raw.source),
    link: safeUrl(raw.link),
    multi: Boolean(raw.verified_multi_source),
    degraded: raw.analysis_status === "degraded",
    p1: str(raw.pillar_1_core_signal),
    driver: str(p2.fundamental_driver),
    chain: str(p2.causal_chain),
    constraint: str(p2.hidden_constraint),
    shortTerm: str(p3.short_term_0_6_months),
    longTerm: str(p3.long_term_2_5_years),
    paradox: str(raw.pillar_4_future_paradox),
    subject: str(p5.subject),
    topic: str(p5.syllabus_topic),
    points: (Array.isArray(p5.takeaway_points) ? p5.takeaway_points : []).map(str).filter(Boolean),
  };
}

function normalizeEdition(editionData) {
  if (!editionData || typeof editionData !== "object") {
    throw new TypeError("buildNewspaperPdf expects the JSON object produced by editorialBrain.js");
  }
  const stories = (Array.isArray(editionData.stories) ? editionData.stories : [])
    .filter((s) => s && typeof s === "object")
    .map(normalizeStory);
  if (stories.length === 0) throw new Error("The edition contains no stories to publish");

  const vocabulary = (Array.isArray(editionData.vocabulary_lab) ? editionData.vocabulary_lab : [])
    .filter((v) => v && typeof v === "object")
    .map((v) => ({
      word: str(v.word),
      pos: str(v.part_of_speech),
      bnMeaning: str(v.bengali_meaning),
      definition: str(v.contextual_definition),
      sentence: str(v.newspaper_sentence),
      bnSentence: str(v.bengali_translation),
    }))
    .filter((v) => v.word);

  const meta = editionData.edition_metadata ?? {};
  return {
    generatedAt: str(meta.generated_at),
    engine: str(meta.engine_used) || "unspecified",
    stories,
    vocabulary,
  };
}

/** Groups stories by section, numbers them in reading order and assigns pages. */
function planEdition(edition) {
  const buckets = new Map(SECTION_ORDER.map((label) => [label, []]));
  for (const story of edition.stories) {
    if (!buckets.has(story.section)) buckets.set(story.section, []);
    buckets.get(story.section).push(story);
  }
  const groups = [];
  const ordered = [];
  for (const [label, items] of buckets) {
    if (!items.length) continue;
    groups.push({ label, items });
    ordered.push(...items);
  }
  ordered.forEach((story, i) => {
    story.no = i + 1;
    story.page = 2 + Math.floor(i / 2);
  });
  const storyPages = Math.ceil(ordered.length / 2);
  return { groups, ordered, storyPages, vocabPage: 2 + storyPages, totalPages: storyPages + 2 };
}

function isValidZone(zone) {
  try {
    new Intl.DateTimeFormat("en", { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

function describeDate(iso, timeZone) {
  let when = new Date(iso);
  if (Number.isNaN(when.getTime())) when = new Date();
  const zone = isValidZone(timeZone) ? timeZone : "UTC";
  const fmt = (opts) => new Intl.DateTimeFormat("en-IN", { timeZone: zone, ...opts });
  const parts = Object.fromEntries(
    fmt({ year: "numeric", month: "2-digit", day: "2-digit" })
      .formatToParts(when)
      .map((p) => [p.type, p.value])
  );
  return {
    long: fmt({ weekday: "long", day: "numeric", month: "long", year: "numeric" }).format(when),
    time: fmt({ hour: "2-digit", minute: "2-digit", hour12: false, timeZoneName: "short" }).format(when),
    issueId: `MDN-${parts.year}${parts.month}${parts.day}`,
  };
}

/* -------------------------------------------------------------------------- */
/*  HTML building blocks                                                      */
/* -------------------------------------------------------------------------- */

const ICON_CHECK =
  '<svg class="ico" viewBox="0 0 12 12" aria-hidden="true"><circle cx="6" cy="6" r="6" fill="currentColor"/><path d="M3.2 6.2l1.9 1.9 3.7-3.9" fill="none" stroke="#fff" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>';
const ICON_RING =
  '<svg class="ico" viewBox="0 0 12 12" aria-hidden="true"><circle cx="6" cy="6" r="4.4" fill="none" stroke="currentColor" stroke-width="1.6"/></svg>';

const sourceBadge = (s) =>
  s.source ? `<span class="badge"><b>Source</b>${text(s.source)}</span>` : "";

const verifyBadge = (s) =>
  s.multi
    ? `<span class="badge ok">${ICON_CHECK}Multi-source verified</span>`
    : `<span class="badge warn">${ICON_RING}Single source</span>`;

const notAvailable = '<span class="na">Not available for this story.</span>';
const orNA = (value, render = text) => (value ? render(value) : notAvailable);

function renderRunHead(pageNo, midText) {
  return `<header class="runhead"><span class="rh-brand">${esc(MASTHEAD_TITLE)}</span><span class="rh-mid">${text(midText)}</span><span class="rh-pg">Page ${pageNo}</span></header>`;
}

function renderRunFoot(pageNo, total, dateLong) {
  return `<footer class="runfoot"><span>${text(dateLong)}</span><span>First-Principles Intelligence</span><span>${pageNo} / ${total}</span></footer>`;
}

function renderStoryBody(s) {
  if (s.degraded) {
    return `<section class="p1"><div class="sec-t"><span class="n">1</span>Core Signal</div><p>${orNA(s.p1)}</p></section>
    <div class="degraded">Deep analysis is unavailable for this story: the editorial engines could not complete it for this edition.</div>`;
  }

  const academicBadge =
    s.subject || s.topic
      ? `<div class="acad">${s.subject ? `<span>${text(s.subject)}</span>` : ""}${
          s.subject && s.topic ? '<span class="sep">•</span>' : ""
        }${s.topic ? `<span>${text(s.topic)}</span>` : ""}</div>`
      : "";
  const takeaways = s.points.length
    ? `<ul>${s.points.map((p) => `<li>${text(p)}</li>`).join("")}</ul>`
    : `<p>${notAvailable}</p>`;

  return `<section class="p1"><div class="sec-t"><span class="n">1</span>Core Signal</div><p>${orNA(s.p1)}</p></section>
    <section class="p2"><div class="sec-t"><span class="n">2</span>First Principles Mechanics</div>
      <div class="rows">
        <div class="row"><div class="lab">Fundamental Driver</div><p>${orNA(s.driver)}</p></div>
        <div class="row"><div class="lab">Causal Chain</div><p>${orNA(s.chain, chainHtml)}</p></div>
        <div class="row"><div class="lab">Hidden Constraint</div><p>${orNA(s.constraint)}</p></div>
      </div>
    </section>
    <section class="p3w"><div class="sec-t"><span class="n">3</span>Ripple Effects</div>
      <div class="p3">
        <div class="c s"><h4><span>0–6 Months</span><span>Short-Term</span></h4><p>${orNA(s.shortTerm)}</p></div>
        <div class="c l"><h4><span>2–5 Years</span><span>Long-Term</span></h4><p>${orNA(s.longTerm)}</p></div>
      </div>
    </section>
    <div class="row2">
      <section class="p4"><div class="sec-t"><span class="n">4</span>Future Paradox</div><p>${orNA(s.paradox)}</p></section>
      <section class="p5"><div class="sec-t"><span class="n">5</span>Academic Edge · Madhyamik 2027</div>${academicBadge}${takeaways}</section>
    </div>`;
}

function renderStory(s) {
  const host = hostOf(s.link);
  const link = host
    ? `<a class="s-link" href="${esc(s.link)}">${esc(host)}</a>`
    : "";
  return `<article class="story" id="story-${s.no}">
    <header class="s-head">
      <div class="s-meta"><span class="pill">${text(s.section)}</span>${sourceBadge(s)}${verifyBadge(s)}${link}<span class="s-no">No. ${pad2(s.no)}</span></div>
      <h2 class="headline">${text(s.headline)}</h2>
    </header>
    ${renderStoryBody(s)}
  </article>`;
}

const METHOD_NOTE = `<aside class="note"><div><h3>A note on method</h3>
  <p>Reported facts in every dossier come only from the verified context gathered for that story. The analysis built on top of it, covering mechanisms, ripple effects and paradoxes, is reasoned inference rather than reporting. Stories marked “Single source” rest on one outlet so far.</p></div></aside>`;

function renderStoryPage(stories, pageNo, plan, dateLong) {
  const sections = [...new Set(stories.map((s) => s.section))].join("  ·  ");
  const cards = stories.map(renderStory).join("\n");
  return `<section class="page story-page">
  ${renderRunHead(pageNo, sections)}
  <div class="stack fit" data-items=".story" data-min="6.2" data-max="9.6">
    ${cards}
    ${stories.length === 1 ? METHOD_NOTE : ""}
  </div>
  ${renderRunFoot(pageNo, plan.totalPages, dateLong)}
</section>`;
}

const LEGEND = [
  ["Core Signal", "what happened, stripped of noise"],
  ["First Principles", "why, down to incentives and constraints"],
  ["Ripple Effects", "what follows in 0–6 months and 2–5 years"],
  ["Future Paradox", "the blind spot the headlines missed"],
  ["Academic Edge", "the syllabus concept behind the story"],
];

function renderFrontPage(edition, plan, when) {
  const verified = edition.stories.filter((s) => s.multi).length;
  const index = plan.groups
    .map(
      (group) =>
        `<h3 class="idx-cat">${text(group.label)}</h3>` +
        group.items
          .map(
            (s) => `<article class="idx-item">
      <div class="idx-meta"><span class="idx-no">${pad2(s.no)}</span>${sourceBadge(s)}${verifyBadge(s)}<span class="idx-pg">p. ${s.page}</span></div>
      <h3><a href="#story-${s.no}">${text(s.headline)}</a></h3>
      <p>${s.p1 ? text(excerpt(s.p1, 300)) : "Analysis unavailable for this story."}</p>
    </article>`
          )
          .join("")
    )
    .join("\n");

  const legend = LEGEND.map(
    ([title, desc], i) => `<li><b>${i + 1}</b><span><strong>${text(title)}</strong> ${text(desc)}</span></li>`
  ).join("");

  const chips = edition.vocabulary.length
    ? edition.vocabulary
        .map((v) => `<span class="chip"><b>${text(v.word)}</b>${v.bnMeaning ? ` ${bn(v.bnMeaning)}` : ""}</span>`)
        .join("")
    : '<span class="na">The Vocabulary Lab was not available for this edition.</span>';

  return `<section class="page front">
  <div class="mast-strip"><span>${text(when.long)}</span><span>Edition ${text(when.issueId)}</span><span class="engine">Engine · ${text(edition.engine)}</span></div>
  <div class="masthead">
    <h1 aria-label="${esc(MASTHEAD_TITLE)}"><span class="m1">MARDI</span><span class="m2">DIGITAL NEWSPAPER</span></h1>
    <p class="tagline">${esc(SUBTITLE)}</p>
  </div>
  <div class="meta-bar"><span><b>${edition.stories.length}</b> stories</span><span><b>${verified}</b> multi-source verified</span><span><b>${plan.groups.length}</b> sections</span><span><b>${edition.vocabulary.length}</b> lexicon words</span><span>Generated ${text(when.time)}</span></div>
  <div class="idx-head"><h2>Executive Intelligence Index</h2><span>Grouped by section · tap a headline to jump to its dossier</span></div>
  <div class="idx fit" data-min="7" data-max="11.5">${index}</div>
  <div class="fp-bottom">
    <section class="legend"><h4>How to read a dossier</h4><ol>${legend}</ol></section>
    <section class="vprev"><h4>Vocabulary Lab · p. ${plan.vocabPage}</h4><div class="chips">${chips}</div></section>
  </div>
</section>`;
}

function renderVocabPage(edition, plan, when) {
  const rows = edition.vocabulary
    .map(
      (v, i) => `<tr>
      <td class="no">${pad2(i + 1)}</td>
      <td class="w">${text(v.word)}</td>
      <td class="pos">${text(v.pos)}</td>
      <td class="bnm">${bn(v.bnMeaning)}</td>
      <td>${text(v.definition)}</td>
      <td class="sent">${text(v.sentence)}</td>
      <td class="bnt">${bn(v.bnSentence)}</td>
    </tr>`
    )
    .join("");

  const table = edition.vocabulary.length
    ? `<table class="lex">
      <colgroup><col style="width:6%"><col style="width:14%"><col style="width:8%"><col style="width:11%"><col style="width:19%"><col style="width:22%"><col style="width:20%"></colgroup>
      <thead><tr><th>#</th><th>Word</th><th>Part of speech</th><th>Bengali meaning</th><th>Contextual definition</th><th>Newspaper sentence</th><th>Bengali translation</th></tr></thead>
      <tbody>${rows}</tbody></table>`
    : '<p class="na" style="padding:1em 0">The Vocabulary Lab was not available for this edition.</p>';

  return `<section class="page vocab-page">
  ${renderRunHead(plan.vocabPage, "The MARDI Vocabulary Lab")}
  <div class="vl-title"><h2>The MARDI Vocabulary Lab</h2><p>${edition.vocabulary.length || "No"} words drawn from today’s reporting · English, with Bengali meanings</p></div>
  <div class="vl fit" data-min="6.4" data-max="10.2">${table}</div>
  <div class="colophon"><strong>Colophon</strong><br>${esc(COLOPHON)}</div>
  ${renderRunFoot(plan.vocabPage, plan.totalPages, when.long)}
</section>`;
}

/* -------------------------------------------------------------------------- */
/*  CSS & fit script                                                          */
/* -------------------------------------------------------------------------- */

function buildCss() {
  return `
:root{
  --ink:#14161a; --ink-2:#3a3f47; --muted:#6b7280; --paper:#fffdf8; --panel:#f4efe3;
  --rule:#cfc7b6; --red:#c8102e; --navy:#0b2545; --teal:#0f5c63; --gold:#8a5d00;
  --head:"Playfair Display","Playfair",Georgia,"Times New Roman","Liberation Serif","DejaVu Serif","Noto Sans Bengali",serif;
  --serif:"Source Serif 4","Source Serif Pro",Georgia,"Times New Roman","Liberation Serif","DejaVu Serif","Noto Sans Bengali",serif;
  --sans:"Noto Sans Bengali","Noto Sans","Helvetica Neue",Arial,"Liberation Sans","DejaVu Sans",sans-serif;
  --bn:"Noto Sans Bengali","Noto Serif Bengali","Lohit Bengali","Siyam Rupali",Kalpurush,"Nirmala UI","Bangla Sangam MN","FreeSerif",sans-serif;
}
@page{size:${PAGE_W_MM}mm 297mm;margin:0}
*{box-sizing:border-box;margin:0;padding:0;-webkit-print-color-adjust:exact;print-color-adjust:exact}
html{background:#d8d3c6}
body{font-family:var(--serif);color:var(--ink);line-height:1.38;font-kerning:normal;text-rendering:optimizeLegibility}
a{color:inherit}
[lang="bn"]{font-family:var(--bn);line-height:1.6}
.na{color:var(--muted);font-style:italic}
.ico{width:1em;height:1em;flex:none}
.arr{width:1em;height:.55em;vertical-align:.02em;color:var(--red);margin:0 .1em}

.page{width:${PAGE_W_MM}mm;height:${PAGE_H_MM}mm;position:relative;overflow:hidden;background:var(--paper);
  display:flex;flex-direction:column;padding:10mm 12mm 8mm;break-after:page;page-break-after:always}
.page:last-of-type{break-after:auto;page-break-after:auto}
.page.spill{height:auto;min-height:${PAGE_H_MM}mm;overflow:visible}
.page.spill .stack,.page.spill .idx,.page.spill .vl{flex:none;overflow:visible}
.page.spill .story{flex:none;overflow:visible}
@media screen{body{padding:14px 0}.page{margin:0 auto 14px;box-shadow:0 2px 14px rgba(0,0,0,.28)}}
@media print{html{background:none}}

/* running head & foot */
.runhead{flex:none;display:flex;justify-content:space-between;align-items:baseline;border-bottom:2px solid var(--ink);
  padding-bottom:1.5mm;margin-bottom:2.2mm;font:700 6.4pt/1 var(--sans);letter-spacing:.16em;text-transform:uppercase}
.rh-brand{font-family:var(--head);font-weight:900;font-size:9pt;letter-spacing:.14em}
.rh-mid{color:var(--muted);font-weight:600}
.rh-pg{color:var(--red)}
.runfoot{flex:none;display:flex;justify-content:space-between;border-top:1px solid var(--rule);padding-top:1.5mm;
  margin-top:2mm;font:600 5.8pt/1 var(--sans);letter-spacing:.12em;text-transform:uppercase;color:var(--muted)}

/* badges */
.badge{display:inline-flex;align-items:center;gap:.4em;border:1px solid var(--rule);border-radius:2px;background:#fff;
  padding:.3em .6em;font:600 .7em/1 var(--sans);letter-spacing:.06em;text-transform:uppercase;white-space:nowrap}
.badge b{font-weight:800;color:var(--muted)}
.badge.ok{border-color:#9ccbc3;background:#e9f5f2;color:var(--teal)}
.badge.warn{border-color:#e2c27b;background:#fbf3df;color:var(--gold)}
.pill{display:inline-block;background:var(--ink);color:#fff;border-radius:99px;padding:.34em .9em;
  font:800 .66em/1 var(--sans);letter-spacing:.14em;text-transform:uppercase;white-space:nowrap}

/* story pages */
.stack{flex:1 1 0;min-height:0;display:flex;flex-direction:column;overflow:hidden;font-size:8pt}
.story{flex:1 1 auto;min-height:0;overflow:hidden;display:flex;flex-direction:column;justify-content:space-between;gap:.5em}
.story + .story,.story + .note{border-top:2px solid var(--ink);padding-top:.7em;margin-top:.6em}
.story > *{flex:0 0 auto}
.s-head{display:flex;flex-direction:column;gap:.45em}
.s-meta{display:flex;flex-wrap:wrap;align-items:center;gap:.4em .55em}
.s-no{margin-left:auto;font:800 .72em/1 var(--sans);letter-spacing:.12em;color:var(--muted)}
.s-link{font:600 .68em/1 var(--sans);color:var(--muted);text-decoration:none;border-bottom:1px solid var(--rule)}
.headline{font-family:var(--head);font-weight:700;font-size:1.8em;line-height:1.12;text-wrap:balance}
.sec-t{display:flex;align-items:center;gap:.55em;margin-bottom:.38em;color:var(--red);
  font:800 .68em/1 var(--sans);letter-spacing:.16em;text-transform:uppercase}
.sec-t .n{display:inline-flex;align-items:center;justify-content:center;width:1.7em;height:1.7em;border-radius:50%;
  background:var(--red);color:#fff;letter-spacing:0;font-size:.95em}
.story p{text-wrap:pretty}
.p1{background:var(--panel);border-left:.3em solid var(--navy);padding:.6em .85em}
.p1 p{font-size:1.07em;line-height:1.42;font-weight:500}
.p2 .sec-t{color:var(--navy)} .p2 .sec-t .n{background:var(--navy)}
.p2 .rows{border-top:1px solid var(--ink)}
.p2 .row{display:grid;grid-template-columns:7.6em 1fr;gap:.9em;padding:.42em 0;border-bottom:1px solid var(--rule)}
.p2 .lab{padding-top:.3em;color:var(--navy);font:800 .68em/1.25 var(--sans);letter-spacing:.1em;text-transform:uppercase}
.p3w .sec-t{color:var(--teal)} .p3w .sec-t .n{background:var(--teal)}
.p3{display:grid;grid-template-columns:1fr 1fr;border:1px solid var(--ink)}
.p3 .c + .c{border-left:1px solid var(--ink)}
.p3 h4{display:flex;justify-content:space-between;gap:.6em;padding:.5em .75em;color:#fff;
  font:800 .66em/1.1 var(--sans);letter-spacing:.12em;text-transform:uppercase}
.p3 .s h4{background:var(--navy)} .p3 .l h4{background:var(--teal)}
.p3 .c p{padding:.5em .75em .55em}
.row2{display:grid;grid-template-columns:1.12fr 1fr;gap:.75em;align-items:stretch}
.p4{border:1px solid var(--ink);border-top:.3em solid var(--red);background:#fff;padding:.55em .8em .65em}
.p4 p{font-style:italic;font-size:1.04em;line-height:1.42}
.p5{border:1px solid var(--navy);background:#eef2f8;padding:.55em .8em .65em}
.p5 .sec-t{color:var(--navy)} .p5 .sec-t .n{background:var(--navy)}
.acad{display:inline-flex;flex-wrap:wrap;align-items:center;gap:.45em;margin-bottom:.45em;padding:.42em .75em;border-radius:2px;
  background:var(--navy);color:#fff;font:700 .68em/1.2 var(--sans);letter-spacing:.08em;text-transform:uppercase}
.acad .sep{opacity:.7}
.p5 ul{list-style:none}
.p5 li{position:relative;padding-left:1.15em;margin-top:.28em}
.p5 li::before{content:"";position:absolute;left:.12em;top:.55em;width:.42em;height:.42em;background:var(--red)}
.degraded{border:1px dashed var(--muted);padding:.8em 1em;color:var(--muted);font-style:italic;text-align:center}
.note{flex:1 1 auto;display:flex;align-items:center;justify-content:center;padding:1em 2em}
.note > div{border:1px solid var(--rule);background:var(--panel);padding:1em 1.4em;max-width:34em;text-align:center}
.note h3{font:800 .72em/1 var(--sans);letter-spacing:.16em;text-transform:uppercase;color:var(--red);margin-bottom:.6em}

/* front page */
.mast-strip{flex:none;display:flex;justify-content:space-between;align-items:center;padding-bottom:1.8mm;border-bottom:1px solid var(--ink);
  font:700 6.6pt/1 var(--sans);letter-spacing:.14em;text-transform:uppercase}
.engine{border:1px solid var(--ink);border-radius:2px;padding:.4em .8em;letter-spacing:.05em;text-transform:none;max-width:78mm;text-align:right}
.masthead{flex:none;text-align:center;padding:5mm 0 3.2mm;border-bottom:4px double var(--ink)}
.masthead h1{font-family:var(--head);font-weight:900;line-height:.95}
.masthead .m1{display:block;font-size:60pt;letter-spacing:.07em;padding-left:.07em}
.masthead .m2{display:block;font-size:19pt;letter-spacing:.34em;padding-left:.34em;margin-top:1.8mm;white-space:nowrap}
.tagline{margin-top:3mm;font:italic 9.6pt/1.3 var(--serif);color:var(--ink-2)}
.meta-bar{flex:none;display:flex;justify-content:space-between;gap:3mm;padding:1.7mm 0;border-bottom:1px solid var(--ink);
  font:600 6.4pt/1.2 var(--sans);letter-spacing:.1em;text-transform:uppercase;color:var(--ink-2)}
.meta-bar b{color:var(--red);font-weight:800;font-size:1.25em}
.idx-head{flex:none;display:flex;align-items:baseline;justify-content:space-between;margin:3.6mm 0 2.2mm}
.idx-head h2{font:900 14pt/1 var(--head)}
.idx-head span{font:600 6.2pt/1 var(--sans);letter-spacing:.12em;text-transform:uppercase;color:var(--muted)}
.idx{flex:1 1 0;min-height:0;overflow:hidden;column-count:2;column-gap:7mm;column-rule:1px solid var(--rule);font-size:9.5pt}
.idx-cat{break-after:avoid;margin:.2em 0 .6em;padding:.5em 0 .4em;border-bottom:2px solid var(--ink);color:var(--red);
  font:800 .7em/1 var(--sans);letter-spacing:.2em;text-transform:uppercase}
.idx-item{break-inside:avoid;padding-bottom:.7em;margin-bottom:.7em;border-bottom:1px solid var(--rule)}
.idx-meta{display:flex;flex-wrap:wrap;align-items:center;gap:.35em .45em;font-size:1.05em}
.idx-no{font:900 1.15em/1 var(--head);color:var(--red)}
.idx-pg{margin-left:auto;font:700 .66em/1 var(--sans);letter-spacing:.1em;color:var(--muted);text-transform:uppercase}
.idx-item h3{font:700 1.2em/1.15 var(--head);margin:.35em 0 .3em;text-wrap:balance}
.idx-item h3 a{text-decoration:none}
.idx-item p{font-size:.92em;line-height:1.42;color:var(--ink-2);text-wrap:pretty}
.fp-bottom{flex:none;display:grid;grid-template-columns:1fr 1.25fr;gap:5mm;margin-top:3mm;padding-top:2.6mm;border-top:3px double var(--ink)}
.fp-bottom h4{margin-bottom:1.6mm;color:var(--red);font:800 6.4pt/1 var(--sans);letter-spacing:.16em;text-transform:uppercase}
.legend ol{list-style:none}
.legend li{display:flex;gap:2mm;align-items:baseline;font-size:7.2pt;line-height:1.4;margin-bottom:.8mm}
.legend li b{flex:none;display:inline-flex;align-items:center;justify-content:center;width:3.4mm;height:3.4mm;border-radius:50%;
  background:var(--navy);color:#fff;font:800 5.6pt/1 var(--sans)}
.legend strong{font-family:var(--sans);font-weight:800;font-size:.92em}
.chips{display:flex;flex-wrap:wrap;gap:1.2mm}
.chip{border:1px solid var(--rule);background:#fff;border-radius:99px;padding:.9mm 2.4mm;font:500 6.8pt/1.3 var(--serif)}
.chip b{font-weight:700;margin-right:.5em}

/* vocabulary page */
.vl-title{flex:none;text-align:center;padding:2mm 0 3.5mm}
.vl-title h2{font:900 24pt/1.05 var(--head)}
.vl-title p{margin-top:1.6mm;font:600 6.8pt/1 var(--sans);letter-spacing:.14em;text-transform:uppercase;color:var(--muted)}
.vl{flex:1 1 0;min-height:0;overflow:hidden;font-size:8.6pt}
table.lex{width:100%;border-collapse:collapse;table-layout:fixed}
.lex th{background:var(--ink);color:#fff;text-align:left;padding:.6em .55em;font:800 .62em/1.2 var(--sans);letter-spacing:.08em;text-transform:uppercase}
.lex td{vertical-align:top;padding:.55em .55em;border-bottom:1px solid var(--rule);overflow-wrap:anywhere}
.lex tr{break-inside:avoid}
.lex tbody tr:nth-child(even) td{background:#faf6ec}
.lex .no{font:800 .8em/1.6 var(--sans);color:var(--red);white-space:nowrap}
.lex .w{font:700 1.15em/1.25 var(--head);overflow-wrap:normal;word-break:normal}
.lex .pos{font-style:italic;color:var(--muted)}
.lex .bnm{font-weight:700;font-size:1.12em;color:var(--navy)}
.lex .sent{font-style:italic}
.lex .bnt{font-size:.98em}
.colophon{flex:none;margin-top:3mm;padding-top:2.6mm;border-top:3px double var(--ink);text-align:center;font:italic 8.4pt/1.5 var(--serif)}
.colophon strong{font:800 6.2pt/1 var(--sans);font-style:normal;letter-spacing:.2em;text-transform:uppercase;color:var(--red)}
`;
}

// Picks, per page, the largest font size at which the content fits; spills instead of clipping.
const FIT_SCRIPT = `(function () {
  function overflows(box) {
    var sel = box.getAttribute('data-items');
    var list = sel ? box.querySelectorAll(sel) : [box];
    for (var i = 0; i < list.length; i++) {
      var el = list[i];
      if (el.scrollHeight > el.clientHeight + 1 || el.scrollWidth > el.clientWidth + 1) return true;
    }
    return false;
  }
  function fitBox(box) {
    var min = parseFloat(box.getAttribute('data-min')) || 6;
    var max = parseFloat(box.getAttribute('data-max')) || 9;
    var page = box.closest ? box.closest('.page') : null;
    if (page) page.classList.remove('spill');
    box.style.fontSize = max + 'pt';
    if (!overflows(box)) return;
    var lo = min, hi = max, best = min;
    for (var i = 0; i < 14 && hi - lo > 0.04; i++) {
      var mid = (lo + hi) / 2;
      box.style.fontSize = mid + 'pt';
      if (overflows(box)) { hi = mid; } else { lo = mid; best = mid; }
    }
    box.style.fontSize = Math.max(min, best * 0.985) + 'pt';
    if (overflows(box) && page) page.classList.add('spill');
  }
  function fitAll() {
    var boxes = document.querySelectorAll('.fit');
    for (var i = 0; i < boxes.length; i++) fitBox(boxes[i]);
  }
  fitAll();
  if (document.fonts && document.fonts.ready) document.fonts.ready.then(fitAll);
  window.addEventListener('load', fitAll);
})();`;

/* -------------------------------------------------------------------------- */
/*  Document assembly                                                         */
/* -------------------------------------------------------------------------- */

function renderDocument(edition, plan, when, fontCss) {
  const pages = [renderFrontPage(edition, plan, when)];
  for (let i = 0; i < plan.storyPages; i++) {
    pages.push(renderStoryPage(plan.ordered.slice(i * 2, i * 2 + 2), 2 + i, plan, when.long));
  }
  pages.push(renderVocabPage(edition, plan, when));

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="generator" content="MARDI deckMaker">
<title>${esc(`MARDI Digital Newspaper — ${when.long}`)}</title>
<style>
${fontCss}
${buildCss()}
</style>
</head>
<body>
${pages.join("\n")}
<script>${FIT_SCRIPT}</script>
</body>
</html>
`;
}

/* -------------------------------------------------------------------------- */
/*  Fonts (downloaded once, embedded as data URIs)                            */
/* -------------------------------------------------------------------------- */

const FONT_UA =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";

const FONT_SOURCES = [
  {
    family: "Playfair Display",
    url: "https://fonts.googleapis.com/css2?family=Playfair+Display:wght@700;900&display=swap",
    subsets: ["latin"],
  },
  {
    family: "Source Serif 4",
    url: "https://fonts.googleapis.com/css2?family=Source+Serif+4:ital,wght@0,400..700;1,400..700&display=swap",
    subsets: ["latin"],
  },
  {
    family: "Noto Sans Bengali",
    url: "https://fonts.googleapis.com/css2?family=Noto+Sans+Bengali:wght@400..800&display=swap",
    subsets: ["bengali", "latin"],
  },
];

async function fetchBytes(url, headers, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, { headers, signal: controller.signal });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return Buffer.from(await response.arrayBuffer());
  } finally {
    clearTimeout(timer);
  }
}

function pickFontBlocks(css, subsets) {
  const labelled = [...css.matchAll(/\/\*\s*([\w-]+)\s*\*\/\s*(@font-face\s*\{[^}]*\})/g)];
  if (labelled.length) return labelled.filter((m) => subsets.includes(m[1])).map((m) => m[2]);
  return [...css.matchAll(/@font-face\s*\{[^}]*\}/g)].map((m) => m[0]);
}

async function inlineFontUrls(block) {
  const urls = [
    ...new Set([...block.matchAll(/url\(\s*['"]?(https:\/\/[^)'"\s]+)['"]?\s*\)/g)].map((m) => m[1])),
  ];
  let out = block;
  for (const url of urls) {
    const bytes = await fetchBytes(url, { "User-Agent": FONT_UA }, 20000);
    const mime = url.endsWith(".woff2") ? "font/woff2" : url.endsWith(".woff") ? "font/woff" : "font/ttf";
    out = out.split(url).join(`data:${mime};base64,${bytes.toString("base64")}`);
  }
  return out;
}

async function hasSystemBengaliFont() {
  try {
    const { stdout } = await execFileAsync("fc-list", [":lang=bn", "family"], { timeout: 8000 });
    return stdout.trim().length > 0;
  } catch {
    return null; // fontconfig not available: cannot tell
  }
}

async function loadFontCss(options) {
  const families = FONT_SOURCES.map((f) => f.family);
  if (options.embedFonts === false) return { css: "", embedded: [], missing: families };

  const cachePath = options.fontCachePath ?? path.join(os.tmpdir(), "mardi-fonts-cache-v1.css");
  try {
    const cached = await fs.readFile(cachePath, "utf8");
    if (families.every((family) => cached.includes(family))) {
      log("fonts: using cached embedded fonts");
      return { css: cached, embedded: families, missing: [] };
    }
  } catch {
    /* no cache yet */
  }

  log("fonts: downloading Playfair Display, Source Serif 4 and Noto Sans Bengali (one-time)");
  const chunks = [];
  const embedded = [];
  const missing = [];
  for (const source of FONT_SOURCES) {
    try {
      const css = (await fetchBytes(source.url, { "User-Agent": FONT_UA }, 15000)).toString("utf8");
      const blocks = pickFontBlocks(css, source.subsets);
      if (!blocks.length) throw new Error("no usable @font-face blocks in the response");
      const inlined = [];
      for (const block of blocks) inlined.push(await inlineFontUrls(block));
      chunks.push(inlined.join("\n"));
      embedded.push(source.family);
    } catch (err) {
      missing.push(source.family);
      log(`fonts: could not embed "${source.family}" (${err?.message || err})`);
    }
  }

  const css = chunks.join("\n");
  if (!missing.length) {
    try {
      await fs.writeFile(cachePath, css, "utf8");
    } catch {
      /* cache is best-effort */
    }
  }
  return { css, embedded, missing };
}

/* -------------------------------------------------------------------------- */
/*  Chrome discovery & PDF conversion                                         */
/* -------------------------------------------------------------------------- */

const CHROME_NAMES = [
  "google-chrome-stable",
  "google-chrome",
  "chromium",
  "chromium-browser",
  "chrome",
  "microsoft-edge",
];

const CHROME_KNOWN_PATHS = [
  "/usr/bin/google-chrome-stable",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
  "/snap/bin/chromium",
  "/opt/google/chrome/chrome",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
];

async function isExecutableFile(file) {
  try {
    await fs.access(file, fsConstants.X_OK);
    return (await fs.stat(file)).isFile();
  } catch {
    return false;
  }
}

async function findChrome(explicit) {
  const candidates = [explicit, process.env.CHROME_BIN, process.env.CHROME_PATH, process.env.PUPPETEER_EXECUTABLE_PATH];
  const extensions = process.platform === "win32" ? [".exe", ".cmd", ""] : [""];
  for (const dir of (process.env.PATH ?? "").split(path.delimiter).filter(Boolean)) {
    for (const name of CHROME_NAMES) {
      for (const ext of extensions) candidates.push(path.join(dir, name + ext));
    }
  }
  candidates.push(...CHROME_KNOWN_PATHS);

  for (const candidate of candidates) {
    if (candidate && (await isExecutableFile(candidate))) return candidate;
  }
  return null;
}

function installGuidance() {
  return [
    "No Chrome/Chromium was found, so only the HTML was produced. Install one and re-run:",
    "  Google Colab / Ubuntu (x86_64), drop 'sudo' in Colab:",
    "    wget -q https://dl.google.com/linux/direct/google-chrome-stable_current_amd64.deb && sudo apt-get install -y ./google-chrome-stable_current_amd64.deb",
    "  Raspberry Pi OS / Debian (ARM):",
    "    sudo apt-get install -y chromium        (older releases: chromium-browser)",
    "  Any other location:  CHROME_BIN=/path/to/chrome node deckMaker.js",
    "  Cannot install anything? Open the HTML in any browser, then Print -> Save as PDF",
    "    (paper A4, margins None, Background graphics ON).",
  ].join("\n");
}

async function inspectPdf(file) {
  try {
    const buffer = await fs.readFile(file);
    if (buffer.length < 1500 || buffer.subarray(0, 5).toString("latin1") !== "%PDF-") return null;
    const pages = (buffer.toString("latin1").match(/\/Type\s*\/Page(?![A-Za-z])/g) || []).length;
    return { bytes: buffer.length, pages: pages || null };
  } catch {
    return null;
  }
}

async function convertHtmlToPdf(chromePath, htmlPath, pdfPath, timeoutMs) {
  await fs.rm(pdfPath, { force: true });
  const profileDir = await fs.mkdtemp(path.join(os.tmpdir(), "mardi-chrome-"));
  const baseArgs = [
    "--no-sandbox", // required when running as root (Colab, Docker, Pi); we only open our own local file
    "--disable-setuid-sandbox",
    "--disable-gpu",
    "--disable-dev-shm-usage",
    "--disable-extensions",
    "--hide-scrollbars",
    "--no-first-run",
    "--no-default-browser-check",
    "--mute-audio",
    "--allow-file-access-from-files",
    "--font-render-hinting=none",
    "--force-color-profile=srgb",
    `--user-data-dir=${profileDir}`,
    "--no-pdf-header-footer", // current Chrome
    "--print-to-pdf-no-header", // older Chrome/Chromium
    `--print-to-pdf=${pdfPath}`,
    pathToFileURL(htmlPath).href,
  ];

  let lastError = null;
  try {
    for (const headless of ["--headless=new", "--headless"]) {
      try {
        await execFileAsync(chromePath, [headless, ...baseArgs], {
          timeout: timeoutMs,
          killSignal: "SIGKILL",
          maxBuffer: 32 * 1024 * 1024,
        });
      } catch (err) {
        lastError = err; // Chrome sometimes exits non-zero yet still writes the PDF
      }
      const info = await inspectPdf(pdfPath);
      if (info) return info;
      log(`Chrome did not produce a valid PDF with ${headless}; ${headless === "--headless" ? "giving up" : "retrying in legacy mode"}`);
    }
  } finally {
    await fs.rm(profileDir, { recursive: true, force: true }).catch(() => {});
  }

  const stderrTail = String(lastError?.stderr ?? lastError?.message ?? "no output").trim().split("\n").slice(-6).join("\n");
  throw new Error(`Chrome failed to create the PDF. The HTML is still available at ${htmlPath}.\n${stderrTail}`);
}

/* -------------------------------------------------------------------------- */
/*  Public API                                                                */
/* -------------------------------------------------------------------------- */

/**
 * @param {object} editionData  JSON produced by editorialBrain.js
 *   ({ edition_metadata, stories, vocabulary_lab })
 * @param {string} [outputPdfPath="./MARDI_Digital_Newspaper.pdf"]  The HTML is
 *   written beside it with the same base name.
 * @param {object} [options]
 * @param {string}  [options.chromePath]    Explicit Chrome/Chromium binary
 * @param {boolean} [options.embedFonts]    Default true; false skips the font download
 * @param {string}  [options.fontCachePath] Where the embedded-font CSS is cached
 * @param {string}  [options.timeZone]      Default "Asia/Kolkata"
 * @param {number}  [options.timeoutMs]     Chrome time limit, default 120000
 * @returns {Promise<{htmlPath: string, pdfPath: string|null, pageCountEstimate: number}>}
 *   pdfPath is null when no Chrome/Chromium is installed (the HTML is still written).
 *   pageCountEstimate is read from the PDF when possible, else the planned page count.
 */
export async function buildNewspaperPdf(editionData, outputPdfPath = DEFAULT_PDF_PATH, options = {}) {
  const edition = normalizeEdition(editionData);
  const plan = planEdition(edition);
  const when = describeDate(edition.generatedAt, options.timeZone ?? DEFAULT_TIME_ZONE);

  const pdfPath = path.resolve(outputPdfPath);
  const htmlPath = path.join(path.dirname(pdfPath), `${path.basename(pdfPath, path.extname(pdfPath))}.html`);
  await fs.mkdir(path.dirname(pdfPath), { recursive: true });

  log(`building ${plan.totalPages}-page edition: ${edition.stories.length} stories, ${edition.vocabulary.length} vocabulary words`);

  const fonts = await loadFontCss(options);
  if (fonts.missing.includes("Noto Sans Bengali")) {
    const systemBengali = await hasSystemBengaliFont();
    if (systemBengali === false) {
      log("WARNING: no Bengali font is available, so Bengali text would show as empty boxes.");
      log("         Fix: sudo apt-get install -y fonts-noto-core fonts-beng   (then re-run), or allow network access for the font download.");
    }
  }

  await fs.writeFile(htmlPath, renderDocument(edition, plan, when, fonts.css), "utf8");
  log(`HTML written: ${htmlPath}`);

  const chromePath = await findChrome(options.chromePath);
  if (!chromePath) {
    log(installGuidance());
    return { htmlPath, pdfPath: null, pageCountEstimate: plan.totalPages };
  }

  log(`converting to PDF with ${chromePath}`);
  const info = await convertHtmlToPdf(chromePath, htmlPath, pdfPath, options.timeoutMs ?? 120000);
  const pageCountEstimate = info.pages ?? plan.totalPages;
  if (info.pages && info.pages !== plan.totalPages) {
    log(`note: ${info.pages} PDF pages (planned ${plan.totalPages}); a dense page spilled onto an extra sheet`);
  }
  log(`PDF written:  ${pdfPath} (${(info.bytes / 1024).toFixed(0)} KB, ${pageCountEstimate} pages)`);

  return { htmlPath, pdfPath, pageCountEstimate };
}

/* -------------------------------------------------------------------------- */
/*  CLI                                                                       */
/* -------------------------------------------------------------------------- */

function parseArgs(argv) {
  const args = { input: null, out: null, fresh: false, saveEdition: false, noEmbedFonts: false, chrome: null, help: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") args.help = true;
    else if (arg === "-o" || arg === "--out") args.out = argv[++i] ?? null;
    else if (arg === "--fresh") args.fresh = true;
    else if (arg === "--save-edition") args.saveEdition = true;
    else if (arg === "--no-embed-fonts") args.noEmbedFonts = true;
    else if (arg === "--chrome") args.chrome = argv[++i] ?? null;
    else if (!arg.startsWith("-") && !args.input) args.input = arg;
  }
  return args;
}

async function importSibling(names) {
  for (const name of names) {
    const url = new URL(`./${name}`, import.meta.url);
    if (existsSync(url)) return import(url.href);
  }
  throw new Error(`Could not find ${names.join(" or ")} next to deckMaker.js`);
}

async function generateFreshEdition() {
  const brain = await importSibling(["editorialBrain.js"]);
  const fetcher = await importSibling(["NewsFetcher.js", "newsFetcher.js"]);
  if (typeof brain.generateEditorialEdition !== "function") {
    throw new Error("editorialBrain.js does not export generateEditorialEdition");
  }
  if (typeof fetcher.fetchVerifiedNews !== "function") {
    throw new Error("NewsFetcher.js does not export fetchVerifiedNews");
  }
  log("fetching verified news, then running the editorial brain (this calls the LLM APIs)");
  const raw = await fetcher.fetchVerifiedNews(process.env.TAVILY_API_KEY || null);
  const stories = Array.isArray(raw) ? raw : raw?.stories;
  if (!Array.isArray(stories)) throw new Error("NewsFetcher.js did not return an array of stories");
  return brain.generateEditorialEdition(stories);
}

async function loadEdition(args) {
  const defaultFile = path.resolve("edition_output.json");
  const inputFile = args.input
    ? path.resolve(args.input)
    : !args.fresh && existsSync(defaultFile)
      ? defaultFile
      : null;

  if (inputFile) {
    log(`reading edition from ${inputFile}`);
    const edition = JSON.parse(await fs.readFile(inputFile, "utf8"));
    const generated = Date.parse(edition?.edition_metadata?.generated_at ?? "");
    if (Number.isFinite(generated) && Date.now() - generated > 24 * 3600 * 1000) {
      const hours = Math.round((Date.now() - generated) / 3600000);
      log(`WARNING: this edition was generated ${hours} hours ago. Use --fresh to regenerate it.`);
    }
    return edition;
  }

  log("no edition_output.json found; generating a fresh edition");
  const edition = await generateFreshEdition();
  if (args.saveEdition) {
    await fs.writeFile(defaultFile, JSON.stringify(edition, null, 2), "utf8");
    log(`edition saved to ${defaultFile}`);
  }
  return edition;
}

async function runCli(argv) {
  const args = parseArgs(argv);
  if (args.help) {
    log(
      [
        "Usage: node deckMaker.js [edition.json] [options]",
        "  (no file)          reads ./edition_output.json, else generates via editorialBrain.js",
        "  -o, --out <pdf>    output PDF path (default ./MARDI_Digital_Newspaper.pdf; HTML lands beside it)",
        "  --fresh            ignore ./edition_output.json and regenerate",
        "  --save-edition     save a generated edition to ./edition_output.json",
        "  --chrome <path>    Chrome/Chromium binary (or set CHROME_BIN)",
        "  --no-embed-fonts   skip the one-time font download",
      ].join("\n")
    );
    return;
  }

  try {
    const edition = await loadEdition(args);
    const result = await buildNewspaperPdf(edition, args.out ?? DEFAULT_PDF_PATH, {
      chromePath: args.chrome ?? undefined,
      embedFonts: !args.noEmbedFonts,
    });
    console.log(JSON.stringify(result));
    if (!result.pdfPath) process.exitCode = 2; // HTML done, PDF needs a browser
  } catch (err) {
    log(`fatal: ${err?.message || err}`);
    process.exitCode = 1;
  }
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
  runCli(process.argv.slice(2));
}
