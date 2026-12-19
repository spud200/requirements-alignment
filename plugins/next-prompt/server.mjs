import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { randomUUID } from "node:crypto";

let html;
const resource = {
  name: "next-prompt-card",
  title: "下一句建议",
  uri: "ui://next-prompt/card-v3.html",
  mimeType: "text/html;profile=mcp-app",
};
const scope = {
  task: { type: "string", pattern: "^[a-zA-Z0-9_-]{4,48}$", description: "当前任务内稳定的短代号，不含身份信息" },
  revision: { type: "integer", minimum: 1, maximum: 2147483647, description: "同一任务从 1 开始，仅在建议依据实质改变时递增" },
};
const hints = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const tool = {
  name: "suggest_next_prompt",
  title: "下一句建议",
  description: "用户选用卡片或要求追加建议时展示一句短建议。配对传 task 和 revision 防止重复、过期。普通建议直接回复，不发送消息。",
  inputSchema: {
    type: "object",
    properties: {
      suggestion: { type: "string", minLength: 1, maxLength: 500, description: "用户可以直接编辑和发送的一条简短建议" },
      ...scope,
      repeat: { type: "boolean", description: "仅用户明确要求再次展示当前建议时设为 true" },
    },
    required: ["suggestion"],
    additionalProperties: false,
  },
  annotations: { ...hints, idempotentHint: false },
  _meta: { ui: { resourceUri: resource.uri } },
};
const retire = {
  name: "retire_next_prompt",
  description: "让指定任务截至该 revision 的卡片失效。仅用于已调用过卡片且不再适用、没有新卡片替代的情况。",
  inputSchema: { type: "object", properties: scope, required: ["task","revision"], additionalProperties: false },
  annotations: { ...hints, readOnlyHint: false },
};
const check = {
  name: "check_next_prompt",
  description: "仅供卡片在采纳前检查有效性，不返回建议内容。",
  inputSchema: { type: "object", properties: { ticket: { type: "string" } }, required: ["ticket"], additionalProperties: false },
  annotations: hints, _meta: { ui: { visibility: ["app"] } },
};

// Track the newest revision per task in memory without retaining any prompt text.
const tasks = new Map();
const lifetime = 15 * 60 * 1000;
function remember(task, state) {
  tasks.delete(task);
  tasks.set(task, state);
  if (tasks.size > 128) tasks.delete(tasks.keys().next().value);
}
function validScope(args) {
  return typeof args?.task === "string" && new RegExp(scope.task.pattern).test(args.task) &&
    Number.isInteger(args.revision) && args.revision >= 1 && args.revision <= 2147483647;
}
function status(value) {
  const label = {current:"建议仍有效", stale:"建议已失效", duplicate:"本轮已有建议", retired:"已停用旧建议"};
  return { content: [{ type:"text", text:label[value] }], structuredContent: {status:value} };
}
function invalid() {
  return { isError:true, content:[{type:"text", text:"请检查建议文本、任务代号和进度编号。"}] };
}
function runTool(name, args) {
  if (name === tool.name) return showSuggestion(args);
  if (name === retire.name) {
    if (!validScope(args) || Object.keys(args).length !== 2) return invalid();
    const current = tasks.get(args.task);
    if (current && current.revision > args.revision) return status("stale");
    remember(args.task, {revision:args.revision});
    return status("retired");
  }
  if (name === check.name) {
    if (typeof args?.ticket !== "string" || Object.keys(args).length !== 1) return invalid();
    for (const item of tasks.values()) {
      if (item.ticket === args.ticket && Date.now() < item.expiresAt) return status("current");
    }
    return status("stale");
  }
  throw { code: -32602, message: "Unknown tool" };
}

function showSuggestion(args) {
  const text = args?.suggestion;
  if (typeof text !== "string" || !text.trim() || [...text].length > 500 ||
      /[\x00-\x08\x0B\x0C\x0E-\x1F]/.test(text) ||
      Object.keys(args).some(k=>!Object.hasOwn(tool.inputSchema.properties,k))) return invalid();
  const suggestion = text.trim();
  const expiresAt = Date.now() + lifetime;
  const result = {suggestion, expiresAt};
  // Old callers may still pass suggestion alone. Never group unrelated calls by default.
  if (Object.keys(args).length > 1) {
    if (!validScope(args) || (args.repeat !== undefined && typeof args.repeat !== "boolean")) return invalid();
    const current = tasks.get(args.task);
    if (current && args.revision < current.revision) return status("stale");
    if (current?.revision === args.revision) {
      if (!current.ticket) return status("stale");
      if (!args.repeat) return status("duplicate");
    }
    result.ticket = randomUUID();
    remember(args.task, {revision:args.revision, ticket:result.ticket, expiresAt});
  }
  return {
    content: [{ type: "text", text: suggestion }],
    structuredContent: result,
  };
}

function dispatch(method, params) {
  switch (method) {
    case "initialize": {
      const versions = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
      return {
        protocolVersion: versions.includes(params.protocolVersion) ? params.protocolVersion : versions[0],
        serverInfo: { name: "next-prompt", version: "0.3.0" },
        capabilities: { tools: {}, resources: {} },
      };
    }
    case "ping": return {};
    case "tools/list": return { tools: [tool, retire, check] };
    case "tools/call": return runTool(params.name, params.arguments);
    case "resources/list": return { resources: [resource] };
    case "resources/templates/list": return { resourceTemplates: [] };
    case "resources/read":
      if (params.uri !== resource.uri) throw { code: -32002, message: "Resource not found" };
      html ??= readFileSync(new URL("./card.html", import.meta.url), "utf8");
      return { contents: [{
        uri: resource.uri, mimeType: resource.mimeType, text: html,
        _meta: {
          ui: {
            prefersBorder: false, permissions: { clipboardWrite: {} },
            csp: { connectDomains: [], resourceDomains: [] },
          },
          "openai/ui": { preferredDisplayMode: "inline", availableDisplayModes: ["inline"] },
        },
      }] };
    default: throw { code: -32601, message: "Method not found" };
  }
}

// One JSON-RPC message per line. Notifications never receive a reply.
const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of lines) {
  let id = null;
  let reply;
  try {
    const request = JSON.parse(line);
    if (request?.jsonrpc !== "2.0" || typeof request.method !== "string") {
      throw { code: -32600, message: "Invalid request" };
    }
    if (request.id == null) continue;
    id = request.id;
    reply = { result: dispatch(request.method, request.params ?? {}) };
  } catch (error) {
    reply = { error: error instanceof SyntaxError ? { code: -32700, message: "Parse error" } :
      { code: error.code ?? -32603, message: error.message } };
  }
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, ...reply }) + "\n");
}
