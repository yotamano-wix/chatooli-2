/**
 * Mastra engine: Agent with tools, multi-provider. Same tools/prompt as AI SDK engine.
 */

import { Agent } from "@mastra/core/agent";
import { createTool } from "@mastra/core/tools";
import { z } from "zod";
import { CREATIVE_AGENT_PROMPT } from "./prompts.js";
import * as fs from "./tools/filesystem.js";
import { executePythonCode } from "./tools/sandbox.js";
import { extractCodeBlocks } from "./utils.js";
import type { EngineResponse, HistoryMessage, ToolCallInfo } from "./engine.js";

const DEFAULT_MODEL = "openai/gpt-4o";
const MAX_STEPS = 20;

function modelIdToMastra(modelId: string | null): string {
  const name = (modelId || "").toLowerCase();
  if (name.startsWith("claude")) return `anthropic/${name}`;
  if (name.startsWith("gemini")) return `google/${name}`;
  if (name) return name.includes("/") ? name : `openai/${name}`;
  return DEFAULT_MODEL;
}

function createMastraTools(workspacePath: string, filesChanged: string[]) {
  const root = workspacePath;
  return {
    read_file: createTool({
      id: "read_file",
      description:
        "Read a file from the workspace. path is relative to the workspace root (e.g. src/main.py).",
      inputSchema: z.object({ path: z.string().describe("Relative path to file") }),
      execute: async (inputData) => {
        try {
          return await fs.readFile(inputData.path, root);
        } catch (e) {
          return `Error: ${e instanceof Error ? e.message : e}`;
        }
      },
    }),
    write_file: createTool({
      id: "write_file",
      description:
        "Create or overwrite a file in the workspace. path is relative; creates directories if needed. You must provide both path and content (the full file body).",
      inputSchema: z.object({
        path: z.string().describe("Relative path to the file, e.g. index.html or src/sketch.js"),
        content: z.string().default("").describe("The complete file content to write. Required."),
      }),
      execute: async (inputData) => {
        if (
          inputData.content === undefined ||
          inputData.content === null ||
          String(inputData.content).trim() === ""
        ) {
          return "Error: content is required. Call write_file again with the full file content as the content argument.";
        }
        try {
          const out = await fs.writeFile(inputData.path, inputData.content, root);
          filesChanged.push(inputData.path);
          return out;
        } catch (e) {
          return `Error: ${e instanceof Error ? e.message : e}`;
        }
      },
    }),
    edit_file: createTool({
      id: "edit_file",
      description: "Replace the first occurrence of old_string with new_string in the file at path.",
      inputSchema: z.object({
        path: z.string(),
        old_string: z.string(),
        new_string: z.string(),
      }),
      execute: async (inputData) => {
        try {
          const out = await fs.editFile(
            inputData.path,
            inputData.old_string,
            inputData.new_string,
            root
          );
          filesChanged.push(inputData.path);
          return out;
        } catch (e) {
          return `Error: ${e instanceof Error ? e.message : e}`;
        }
      },
    }),
    list_files: createTool({
      id: "list_files",
      description:
        "List files and directories at path (relative to workspace). Use recursive=True for full tree.",
      inputSchema: z.object({
        path: z.string().default("."),
        recursive: z.boolean().default(false),
      }),
      execute: async (inputData) => {
        try {
          return await fs.listFiles(inputData.path, root, inputData.recursive);
        } catch (e) {
          return `Error: ${e instanceof Error ? e.message : e}`;
        }
      },
    }),
    glob_files: createTool({
      id: "glob_files",
      description:
        "Find files matching glob pattern (e.g. **/*.py). Returns newline-separated paths.",
      inputSchema: z.object({ pattern: z.string() }),
      execute: async (inputData) => {
        try {
          return await fs.globFiles(inputData.pattern, root);
        } catch (e) {
          return `Error: ${e instanceof Error ? e.message : e}`;
        }
      },
    }),
    grep_files: createTool({
      id: "grep_files",
      description:
        "Search file contents for regex pattern. Optional glob_pattern to limit files (default all).",
      inputSchema: z.object({
        pattern: z.string(),
        glob_pattern: z.string().default("**/*"),
      }),
      execute: async (inputData) => {
        try {
          return await fs.grepFiles(inputData.pattern, root, inputData.glob_pattern);
        } catch (e) {
          return `Error: ${e instanceof Error ? e.message : e}`;
        }
      },
    }),
    execute_python_code: createTool({
      id: "execute_python_code",
      description:
        "Execute Python code in a sandbox and return the output. Use for running scripts or computations.",
      inputSchema: z.object({ code: z.string() }),
      execute: async (inputData) => {
        try {
          return await executePythonCode(inputData.code);
        } catch (e) {
          return `Error: ${e instanceof Error ? e.message : e}`;
        }
      },
    }),
  };
}

function buildMessages(history: HistoryMessage[], currentMessage: string): { role: "user" | "assistant"; content: string }[] {
  const messages: { role: "user" | "assistant"; content: string }[] = [];
  for (const h of history) {
    messages.push({ role: h.role, content: h.content });
  }
  messages.push({ role: "user", content: currentMessage });
  return messages;
}

export async function runMastraAgent(
  message: string,
  history: HistoryMessage[],
  workspacePath: string,
  model: string | null
): Promise<EngineResponse> {
  const filesChanged: string[] = [];
  const toolCalls: ToolCallInfo[] = [];
  const tools = createMastraTools(workspacePath, filesChanged);
  const modelId = modelIdToMastra(model);

  const agent = new Agent({
    id: "chatooli-creative",
    name: "Chatooli Creative",
    instructions: CREATIVE_AGENT_PROMPT,
    model: modelId,
    tools,
  });

  const messages = buildMessages(history, message);

  const result = await agent.generate(messages as Parameters<Agent["generate"]>[0], {
    maxSteps: MAX_STEPS,
  });

  // Build tool_calls from result.steps (each step has toolCalls + toolResults)
  for (const step of result.steps ?? []) {
    const stepCalls = step.toolCalls ?? [];
    const stepResults = step.toolResults ?? [];
    for (let i = 0; i < stepCalls.length; i++) {
      const chunk = stepCalls[i];
      const payload = chunk?.payload ?? chunk;
      const name =
        (payload as { toolName?: string }).toolName ?? "unknown";
      const args =
        (payload as { args?: Record<string, unknown> }).args ?? {};
      const resChunk = stepResults[i];
      const resPayload = resChunk?.payload ?? resChunk;
      const resultStr =
        typeof resPayload === "string"
          ? resPayload
          : resPayload != null && typeof resPayload === "object" && "result" in resPayload
            ? String((resPayload as { result: unknown }).result)
            : resPayload != null
              ? JSON.stringify(resPayload)
              : "";
      const truncated = resultStr.length > 500 ? resultStr.slice(0, 500) + "..." : resultStr;
      toolCalls.push({ name, args, result: truncated });
    }
  }

  const text = result.text ?? "";
  const codeBlocks = extractCodeBlocks(text);
  return {
    text,
    code_blocks: codeBlocks,
    files_changed: filesChanged,
    tool_calls: toolCalls,
  };
}
