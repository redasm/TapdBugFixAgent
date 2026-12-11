/** Tapd 后端客户端。
 *
 * - TapdClient：OpenAPI REST（HTTP Basic Auth，api_user/api_password）
 * - TapdMcpClient：MCP（个人访问令牌，@modelcontextprotocol/sdk）——见 tapdMcp.ts
 * - createTapdClient：按 config.tapd.backend 返回对应实现
 */

import { bugFromDict } from "./models.js";
import type { Bug } from "./models.js";
import type { Config } from "./config.js";
import { TapdMcpClient } from "./tapdMcp.js";
import { extractTapdMediaReferences, type AgentMediaInput } from "./media.js";

const BASE_URL = "https://api.tapd.cn";
const PAGE_SIZE = 200;
const RETRY_TIMES = 2;
const RETRY_BACKOFF_MS = 2000;
const TIMEOUT_MS = 30000;

export class TapdError extends Error {}

export interface TapdAttachmentItem {
  id?: string;
  name: string;
  mime?: string;
  url: string;
  size?: number;
  owner?: string;
  created?: string;
  local_path?: string;
}

export interface TapdBackend {
  listBugs(currentOwner?: string): Promise<Bug[]>;
  getBug(bugId: string): Promise<Bug>;
  updateBug(bugId: string, fields: Record<string, unknown>): Promise<unknown>;
  addComment(bugId: string, content: string): Promise<unknown>;
  getComments?(bugId: string, options?: { signal?: AbortSignal }): Promise<Record<string, unknown>[]>;
  getAttachments?(bugId: string, options?: { signal?: AbortSignal }): Promise<TapdAttachmentItem[]>;
  resolveAttachmentDownloadUrl?(
    attachment: Pick<TapdAttachmentItem, "id" | "name" | "url">,
    options?: { signal?: AbortSignal },
  ): Promise<string | undefined>;
  resolveMediaInputs?(bug: Bug, options?: { signal?: AbortSignal }): Promise<AgentMediaInput[]>;
  /** 释放底层连接（MCP 后端会结束 stdio 子进程）；REST 后端无需实现。 */
  close?(): Promise<void>;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

export class TapdClient implements TapdBackend {
  private apiUser: string;
  private apiPassword: string;
  workspaceId: string;

  constructor(apiUser: string, apiPassword: string, workspaceId: string) {
    this.apiUser = apiUser;
    this.apiPassword = apiPassword;
    this.workspaceId = String(workspaceId);
  }

  private async request(
    method: "GET" | "POST",
    path: string,
    query: Record<string, unknown> = {},
    data: Record<string, unknown> = {},
  ): Promise<Record<string, unknown>> {
    const url = new URL(BASE_URL + path);
    for (const [k, v] of Object.entries(query)) url.searchParams.set(k, String(v));
    const headers: Record<string, string> = {
      "User-Agent": "TapdBugFixAgent/0.2",
    };
    if (this.apiUser) {
      headers.Authorization = "Basic " + Buffer.from(`${this.apiUser}:${this.apiPassword}`).toString("base64");
    }
    let body: string | undefined;
    if (method === "POST") {
      headers["Content-Type"] = "application/x-www-form-urlencoded";
      const params = new URLSearchParams();
      for (const [k, v] of Object.entries(data)) params.set(k, String(v));
      body = params.toString();
    }

    let lastErr: Error | undefined;
    for (let attempt = 0; attempt <= RETRY_TIMES; attempt++) {
      try {
        const resp = await fetch(url, {
          method,
          headers,
          body,
          signal: AbortSignal.timeout(TIMEOUT_MS),
        });
        if (resp.status === 429 || [500, 502, 503, 504].includes(resp.status)) {
          if (attempt < RETRY_TIMES) {
            await sleep(RETRY_BACKOFF_MS * (attempt + 1));
            continue;
          }
        }
        if (!resp.ok) {
          const text = await resp.text();
          throw new TapdError(`HTTP ${resp.status}: ${text.slice(0, 300)}`);
        }
        const payload = (await resp.json()) as Record<string, unknown>;
        if (payload.status !== 1) {
          throw new TapdError(`Tapd 返回异常状态: ${JSON.stringify(payload)}`);
        }
        return payload;
      } catch (exc) {
        lastErr = exc instanceof Error ? exc : new Error(String(exc));
        if (attempt < RETRY_TIMES) {
          await sleep(RETRY_BACKOFF_MS * (attempt + 1));
          continue;
        }
      }
    }
    throw new TapdError(`Tapd 请求失败 ${method} ${path}: ${lastErr?.message ?? lastErr}`);
  }

  /** 拉取全部匹配的 bug（自动翻页）。 */
  async listBugs(currentOwner?: string): Promise<Bug[]> {
    const out: Bug[] = [];
    let page = 1;
    for (;;) {
      const params: Record<string, unknown> = {
        workspace_id: this.workspaceId,
        limit: PAGE_SIZE,
        page,
      };
      if (currentOwner) params.current_owner = currentOwner;
      const payload = await this.request("GET", "/bugs", params);
      const items = (payload.data ?? []) as unknown[];
      for (const it of items) out.push(bugFromDict(it, this.workspaceId));
      if (items.length < PAGE_SIZE) break;
      page += 1;
    }
    return out;
  }

  async getBug(bugId: string): Promise<Bug> {
    const payload = await this.request("GET", "/bugs", { workspace_id: this.workspaceId, id: bugId });
    const data = payload.data;
    if (data && typeof data === "object") {
      return bugFromDict(data, this.workspaceId);
    }
    return bugFromDict({ id: bugId }, this.workspaceId);
  }

  /** 更新 bug 字段（如 status / current_owner）。 */
  async updateBug(bugId: string, fields: Record<string, unknown>): Promise<unknown> {
    return this.request("POST", "/bugs", {}, { workspace_id: this.workspaceId, id: bugId, ...fields });
  }

  async addComment(bugId: string, content: string): Promise<unknown> {
    return this.request("POST", "/bugs/add_comment", {}, {
      workspace_id: this.workspaceId,
      entry_type: "bug",
      entry_id: bugId,
      content,
    });
  }

  async getComments(bugId: string): Promise<Record<string, unknown>[]> {
    if (!this.apiUser) return [];
    const payload = await this.request("GET", "/comments", {
      workspace_id: this.workspaceId,
      entry_type: "bug",
      entry_id: bugId,
      limit: PAGE_SIZE,
      page: 1,
    });
    const items = Array.isArray(payload.data) ? payload.data : [];
    return items
      .map((item) => {
        if (!item || typeof item !== "object") return null;
        const raw = item as Record<string, unknown>;
        const nested = raw.Comment && typeof raw.Comment === "object"
          ? (raw.Comment as Record<string, unknown>)
          : raw;
        return nested;
      })
      .filter((item): item is Record<string, unknown> => Boolean(item));
  }

  async getAttachments(bugId: string): Promise<TapdAttachmentItem[]> {
    if (!this.apiUser) return [];
    const payload = await this.request("GET", "/attachments", {
      workspace_id: this.workspaceId,
      entry_id: bugId,
      limit: PAGE_SIZE,
      page: 1,
    });
    const items = Array.isArray(payload.data) ? payload.data : [];
    const out: TapdAttachmentItem[] = [];
    for (const item of items) {
      if (!item || typeof item !== "object") continue;
      const raw = item as Record<string, unknown>;
      const data = (raw.Attachment && typeof raw.Attachment === "object"
        ? raw.Attachment
        : raw) as Record<string, unknown>;
      const entryId = String(data.entry_id ?? data.entity_id ?? "").trim();
      if (entryId && entryId !== bugId) continue;
      const name = String(data.filename ?? data.file_name ?? data.name ?? "").trim();
      const url = String(data.download_url ?? data.url ?? data.path ?? "").trim();
      const id = String(data.id ?? data.attachment_id ?? data.file_id ?? "").trim() || undefined;
      if (!name && !url && !id) continue;
      out.push({
        id,
        name: name || id || "attachment",
        mime: String(data.mime_type ?? data.content_type ?? "").trim() || undefined,
        url,
        owner: String(data.owner ?? "").trim() || undefined,
        created: String(data.created ?? "").trim() || undefined,
      });
    }
    return out;
  }

  async resolveAttachmentDownloadUrl(
    attachment: Pick<TapdAttachmentItem, "id" | "name" | "url">,
  ): Promise<string | undefined> {
    if (attachment.id && this.apiUser) {
      for (const endpoint of ["/attachments/down", "/attachments/documents_down"]) {
        try {
          const payload = await this.request("GET", endpoint, {
            workspace_id: this.workspaceId,
            id: attachment.id,
            ...(attachment.name ? { filename: attachment.name } : {}),
          });
          const data = (payload.data ?? {}) as Record<string, unknown>;
          const nested = (data.Attachment && typeof data.Attachment === "object"
            ? data.Attachment
            : data) as Record<string, unknown>;
          const url = String(nested.download_url ?? nested.url ?? "").trim();
          if (/^https?:\/\//i.test(url)) return url;
        } catch {
          // 尝试下一个端点
        }
      }
    }
    return attachment.url && /^https?:\/\//i.test(attachment.url) ? attachment.url : undefined;
  }

  async resolveMediaInputs(bug: Bug): Promise<AgentMediaInput[]> {
    return extractTapdMediaReferences(bug)
      .filter((item) => /^https?:\/\//i.test(item.url))
      .map(({ kind, url, name }) => ({ kind, url, name }));
  }
}

export function createTapdClient(config: Config, workspaceId: string): TapdBackend {
  const tapd = config.tapd as Record<string, unknown>;
  if (String(tapd.backend ?? "rest") === "mcp") {
    return new TapdMcpClient(workspaceId, (tapd.mcp ?? {}) as Record<string, unknown>);
  }
  return new TapdClient(
    String(tapd.api_user ?? ""),
    String(tapd.api_password ?? ""),
    workspaceId,
  );
}
