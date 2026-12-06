# MARDI Digital Newspaper

An autonomous, zero-dependency intelligence pipeline built on Node.js 22+ ES Modules for verified news retrieval, First-Principles reasoning, bilingual broadsheet PDF publishing, cited live research, and adaptive user personalization.

## Core Modules
- **`NewsFetcher.js`**: Multi-source RSS ingestion, Jaccard deduplication, category balancing, and Tavily fact verification.
- **`editorialBrain.js`**: Dual-LLM (`Gemini 3.5 Flash` + `Groq`) 5-pillar First-Principles synthesis and bilingual Vocabulary Lab.
- **`deckMaker.js`**: Zero-dependency broadsheet HTML & A4 PDF press with embedded `Noto Sans Bengali` Unicode support.
- **`customSearch.js`**: Perplexity-style live web research with strict citation guardrails and source verification.
- **`recommendation.js`**: Self-learning adaptive interest scoring loop with exponential time-decay.
- **`audio-overview.js`**: Dual-voice (`Kore` + `Charon`) bilingual WAV audio briefing engine.
- **`main.js`**: Conversational Telegram AI orchestrator and 09:30 AM IST daily scheduler.
