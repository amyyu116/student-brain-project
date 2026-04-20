# SME retrieve_memories PoC

This small PoC implements `retrieveMemories()` in TypeScript. It queries Supabase `topics` and `topic_metrics` tables, scores candidates, and returns the top memories for caption generation.

Setup

1. Copy `.env.example` to `.env` and set `SUPABASE_URL` and `SUPABASE_KEY`.
2. Install deps:

```bash
npm install
```

Run

```bash
npm start
```

Files

- `src/retrieveMemories.ts`: exported `retrieveMemories(input)` function.
- `src/index.ts`: example runner that calls the function.
