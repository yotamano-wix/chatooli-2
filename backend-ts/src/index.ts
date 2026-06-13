/**
 * Hono server: same API contract as Python backend for Chatooli frontend.
 */

import dotenv from "dotenv";
import { serve } from "@hono/node-server";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Hono } from "hono";
import { cors } from "hono/cors";
import { listEngines, runAgent } from "./engine.js";
import { runMastraAgent } from "./mastra-engine.js";
import * as sessions from "./sessions.js";
import * as filesystem from "./tools/filesystem.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, "..", "..");
dotenv.config({ path: path.join(PROJECT_ROOT, ".env") });
if (process.env.GEMINI_API_KEY && !process.env.GOOGLE_GENERATIVE_AI_API_KEY) {
  process.env.GOOGLE_GENERATIVE_AI_API_KEY = process.env.GEMINI_API_KEY;
}
const DEFAULT_WORKSPACE = process.env.CHATOOLI_WORKSPACE ?? path.join(PROJECT_ROOT, "workspace");
const FRONTEND_DIR = path.join(PROJECT_ROOT, "frontend");

const MIME_BY_EXT: Record<string, string> = {
  ".glsl": "text/plain",
  ".frag": "text/plain",
  ".vert": "text/plain",
  ".wgsl": "text/plain",
  ".obj": "text/plain",
  ".mtl": "text/plain",
};

function getMimeType(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  if (MIME_BY_EXT[ext]) return MIME_BY_EXT[ext];
  const mimeMap: Record<string, string> = {
    ".html": "text/html",
    ".htm": "text/html",
    ".js": "application/javascript",
    ".css": "text/css",
    ".json": "application/json",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".gif": "image/gif",
    ".svg": "image/svg+xml",
    ".ico": "image/x-icon",
    ".woff": "font/woff",
    ".woff2": "font/woff2",
  };
  return mimeMap[ext] ?? "application/octet-stream";
}

/** If agent returned HTML in a code block but wrote no files, auto-save to workspace. */
async function autoSaveHtml(
  responseText: string,
  codeBlocks: { language: string; code: string }[],
  filesChanged: string[],
  workspacePath: string
): Promise<string[]> {
  if (filesChanged.length > 0) return filesChanged;
  for (const block of codeBlocks) {
    const code = block.code ?? "";
    if (code.includes("<!DOCTYPE") || code.includes("<html")) {
      const titleMatch = code.match(/<title>([^<]*)<\/title>/i);
      let name = "sketch.html";
      if (titleMatch) {
        const slug = titleMatch[1].trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40);
        if (slug) name = `${slug}.html`;
      }
      try {
        const full = path.resolve(workspacePath, name);
        const rootResolved = path.resolve(workspacePath);
        if (!full.startsWith(rootResolved)) continue;
        await fs.mkdir(path.dirname(full), { recursive: true });
        await fs.writeFile(full, code, "utf-8");
        return [name];
      } catch {
        // ignore
      }
      break;
    }
  }
  return filesChanged;
}

const app = new Hono();

app.use("*", cors({ origin: "*", allowMethods: ["GET", "POST", "DELETE"], allowHeaders: ["Content-Type"] }));

// Serve index.html at /
app.get("/", async (c) => {
  const htmlPath = path.join(FRONTEND_DIR, "index.html");
  try {
    const html = await fs.readFile(htmlPath, "utf-8");
    return c.html(html);
  } catch {
    return c.text("Frontend not found. Run from project root.", 404);
  }
});

// Static files under /static -> frontend/
app.get("/static/*", async (c) => {
  const p = c.req.path.slice("/static".length) || "/";
  const full = path.join(FRONTEND_DIR, p);
  const rootResolved = path.resolve(FRONTEND_DIR);
  if (!path.resolve(full).startsWith(rootResolved)) return c.json({ error: "Forbidden" }, 403);
  try {
    const stat = await fs.stat(full);
    if (stat.isDirectory()) return c.json({ error: "Not found" }, 404);
    const content = await fs.readFile(full);
    const mime = getMimeType(full);
    return c.body(content, 200, {
      "Content-Type": mime,
      "Cache-Control": "no-cache",
    });
  } catch {
    return c.json({ error: "Not found" }, 404);
  }
});

app.get("/api/engines", (c) => c.json(listEngines()));

app.get("/api/workspace/entries", async (c) => {
  const pathParam = c.req.query("path") ?? ".";
  const workspacePath = c.req.query("workspace_path") ?? DEFAULT_WORKSPACE;
  try {
    const raw = await filesystem.listFiles(pathParam, workspacePath, false);
    const lines = raw.trim().split("\n");
    const entries: { name: string; type: string }[] = [];
    for (const line of lines) {
      const trimmed = line.trim();
      if ((trimmed.startsWith("├── ") || trimmed.startsWith("└── ")) && trimmed !== "(permission denied)") {
        const name = trimmed.slice(4);
        if (name) {
          const isDir = name.endsWith("/");
          entries.push({
            name: name.replace(/\/$/, ""),
            type: isDir ? "directory" : "file",
          });
        }
      }
    }
    return c.json({ path: pathParam, entries });
  } catch (e) {
    return c.json({ error: e instanceof Error ? e.message : String(e) }, 500);
  }
});

app.get("/api/workspace/files/*", async (c) => {
  const filePath = c.req.path.slice("/api/workspace/files".length).replace(/^\//, "") || "";
  const workspacePath = c.req.query("workspace_path") ?? DEFAULT_WORKSPACE;
  const rootResolved = path.resolve(workspacePath);
  const full = path.resolve(rootResolved, filePath);
  if (!full.startsWith(rootResolved)) return c.json({ error: "Path escapes workspace" }, 403);
  try {
    const stat = await fs.stat(full);
    if (!stat.isFile()) return c.json({ error: `File not found: ${filePath}` }, 404);
    const content = await fs.readFile(full);
    const mime = getMimeType(full);
    return c.body(content, 200, {
      "Content-Type": mime,
      "Cache-Control": "no-cache",
      "Access-Control-Allow-Origin": "*",
    });
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return c.json({ error: `File not found: ${filePath}` }, 404);
    return c.json({ error: "Permission denied" }, 403);
  }
});

interface ChatBody {
  message: string;
  session_id?: string | null;
  engine?: string;
  model?: string | null;
  workspace_path?: string | null;
}

app.post("/api/chat", async (c) => {
  const body = (await c.req.json()) as ChatBody;
  const sessionId = body.session_id ?? crypto.randomUUID();
  const workspacePath = body.workspace_path ?? DEFAULT_WORKSPACE;
  sessions.appendToSession(sessionId, "user", body.message);
  const history = sessions.getSession(sessionId).slice(0, -1);

  try {
    const run = body.engine === "mastra" ? runMastraAgent : runAgent;
    const response = await run(body.message, history, workspacePath, body.model ?? null);
    const filesChanged = await autoSaveHtml(response.text, response.code_blocks, response.files_changed, workspacePath);
    sessions.appendToSession(sessionId, "assistant", response.text);
    return c.json({
      session_id: sessionId,
      response: response.text,
      code_blocks: response.code_blocks,
      files_changed: filesChanged,
      tool_calls: response.tool_calls,
    });
  } catch (e) {
    return c.json(
      {
        session_id: sessionId,
        response: `Error: ${e instanceof Error ? e.message : e}`,
        code_blocks: [],
        files_changed: [],
        tool_calls: [],
      },
      500
    );
  }
});

app.post("/api/chat/stream", async (c) => {
  const body = (await c.req.json()) as ChatBody;
  const sessionId = body.session_id ?? crypto.randomUUID();
  const workspacePath = body.workspace_path ?? DEFAULT_WORKSPACE;
  sessions.appendToSession(sessionId, "user", body.message);
  const history = sessions.getSession(sessionId).slice(0, -1);

  const stream = new ReadableStream({
    async start(controller) {
      const enc = new TextEncoder();
      const send = (event: string, data: unknown) => {
        controller.enqueue(enc.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
      };
      send("thinking", { status: "Agent is thinking..." });

      try {
        const run = body.engine === "mastra" ? runMastraAgent : runAgent;
        const response = await run(body.message, history, workspacePath, body.model ?? null);
        const filesChanged = await autoSaveHtml(response.text, response.code_blocks, response.files_changed, workspacePath);
        sessions.appendToSession(sessionId, "assistant", response.text);
        for (const tc of response.tool_calls) send("tool_call", tc);
        for (const block of response.code_blocks) send("code", block);
        send("response", {
          session_id: sessionId,
          response: response.text,
          code_blocks: response.code_blocks,
          files_changed: filesChanged,
          tool_calls: response.tool_calls,
        });
      } catch (e) {
        send("response", {
          session_id: sessionId,
          response: `Error: ${e instanceof Error ? e.message : e}`,
          code_blocks: [],
          files_changed: [],
          tool_calls: [],
        });
      }
      send("done", { status: "complete" });
      controller.close();
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    },
  });
});

app.get("/api/sessions/:sessionId", (c) => {
  const sessionId = c.req.param("sessionId");
  const history = sessions.getSession(sessionId);
  return c.json({ session_id: sessionId, history });
});

app.delete("/api/sessions/:sessionId", (c) => {
  const sessionId = c.req.param("sessionId");
  sessions.clearSession(sessionId);
  return c.json({ status: "cleared" });
});

const PORT = Number(process.env.TS_PORT) || 3002;
console.log(`Chatooli TS backend (AI SDK) http://localhost:${PORT}`);
serve({ fetch: app.fetch, port: PORT });
