/** Tapd MCP 客户端：通过 MCP 协议调用「腾讯云 TAPD MCP Server」。
 *
 * 个人访问令牌（TAPD_ACCESS_TOKEN）比 API 账号好申请，不需要公司管理员开权限。
 *
 * 两种传输：
 * - streamable-http：url 填腾讯云托管 MCP 的专属连接地址（tapd.mcp.url），可选 token
 * - stdio：本地启动服务端（command+args，如 npx --no-install @xihe-lab/tapd-mcp-server），
 *   通过 env 传入 TAPD_ACCESS_TOKEN
 *
 * 用官方 @modelcontextprotocol/sdk 的 Client，连接后运行时 listTools() 自动发现工具，
 * 按名称/描述匹配到四个操作（list_bugs / get_bug / update_bug / add_comment），
 * 参数按 schema 过滤。工具名可用 config.yaml tapd.mcp.tool_map 显式覆盖。
 */

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { bugFromDict } from "./models.js";
import type { Bug } from "./models.js";
import { TapdError, type TapdAttachmentItem } from "./tapd.js";
import {
  extractTapdAttachmentIdFromUrl,
  extractTapdMediaReferences,
  type AgentMediaInput,
  type TapdMediaReference,
} from "./media.js";

const _BUG_HINTS = ["bug", "defect", "缺陷", "bugtrace", "bug_trace"];
const MCP_CONNECT_TIMEOUT_MS = 20_000;
const MEDIA_TOOL_TIMEOUT_MS = 15_000;
const MCP_STDERR_TAIL_CHARS = 4000;
/** 普通工具调用的时限。只有这一档超时才说明连接/子进程失去响应（媒体等短时限调用超时不算）。 */
const MCP_CALL_TIMEOUT_MS = 120_000;

// 已确认的官方 mcp-server-tapd / @xihe-lab/tapd-mcp-server 工具名（可被 config 覆盖）
const _DEFAULT_TOOL_MAP: Record<string, string> = {
  list_bugs: "tapd_get_bugs",
  get_bug: "tapd_get_bugs", // 传 id 取单个
  update_bug: "tapd_update_bug",
  add_comment: "tapd_create_comment", // 注意内容参数是 description
  get_comments: "tapd_get_comments",
  get_attachments: "tapd_get_attachments",
  mini_get_attachments: "tapd_mini_get_attachments",
  get_attachment_download_url: "tapd_get_attachment_download_url",
  mini_get_attachment_download_url: "tapd_mini_get_attachment_download_url",
  get_image_url: "tapd_get_image_url",
};

const _OP_VERBS: Record<string, string[]> = {
  list_bugs: ["list", "query", "search", "get", "view", "获取", "查询", "列表", "我的", "拉取"],
  get_bug: ["get", "detail", "info", "find", "获取", "详情", "查询", "查找"],
  update_bug: ["update", "edit", "modify", "change", "set", "更新", "修改", "编辑", "变更"],
  add_comment: ["add", "create", "comment", "新增", "添加", "评论", "创建"],
};

const _TOOL_MAP_KEYS = [
  "list_bugs", "get_bug", "update_bug", "add_comment", "get_comments",
  "get_attachments", "get_attachment_download_url", "get_image_url",
] as const;
function firstHttpUrl(value: unknown): string | undefined {
  if (typeof value === "string") {
    return /https?:\/\/[^\s<>"']+/i.exec(value)?.[0]?.replace(/[),.;，。；]+$/g, "");
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = firstHttpUrl(item);
      if (found) return found;
    }
  } else if (value && typeof value === "object") {
    for (const item of Object.values(value as Record<string, unknown>)) {
      const found = firstHttpUrl(item);
      if (found) return found;
    }
  }
  return undefined;
}

function unwrapRow(item: unknown): Record<string, unknown> | undefined {
  if (!item || typeof item !== "object" || Array.isArray(item)) return undefined;
  const raw = item as Record<string, unknown>;
  const nested = Object.values(raw).find((value) => value && typeof value === "object" && !Array.isArray(value));
  return (nested && !("id" in raw) ? nested : raw) as Record<string, unknown>;
}

function parseAttachmentItems(value: unknown, expectedEntryId?: string): TapdAttachmentItem[] {
  const rows = extractList(value) ?? (Array.isArray(value) ? value : []);
  const out: TapdAttachmentItem[] = [];
  for (const item of rows) {
    const data = unwrapRow(item);
    if (!data) continue;
    // 防御性校验：若服务端忽略筛选参数返回了其他单据的附件，按 entry_id 严格过滤，绝不跨单混入。
    const entryId = String(data.entry_id ?? data.entity_id ?? "").trim();
    if (expectedEntryId && entryId && entryId !== expectedEntryId) continue;
    const name = String(data.filename ?? data.file_name ?? data.name ?? "").trim();
    const mime = String(data.mime_type ?? data.content_type ?? "").trim() || undefined;
    const url = String(data.download_url ?? data.url ?? data.path ?? "").trim();
    const id = String(data.id ?? data.attachment_id ?? data.file_id ?? "").trim() || undefined;
    if (!name && !url && !id) continue;
    const sizeRaw = Number(data.size ?? data.file_size ?? data.filesize);
    out.push({
      id,
      name: name || id || "attachment",
      mime,
      url,
      size: Number.isFinite(sizeRaw) && sizeRaw > 0 ? sizeRaw : undefined,
      owner: String(data.owner ?? "").trim() || undefined,
      created: String(data.created ?? "").trim() || undefined,
    });
  }
  return out;
}

function attachmentItemsToMediaReferences(items: TapdAttachmentItem[]): TapdMediaReference[] {
  const refs: TapdMediaReference[] = [];
  for (const item of items) {
    const probe = `${item.name} ${item.url} ${item.mime ?? ""}`;
    const kind = /(?:^|\s)image\//i.test(probe) || /\.(?:avif|bmp|gif|jpe?g|png|svg|webp)(?:$|[?#\s])/i.test(probe)
      ? "image"
      : /(?:^|\s)video\//i.test(probe) || /\.(?:avi|m4v|mkv|mov|mp4|mpeg|mpg|webm)(?:$|[?#\s])/i.test(probe)
        ? "video"
        : undefined;
    if (!kind) continue;
    refs.push({
      kind,
      url: item.url,
      name: item.name || undefined,
      attachmentId: item.id,
    });
  }
  return refs;
}

function lower(text: unknown): string {
  return String(text ?? "").toLowerCase();
}

function inputProps(tool: Tool): Record<string, unknown> | undefined {
  const schema = tool.inputSchema as { properties?: Record<string, unknown> } | undefined;
  return schema?.properties;
}

/** 在已发现工具里按名称/描述为操作挑选最合适的工具名（启发式兜底）。 */
function matchTool(tools: Record<string, Tool>, op: string): string | undefined {
  const exact = Object.keys(tools).filter(
    (n) => n === op || n.endsWith(op) || op.endsWith(n),
  );
  if (exact.length) return exact.sort((a, b) => a.length - b.length)[0];

  const verbs = _OP_VERBS[op] ?? [];
  const needComment = op === "add_comment";
  let bestName: string | undefined;
  let bestScore = 0;
  for (const [name, tool] of Object.entries(tools)) {
    const desc = lower(tool.description ?? "");
    const hay = lower(name) + " " + desc;
    if (op !== "add_comment" && !_BUG_HINTS.some((h) => hay.includes(h))) continue;
    if (needComment && !hay.includes("comment") && !hay.includes("评论")) continue;
    if ((op === "list_bugs" || op === "get_bug") && name.includes("count")) continue;
    let score = verbs.reduce((acc, v) => acc + (hay.includes(v) ? 1 : 0), 0);
    // 参数加分：列表类工具通常带 limit/page/current_owner
    const props = inputProps(tool);
    if (props) {
      if ("limit" in props && "page" in props) score += 2;
      if ("current_owner" in props) score += 1;
    }
    if (score > bestScore) {
      bestScore = score;
      bestName = name;
    }
  }
  return bestScore > 0 ? bestName : undefined;
}

function tryParseJson(text: string): unknown {
  const t = (text ?? "").trim();
  if (!t) return undefined;
  try {
    return JSON.parse(t);
  } catch {
    // 尝试从文本中提取 json 代码块
  }
  const m = /```(?:json)?\s*(\{.*?\}|\[.*?\])\s*```/s.exec(t);
  if (m) {
    try {
      return JSON.parse(m[1]);
    } catch {
      // ignore
    }
  }
  return undefined;
}

/** 处理 mcp2 的 structuredContent={'result': <值>} 包装，并尝试把 JSON 字符串解析为对象。 */
function unwrap(value: unknown): unknown {
  if (value && typeof value === "object") {
    const keys = Object.keys(value as Record<string, unknown>);
    if (keys.length && keys.every((k) => k === "result")) {
      value = (value as Record<string, unknown>).result;
    }
  }
  if (typeof value === "string") {
    const parsed = tryParseJson(value);
    if (parsed !== undefined) value = parsed;
  }
  return value;
}

interface LooseCallResult {
  content?: { type?: string; text?: string }[];
  structuredContent?: unknown;
  structured_content?: unknown;
  isError?: boolean;
  is_error?: boolean;
}

/** 把 MCP CallToolResult 归一化为 {text, data, isError}。 */
function normalizeToolResult(result: unknown): { text: string; data: unknown; isError: boolean } {
  const r = (result ?? {}) as LooseCallResult;
  const textParts: string[] = [];
  for (const block of r.content ?? []) {
    if (block && typeof block === "object" && "text" in block && block.text) {
      textParts.push(String(block.text));
    }
  }
  let data = unwrap(r.structuredContent ?? r.structured_content ?? undefined);
  if (data === undefined) data = tryParseJson(textParts.join("\n"));
  return { text: textParts.join("\n"), data, isError: Boolean(r.isError ?? r.is_error) };
}

function extractList(data: unknown): unknown[] | undefined {
  if (Array.isArray(data)) return data;
  if (data && typeof data === "object") {
    for (const key of ["data", "items", "bugs", "list", "result", "records"]) {
      const val = (data as Record<string, unknown>)[key];
      if (Array.isArray(val)) return val;
    }
  }
  return undefined;
}

/** 把 schema 属性类型强转（如 workspace_id 要求 number、id 要求 string）。 */
function coerce(value: unknown, prop: unknown): unknown {
  if (!prop || typeof prop !== "object") return value;
  const p = prop as { type?: string };
  const ptype = p.type;
  if ((ptype === "integer" || ptype === "number") && typeof value === "string") {
    const n = ptype === "integer" ? Number.parseInt(value, 10) : Number.parseFloat(value);
    return Number.isNaN(n) ? value : n;
  }
  if (ptype === "boolean" && typeof value === "string") {
    return ["1", "true", "yes", "是", "y"].includes(value.trim().toLowerCase());
  }
  if (ptype === "string" && typeof value !== "string") return String(value);
  return value;
}

export class TapdMcpClient {
  workspaceId: string;
  private mcp: Record<string, unknown>;
  private toolMap: Record<string, string>;
  private client: Client | undefined;
  private tools: Record<string, Tool> = {};
  private connecting: Promise<void> | undefined;
  private stderrTail = "";

  constructor(workspaceId: string, mcpCfg: Record<string, unknown> = {}) {
    this.workspaceId = String(workspaceId);
    this.mcp = mcpCfg;
    this.toolMap = {
      ..._DEFAULT_TOOL_MAP,
      ...((this.mcp.tool_map ?? {}) as Record<string, string>),
    };
  }

  private env(): Record<string, string> {
    const env: Record<string, string> = { ...process.env } as Record<string, string>;
    const cfg = this.mcp;
    if (cfg.access_token) env.TAPD_ACCESS_TOKEN = String(cfg.access_token);
    if (cfg.api_user) env.TAPD_API_USER = String(cfg.api_user);
    if (cfg.api_password) env.TAPD_API_PASSWORD = String(cfg.api_password);
    if (cfg.api_base_url) env.TAPD_API_BASE_URL = String(cfg.api_base_url);
    if (cfg.tapd_base_url) env.TAPD_BASE_URL = String(cfg.tapd_base_url);
    env.TAPD_DEFAULT_WORKSPACE_ID = this.workspaceId;
    return env;
  }

  private makeTransport(): StdioClientTransport | StreamableHTTPClientTransport {
    const transport = String(this.mcp.transport ?? "streamable-http");
    if (transport === "stdio") {
      return new StdioClientTransport({
        command: String(this.mcp.command ?? "uvx"),
        args: Array.isArray(this.mcp.args) ? (this.mcp.args as string[]).map(String) : ["mcp-server-tapd"],
        env: this.env(),
        stderr: "pipe",
      });
    }
    const url = String(this.mcp.url ?? "");
    if (!url) {
      throw new TapdError(
        "未配置 Tapd MCP 的 url（config.yaml tapd.mcp.url），" +
        "在腾讯云控制台 MCP Server 页面获取托管连接地址；或改用 transport: stdio",
      );
    }
    const token = String(this.mcp.token ?? process.env.MCP_TOKEN ?? "");
    if (token) {
      return new StreamableHTTPClientTransport(new URL(url), {
        requestInit: { headers: { Authorization: `Bearer ${token}` } },
      });
    }
    return new StreamableHTTPClientTransport(new URL(url));
  }

  private async connect(): Promise<void> {
    if (this.client) return;
    if (this.connecting) return this.connecting;
    this.connecting = this.doConnect();
    try {
      await this.connecting;
    } finally {
      this.connecting = undefined;
    }
  }

  private async doConnect(): Promise<void> {
    const transport = this.makeTransport();
    // stdio 子进程的 stderr 必须持续读走：SDK 把它接进 PassThrough，没人消费时背压会一路
    // 传回子进程，stderr 管道写满后子进程阻塞，之后每个请求都只能等到超时。只保留尾部用于报错。
    if (transport instanceof StdioClientTransport) {
      transport.stderr?.on("data", (chunk: Buffer | string) => {
        this.stderrTail = (this.stderrTail + String(chunk)).slice(-MCP_STDERR_TAIL_CHARS);
      });
    }
    const client = new Client({ name: "tapd-bugfix-agent", version: "0.2.0" });
    // 子进程退出 / 连接断开：丢弃缓存的 client，下一次调用重新连接。
    client.onclose = () => {
      if (this.client === client) this.client = undefined;
    };
    try {
      await client.connect(transport, {
        timeout: MCP_CONNECT_TIMEOUT_MS,
        maxTotalTimeout: MCP_CONNECT_TIMEOUT_MS,
      });
      const result = await client.listTools(undefined, {
        timeout: MCP_CONNECT_TIMEOUT_MS,
        maxTotalTimeout: MCP_CONNECT_TIMEOUT_MS,
      });
      this.tools = {};
      for (const t of result.tools ?? []) this.tools[t.name] = t;
    } catch (exc) {
      // 握手失败时子进程可能已经启动：关掉它，避免每次重连都遗留一个进程。
      await client.close().catch(() => {});
      throw this.withStderr(exc);
    }
    this.client = client;
  }

  /** 关闭连接并结束 stdio 子进程。之后的调用会重新连接。 */
  async close(): Promise<void> {
    const client = this.client;
    this.client = undefined;
    await client?.close().catch(() => {});
  }

  private async call(
    name: string,
    arguments_: Record<string, unknown>,
    timeoutMs = MCP_CALL_TIMEOUT_MS,
    signal?: AbortSignal,
  ): Promise<{ text: string; data: unknown; isError: boolean }> {
    await this.connect();
    const client = this.client!;
    try {
      const result = await client.callTool(
        { name, arguments: arguments_ },
        undefined,
        { timeout: timeoutMs, maxTotalTimeout: timeoutMs, signal },
      );
      return normalizeToolResult(result);
    } catch (exc) {
      // 断连、或普通调用整段超时后不能继续复用这条连接：子进程可能已卡死，复用只会让之后
      // 每次调用都超时。关掉它（同时结束子进程），下一次调用自动重连。媒体这类短时限调用
      // 并行且允许个别超时，不能因此掐断同批的其它调用。
      const lostConnection = exc instanceof McpError && (exc.code === ErrorCode.ConnectionClosed
        || (exc.code === ErrorCode.RequestTimeout && timeoutMs >= MCP_CALL_TIMEOUT_MS));
      if (lostConnection) {
        if (this.client === client) await this.close();
        throw this.withStderr(exc);
      }
      throw exc;
    }
  }

  /** 把子进程最近的 stderr 附到错误上，便于定位 MCP 服务端自身的问题。 */
  private withStderr(exc: unknown): unknown {
    const tail = this.stderrTail.trim();
    if (!tail || !(exc instanceof Error)) return exc;
    exc.message += `（MCP stderr 尾部: ${tail.slice(-500)}）`;
    return exc;
  }

  private toolFor(op: string): string {
    const override = this.toolMap[op];
    if (override && this.tools[override]) return override;
    const name = matchTool(this.tools, op);
    if (!name) {
      throw new TapdError(
        `未找到适配 ${op} 的 MCP 工具。可用工具: ${Object.keys(this.tools).sort().join(", ")}。` +
        `可用 config.yaml tapd.mcp.tool_map.${op} 显式指定。`,
      );
    }
    return name;
  }

  private filterArgs(name: string, kwargs: Record<string, unknown>): Record<string, unknown> {
    const tool = this.tools[name];
    const props = tool ? inputProps(tool) : undefined;
    if (!props) return { ...kwargs };
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(kwargs)) {
      if (k in props) out[k] = coerce(v, props[k]);
    }
    return out;
  }

  private parseBug(data: unknown, bugId?: string): Bug {
    let d = data;
    if (Array.isArray(d)) d = d[0] ?? {};
    if (d && typeof d === "object") {
      const obj = d as Record<string, unknown>;
      for (const key of ["data", "result", "bug"]) {
        const val = obj[key];
        if (Array.isArray(val) && val.length) {
          d = val[0];
          break;
        }
        if (val && typeof val === "object") {
          d = val;
          break;
        }
      }
      const obj2 = d as Record<string, unknown>;
      if (!("id" in obj2) && !("title" in obj2)) {
        for (const v of Object.values(obj2)) {
          if (v && typeof v === "object") {
            const cand = v as Record<string, unknown>;
            if ("id" in cand || "title" in cand) {
              d = cand;
              break;
            }
          }
        }
      }
    }
    if (!d || typeof d !== "object") {
      throw new TapdError(`无法从 MCP 结果解析 Bug: ${String(data ?? "").slice(0, 300)}`);
    }
    const obj = d as Record<string, unknown>;
    if (obj.id === undefined || obj.id === null || obj.id === "") obj.id = bugId ?? 0;
    return bugFromDict(obj, this.workspaceId);
  }

  // ---------- 业务接口（与 REST TapdClient 对齐）----------
  // 注意：toolFor 依赖 this.tools，必须先 connect()（listTools 填充）再取工具名。
  async listBugs(currentOwner?: string): Promise<Bug[]> {
    await this.connect();
    const name = this.toolFor("list_bugs");
    const kwargs: Record<string, unknown> = {
      workspace_id: this.workspaceId,
      current_owner: currentOwner ?? "",
      owner: currentOwner ?? "",
      workspaceId: this.workspaceId,
      limit: 200,
      page: 1,
    };
    const result = await this.call(name, this.filterArgs(name, kwargs));
    if (result.isError) {
      throw new TapdError(`MCP 工具 ${name} 报错: ${result.text.slice(0, 300)}`);
    }
    const items = extractList(result.data);
    if (items === undefined) {
      throw new TapdError(
        `MCP 工具 ${name} 返回无法解析的列表（原始输出）:\n${result.text.slice(0, 800)}`,
      );
    }
    return items.filter((it) => it && typeof it === "object").map(
      (it) => bugFromDict(it, this.workspaceId),
    );
  }

  async getBug(bugId: string): Promise<Bug> {
    await this.connect();
    const name = this.toolFor("get_bug");
    const kwargs: Record<string, unknown> = {
      workspace_id: this.workspaceId,
      id: bugId,
      bug_id: bugId,
      workspaceId: this.workspaceId,
    };
    const result = await this.call(name, this.filterArgs(name, kwargs));
    return this.parseBug(result.data, bugId);
  }

  async updateBug(bugId: string, fields: Record<string, unknown>): Promise<unknown> {
    await this.connect();
    const name = this.toolFor("update_bug");
    const kwargs: Record<string, unknown> = {
      workspace_id: this.workspaceId,
      id: bugId,
      bug_id: bugId,
      workspaceId: this.workspaceId,
      ...fields,
    };
    return this.call(name, this.filterArgs(name, kwargs));
  }

  async addComment(bugId: string, content: string): Promise<unknown> {
    await this.connect();
    const name = this.toolFor("add_comment");
    const kwargs: Record<string, unknown> = {
      workspace_id: this.workspaceId,
      id: bugId,
      bug_id: bugId,
      entry_id: bugId,
      entry_type: "bug",
      content,
      description: content, // tapd_create_comment 的内容参数是 description
      workspaceId: this.workspaceId,
    };
    return this.call(name, this.filterArgs(name, kwargs));
  }

  async getComments(bugId: string, options: { signal?: AbortSignal } = {}): Promise<Record<string, unknown>[]> {
    await this.connect();
    const tool = this.tools[this.toolMap.get_comments] ? this.toolMap.get_comments : undefined;
    if (!tool) return [];
    const result = await this.call(tool, this.filterArgs(tool, {
      workspace_id: this.workspaceId,
      entry_id: bugId,
      entry_type: "bug",
      limit: 200,
      page: 1,
      order: "created asc",
    }), MEDIA_TOOL_TIMEOUT_MS, options.signal);
    if (result.isError) return [];
    const rows = extractList(result.data ?? result.text) ?? (Array.isArray(result.data) ? result.data : []);
    return rows
      .map(unwrapRow)
      .filter((row): row is Record<string, unknown> => Boolean(row));
  }

  async getAttachments(bugId: string, options: { signal?: AbortSignal } = {}): Promise<TapdAttachmentItem[]> {
    await this.connect();
    // 优先使用带 entry_id 参数的 tapd_mini_get_attachments（调用标准 /attachments 接口并真正按单号过滤）；
    // @xihe-lab/tapd-mcp-server 的 tapd_get_attachments 传的是 entity_id，会被 TAPD 忽略导致返回全项目前 200 条。
    const miniTool = this.tools[this.toolMap.mini_get_attachments] ? this.toolMap.mini_get_attachments : undefined;
    const stdTool = this.tools[this.toolMap.get_attachments] ? this.toolMap.get_attachments : undefined;
    const listTool = miniTool ?? stdTool;
    if (!listTool) return [];
    const result = await this.call(listTool, this.filterArgs(listTool, {
      workspace_id: this.workspaceId,
      entry_id: bugId,
      entity_id: bugId,
      entity_type: "bug",
      limit: 200,
      page: 1,
    }), MEDIA_TOOL_TIMEOUT_MS, options.signal);
    if (result.isError) return [];
    return parseAttachmentItems(result.data ?? result.text, bugId);
  }

  async resolveAttachmentDownloadUrl(
    attachment: Pick<TapdAttachmentItem, "id" | "name" | "url">,
    options: { signal?: AbortSignal } = {},
  ): Promise<string | undefined> {
    await this.connect();
    const attachmentId = attachment.id || (attachment.url ? extractTapdAttachmentIdFromUrl(attachment.url) : undefined);
    // Bug 附件下载在 TAPD 走 /attachments/down（tapd_mini_get_attachment_download_url）；
    // /attachments/documents_down（tapd_get_attachment_download_url）在普通项目常报 403，作为次选兜底。
    const dlTools = [
      this.toolMap.mini_get_attachment_download_url,
      this.toolMap.get_attachment_download_url,
    ].filter((name): name is string => Boolean(name && this.tools[name]));
    if (attachmentId && dlTools.length) {
      for (const tool of dlTools) {
        try {
          const result = await this.call(tool, this.filterArgs(tool, {
            workspace_id: this.workspaceId,
            id: attachmentId,
            filename: attachment.name ?? "",
          }), MEDIA_TOOL_TIMEOUT_MS, options.signal);
          if (!result.isError) {
            const resolved = firstHttpUrl(result.data) ?? firstHttpUrl(result.text);
            if (resolved) return resolved;
          }
        } catch {
          // 当前工具报错（如 403 documents_down）时尝试下一个下载工具
        }
      }
    }
    return attachment.url && /^https?:\/\//i.test(attachment.url) ? attachment.url : undefined;
  }
  async resolveMediaInputs(bug: Bug, options: { signal?: AbortSignal } = {}): Promise<AgentMediaInput[]> {
    await this.connect();
    const refs = extractTapdMediaReferences(bug);
    // 若 bug.raw.attachments 已在 enrich 阶段拉取，extractTapdMediaReferences 已包含它们；
    // 仅在缺失时再查一次 tapd_get_attachments，避免重复调用。
    const hasRawAttachments = Array.isArray(bug.raw?.attachments) && (bug.raw.attachments as unknown[]).length > 0;
    if (!hasRawAttachments) {
      try {
        const items = await this.getAttachments(bug.id, options);
        refs.push(...attachmentItemsToMediaReferences(items));
      } catch {
        // 附件列表权限或网络异常时，仍继续处理描述 HTML 中已有的媒体 URL。
      }
    }

    const resolveOne = async (ref: TapdMediaReference): Promise<AgentMediaInput | undefined> => {
      let url = ref.url;
      const attachmentId = ref.attachmentId || extractTapdAttachmentIdFromUrl(url);
      try {
        const hasDownloadTool = Boolean(
          this.tools[this.toolMap.mini_get_attachment_download_url]
          || this.tools[this.toolMap.get_attachment_download_url],
        );
        if (attachmentId && hasDownloadTool) {
          const resolved = await this.resolveAttachmentDownloadUrl(
            { id: attachmentId, name: ref.name ?? "", url },
            options,
          );
          if (resolved) url = resolved;
        } else {
          let imagePath = "";
          try {
            const parsed = /^https?:\/\//i.test(url) ? new URL(url) : undefined;
            imagePath = parsed?.pathname.startsWith("/tfl/")
              ? `${parsed.pathname}${parsed.search}`
              : url.startsWith("/tfl/") ? url : "";
          } catch {
            imagePath = url.startsWith("/tfl/") ? url : "";
          }
          if (ref.kind === "image" && imagePath && this.tools[this.toolMap.get_image_url]) {
            const tool = this.toolMap.get_image_url;
            const result = await this.call(tool, this.filterArgs(tool, {
              workspace_id: this.workspaceId,
              image_path: imagePath,
            }), MEDIA_TOOL_TIMEOUT_MS, options.signal);
            if (!result.isError) url = firstHttpUrl(result.data) ?? firstHttpUrl(result.text) ?? url;
          }
        }
      } catch {
        // 单个媒体解析失败不阻断 Bug；保留已有绝对 URL 作为文本/多模态降级输入。
      }
      if (!/^https?:\/\//i.test(url)) return undefined;
      return { kind: ref.kind, url, name: ref.name };
    };

    // 临时 URL 相互独立，并行解析，避免 N 个附件把等待时间放大成 N * 单次超时。
    const candidates = await Promise.all(refs.slice(0, 20).map(resolveOne));
    const resolved: AgentMediaInput[] = [];
    const seen = new Set<string>();
    for (const item of candidates) {
      if (!item) continue;
      const { kind, url } = item;
      const key = `${kind}\0${url}`;
      if (seen.has(key)) continue;
      seen.add(key);
      resolved.push(item);
    }
    return resolved.slice(0, 20);
  }

  // ---------- 调试 ----------
  async dumpTools(): Promise<string> {
    await this.connect();
    const lines = [`发现 ${Object.keys(this.tools).length} 个 MCP 工具：`];
    for (const name of Object.keys(this.tools).sort()) {
      const tool = this.tools[name];
      const desc = (tool.description ?? "").trim();
      const props = Object.keys(inputProps(tool) ?? {}).join(", ");
      lines.push(`- ${name}: ${desc.slice(0, 80)}  args=(${props})`);
    }
    return lines.join("\n");
  }
}

export { _TOOL_MAP_KEYS };
