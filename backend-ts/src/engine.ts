/**
 * AI SDK engine: generateText with tools, multi-provider (OpenAI, Anthropic, Google).
 */

import { anthropic } from "@ai-sdk/anthropic";
import { google } from "@ai-sdk/google";
import { openai } from "@ai-sdk/openai";
import { generateText, tool, type CoreMessage } from "ai";
import { z } from "zod";
import { CREATIVE_AGENT_PROMPT } from "./prompts.js";
import * as fs from "./tools/filesystem.js";
import { executePythonCode } from "./tools/sandbox.js";
import { extractCodeBlocks } from "./utils.js";

const DEFAULT_MODEL = "gpt-4o";
const MAX_STEPS = 20;

function getModel(modelId: string | null) {
  const name = (modelId || DEFAULT_MODEL).toLowerCase();
  if (name.startsWith("claude")) return anthropic(name as `${string}`);
  if (name.startsWith("gemini")) return google(name as `${string}`);
  return openai(name as `${string}`);
}

export interface ToolCallInfo {
  name: string;
  args: Record<string, unknown>;
  result: string;
}

export interface EngineResponse {
  text: string;
  code_blocks: { language: string; code: string }[];
  files_changed: string[];
  tool_calls: ToolCallInfo[];
}

export interface HistoryMessage {
  role: "user" | "assistant";
  content: string;
}

function buildMessages(history: HistoryMessage[], currentMessage: string): CoreMessage[] {
  const messages: CoreMessage[] = [];
  for (const h of history) {
    if (h.role === "user") {
      messages.push({ role: "user", content: h.content });
    } else {
      messages.push({ role: "assistant", content: h.content });
    }
  }
  messages.push({ role: "user", content: currentMessage });
  return messages;
}

function createTools(workspacePath: string, filesChanged: string[]) {
  const root = workspacePath;
  return {
    read_file: tool({
      description: "Read a file from the workspace. path is relative to the workspace root (e.g. src/main.py).",
      parameters: z.object({ path: z.string().describe("Relative path to file") }),
      execute: async ({ path }) => {
        try {
          return await fs.readFile(path, root);
        } catch (e) {
          return `Error: ${e instanceof Error ? e.message : e}`;
        }
      },
    }),
    write_file: tool({
      description:
        "Create or overwrite a file in the workspace. path is relative; creates directories if needed. You must provide both path and content (the full file body).",
      parameters: z.object({
        path: z.string().describe("Relative path to the file, e.g. index.html or src/sketch.js"),
        content: z.string().default("").describe("The complete file content to write. Required."),
      }),
      execute: async ({ path, content }) => {
        if (content === undefined || content === null || String(content).trim() === "") {
          return "Error: content is required. Call write_file again with the full file content as the content argument.";
        }
        try {
          const out = await fs.writeFile(path, content, root);
          filesChanged.push(path);
          return out;
        } catch (e) {
          return `Error: ${e instanceof Error ? e.message : e}`;
        }
      },
    }),
    edit_file: tool({
      description: "Replace the first occurrence of old_string with new_string in the file at path.",
      parameters: z.object({
        path: z.string(),
        old_string: z.string(),
        new_string: z.string(),
      }),
      execute: async ({ path, old_string, new_string }) => {
        try {
          const out = await fs.editFile(path, old_string, new_string, root);
          filesChanged.push(path);
          return out;
        } catch (e) {
          return `Error: ${e instanceof Error ? e.message : e}`;
        }
      },
    }),
    list_files: tool({
      description:
        "List files and directories at path (relative to workspace). Use recursive=True for full tree.",
      parameters: z.object({
        path: z.string().default("."),
        recursive: z.boolean().default(false),
      }),
      execute: async ({ path, recursive }) => {
        try {
          return await fs.listFiles(path, root, recursive);
        } catch (e) {
          return `Error: ${e instanceof Error ? e.message : e}`;
        }
      },
    }),
    glob_files: tool({
      description: "Find files matching glob pattern (e.g. **/*.py). Returns newline-separated paths.",
      parameters: z.object({ pattern: z.string() }),
      execute: async ({ pattern }) => {
        try {
          return await fs.globFiles(pattern, root);
        } catch (e) {
          return `Error: ${e instanceof Error ? e.message : e}`;
        }
      },
    }),
    grep_files: tool({
      description:
        "Search file contents for regex pattern. Optional glob_pattern to limit files (default all).",
      parameters: z.object({
        pattern: z.string(),
        glob_pattern: z.string().default("**/*"),
      }),
      execute: async ({ pattern, glob_pattern }) => {
        try {
          return await fs.grepFiles(pattern, root, glob_pattern);
        } catch (e) {
          return `Error: ${e instanceof Error ? e.message : e}`;
        }
      },
    }),
    execute_python_code: tool({
      description:
        "Execute Python code in a sandbox and return the output. Use for running scripts or computations.",
      parameters: z.object({ code: z.string() }),
      execute: async ({ code }) => {
        try {
          return await executePythonCode(code);
        } catch (e) {
          return `Error: ${e instanceof Error ? e.message : e}`;
        }
      },
    }),
  };
}

export async function runAgent(
  message: string,
  history: HistoryMessage[],
  workspacePath: string,
  model: string | null
): Promise<EngineResponse> {
  const filesChanged: string[] = [];
  const toolCalls: ToolCallInfo[] = [];
  const tools = createTools(workspacePath, filesChanged);
  const modelInstance = getModel(model);
  const messages = buildMessages(history, message);

  const result = await generateText({
    model: modelInstance,
    system: CREATIVE_AGENT_PROMPT,
    messages,
    tools,
    maxSteps: MAX_STEPS,
    onStepFinish({ toolCalls: stepToolCalls, toolResults: stepToolResults }) {
      if (stepToolCalls && stepToolCalls.length > 0) {
        for (let i = 0; i < stepToolCalls.length; i++) {
          const tc = stepToolCalls[i];
          const tr = stepToolResults?.[i];
          const resultStr =
            typeof tr === "string"
              ? tr
              : tr != null
                ? JSON.stringify(tr)
                : "";
          // Truncate large results (e.g. file reads) for the UI
          const truncated = resultStr.length > 500 ? resultStr.slice(0, 500) + "..." : resultStr;
          toolCalls.push({
            name: tc.toolName,
            args: tc.args as Record<string, unknown>,
            result: truncated,
          });
        }
      }
    },
  });

  const text = result.text ?? "";
  const codeBlocks = extractCodeBlocks(text);
  return {
    text,
    code_blocks: codeBlocks,
    files_changed: filesChanged,
    tool_calls: toolCalls,
  };
}

export function listEngines(): { id: string; name: string; supports_models: string[] }[] {
  return [
    { id: "ai-sdk", name: "AI SDK", supports_models: ["openai", "anthropic", "google"] },
    { id: "mastra", name: "Mastra", supports_models: ["openai", "anthropic", "google"] },
  ];
}
