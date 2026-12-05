# MARDI-Digital-Newspaper

**MARDI Digital Newspaper** is a zero-dependency, autonomous intelligence pipeline built for multi-source news verification, First-Principles reasoning, WBBSE Madhyamik academic synthesis, and broadsheet PDF publishing.

## 3-Stage Autonomous Architecture
1. **`NewsFetcher.js`**: Concurrent multi-source RSS ingestion, Jaccard similarity deduplication, 2-2-2 category balancing (`top_india`, `science_tech`, `world`), and Tavily API fact-verification.
2. **`editorialBrain.js`**: Dual-LLM synthesis engine (`Gemini 3.5 Flash` primary + `Groq openai/gpt-oss-120b` automatic failover) delivering 5-pillar First-Principles micro-analysis and a bilingual English-Bengali Vocabulary Lab.
3. **`deckMaker.js`**: Zero-dependency broadsheet HTML & headless Chrome/Chromium PDF press with dynamic binary-search font auto-fitting, offline Bengali Unicode font caching (`Noto Sans Bengali`), and A4 print layout.

## Quick Run (CLI)
    node editorialBrain.js > edition_output.json
    node deckMaker.js edition_output.json

*Engineered by subhadip Mardi — M.A.R.D.I. (Mardi's Advanced Research & Deep Tech Invention).*
