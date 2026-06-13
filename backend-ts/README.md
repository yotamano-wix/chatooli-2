# Chatooli TS Backend (AI SDK)

Standalone Node/TypeScript backend that implements the same API contract as the Python backend. Use it to test the **Vercel AI SDK** agent plumbing with the same Chatooli frontend.

## Run

From project root or from `backend-ts/`:

```bash
cd backend-ts
npm install
npm run dev
```

Server runs at **http://localhost:3002** (or `PORT` env). Open that URL in the browser — the app serves the frontend and the only engine is **AI SDK** (OpenAI, Anthropic, Google).

## Env

Same as the Python backend. Create `.env` in the **project root** (or copy from `.env.example`). Keys:

- `OPENAI_API_KEY`
- `ANTHROPIC_API_KEY`
- `GEMINI_API_KEY` (or `GOOGLE_GENERATIVE_AI_API_KEY`)
- `CHATOOLI_WORKSPACE` (optional; defaults to `workspace/`)

## Build

```bash
npm run build
node dist/index.js
```
