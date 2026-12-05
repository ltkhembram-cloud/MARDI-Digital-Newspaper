# MARDI-Digital-Newspaper

**MARDI Digital Newspaper** is a zero-dependency, modular ES Module intelligence pipeline built for autonomous news verification, First-Principles analysis, and WBBSE Madhyamik academic synthesis.

## Architecture
- **`NewsFetcher.js`**: Concurrent multi-source RSS ingestion, Jaccard similarity deduplication, 2-2-2 category balancing (`top_india`, `science_tech`, `world`), and Tavily API fact-verification.
- **`editorialBrain.js`**: Dual-LLM engine (`Gemini 3.5 Flash` primary + `Groq openai/gpt-oss-120b` automatic failover) delivering 5-pillar First-Principles micro-analysis and a bilingual English-Bengali Vocabulary Lab.
- **`customSearch.js`**: On-demand topic search and real-time verification module.

*Built by subhadip Mardi — M.A.R.D.I. (Mardi's Advanced Research & Deep Tech Invention).*
