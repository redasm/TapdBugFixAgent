import type { Bug } from "./models.js";
import { isBotComment } from "./quality.js";

export type AgentMediaKind = "image" | "video";

export interface AgentMediaInput {
  kind: AgentMediaKind;
  url: string;
  name?: string;
  /** 编排器已下载到本地临时目录的文件路径（可供 OMP read 直接读取，且不受 300s 临时链接过期影响）。 */
  localPath?: string;
  /** 下载校验后确认的 MIME 类型（例如 image/png）。 */
  mimeType?: string;
  /** 图片的纯 base64 编码内容（无 data: 前缀）；用于直接注入多模态块，避免网关拉取内网/临时 URL 失败。 */
  base64Data?: string;
}

export interface TapdMediaReference extends AgentMediaInput {
  attachmentId?: string;
}

const IMAGE_EXT_RE = /\.(?:avif|bmp|gif|jpe?g|png|svg|webp)(?:$|[?#])/i;
const VIDEO_EXT_RE = /\.(?:avi|m4v|mkv|mov|mp4|mpeg|mpg|webm)(?:$|[?#])/i;
const PREVIEW_ATTACHMENT_ID_RE = /\/attachments\/(?:preview_attachments|download)\/(\d+)/i;
const PREVIEW_VIDEO_POSTER_RE = /\/attachments\/preview_video_poster\/\d+/i;

export function extractTapdAttachmentIdFromUrl(url: string): string | undefined {
  const match = PREVIEW_ATTACHMENT_ID_RE.exec(url);
  return match?.[1] || undefined;
}
const decodeHtmlAttribute = (value: string): string => value
  .replace(/&amp;/gi, "&")
  .replace(/&quot;/gi, '"')
  .replace(/&#39;|&apos;/gi, "'")
  .trim();

const mediaKind = (name: string, mime = ""): AgentMediaKind | undefined => {
  if (/^image\//i.test(mime) || IMAGE_EXT_RE.test(name)) return "image";
  if (/^video\//i.test(mime) || VIDEO_EXT_RE.test(name)) return "video";
  return undefined;
};

const textField = (raw: Record<string, unknown>, keys: string[]): string => {
  for (const key of keys) {
    const value = raw[key];
    if (typeof value === "string" || typeof value === "number") {
      const text = String(value).trim();
      if (text) return text;
    }
  }
  return "";
};

const addReference = (
  out: TapdMediaReference[],
  seen: Map<string, TapdMediaReference>,
  ref: TapdMediaReference,
): void => {
  const url = decodeHtmlAttribute(ref.url);
  const attachmentId = ref.attachmentId?.trim();
  if (!url && !attachmentId) return;
  const key = `${ref.kind}\0${attachmentId || url}`;
  const existing = seen.get(key);
  if (existing) {
    if (!existing.name && ref.name) existing.name = ref.name;
    if (!existing.url && url) existing.url = url;
    return;
  }
  const item: TapdMediaReference = { ...ref, url, attachmentId: attachmentId || undefined };
  seen.set(key, item);
  out.push(item);
};

const collectHtmlMedia = (
  html: string,
  out: TapdMediaReference[],
  seen: Map<string, TapdMediaReference>,
): void => {
  for (const match of html.matchAll(/<(img|video|source)\b[^>]*?\bsrc\s*=\s*(["'])(.*?)\2[^>]*>/gis)) {
    const tag = match[1].toLowerCase();
    const url = decodeHtmlAttribute(match[3]);
    if (PREVIEW_VIDEO_POSTER_RE.test(url)) continue;
    addReference(out, seen, {
      kind: tag === "img" ? "image" : "video",
      url,
      attachmentId: extractTapdAttachmentIdFromUrl(url),
    });
  }
  for (const match of html.matchAll(/<video\b[^>]*?\bposter\s*=\s*(["'])(.*?)\1[^>]*>/gis)) {
    const url = decodeHtmlAttribute(match[2]);
    // preview_video_poster 需要浏览器 TAPD Cookie，无登录态必跳登录页；跳过避免污染多模态输入。
    if (PREVIEW_VIDEO_POSTER_RE.test(url)) continue;
    addReference(out, seen, {
      kind: "image",
      url,
      attachmentId: extractTapdAttachmentIdFromUrl(url),
    });
  }
  for (const match of html.matchAll(/<a\b[^>]*?\bhref\s*=\s*(["'])(.*?)\1[^>]*>/gis)) {
    const url = decodeHtmlAttribute(match[2]);
    if (PREVIEW_VIDEO_POSTER_RE.test(url)) continue;
    const kind = mediaKind(url);
    if (kind) {
      addReference(out, seen, {
        kind,
        url,
        attachmentId: extractTapdAttachmentIdFromUrl(url),
      });
    }
  }
};

/** 从 TAPD 原始描述 HTML、非机器人评论 HTML 和附件字段提取媒体引用；相对地址与预览地址稍后由 TAPD MCP 换成临时 URL。 */
export function extractTapdMediaReferences(bug: Bug): TapdMediaReference[] {
  const out: TapdMediaReference[] = [];
  const seen = new Map<string, TapdMediaReference>();
  collectHtmlMedia(String(bug.raw?.description ?? ""), out, seen);
  const rawComments = bug.raw?.comments ?? bug.raw?.comment_list;
  for (const item of Array.isArray(rawComments) ? rawComments : []) {
    if (!item || typeof item !== "object") continue;
    const data = item as Record<string, unknown>;
    const author = textField(data, ["author", "creator", "user", "name"]);
    const html = textField(data, ["description", "content", "comment", "text"]);
    if (!html || isBotComment(author, html)) continue;
    collectHtmlMedia(html, out, seen);
  }

  const rawAttachments = bug.raw?.attachments ?? bug.raw?.attachment_list;
  for (const item of Array.isArray(rawAttachments) ? rawAttachments : []) {
    if (!item || typeof item !== "object") continue;
    const data = item as Record<string, unknown>;
    const name = textField(data, ["name", "filename", "file_name", "attachment_name", "title"]);
    const mime = textField(data, ["mime_type", "mimetype", "content_type", "type"]);
    const url = textField(data, ["download_url", "url", "path"]);
    const kind = mediaKind(name || url, mime);
    if (!kind) continue;
    addReference(out, seen, {
      kind,
      url,
      name: name || undefined,
      attachmentId: textField(data, ["id", "attachment_id", "file_id"]) || extractTapdAttachmentIdFromUrl(url),
    });
  }
  return out;
}

export function mediaLinksPrompt(media: AgentMediaInput[]): string {
  if (!media.length) return "";
  return [
    "# TAPD 多媒体证据",
    "以下图片/视频已由编排器解析并尝试作为原生多模态输入发送（无需使用 chrome_devtools 打开 TAPD 附件链接）。如已提供本地文件路径，也可用 read 读取本地图片核查：",
    ...media.map((item) => {
      const label = `${item.kind === "image" ? "图片" : "视频"}${item.name ? `（${item.name}）` : ""}`;
      if (item.localPath) {
        return `- ${label}: 本地文件 ${item.localPath}${item.url ? `（原链接: ${item.url}）` : ""}`;
      }
      return `- ${label}: ${item.url}`;
    }),
  ].join("\n");
}
const withContentArray = (message: Record<string, unknown>): Record<string, unknown>[] => {
  if (Array.isArray(message.content)) return [...message.content] as Record<string, unknown>[];
  if (typeof message.content === "string") return [{ type: "text", text: message.content }];
  return [];
};

/** 判断 content 数组中的非文本多模态块是否已经注入了该媒体（绝不对纯文本 prompt 做 includes 误判）。 */
const existingMediaBlocksJson = (content: unknown): string => {
  if (!Array.isArray(content)) return "";
  const mediaBlocks = content.filter((block) => {
    if (!block || typeof block !== "object") return false;
    const type = String((block as Record<string, unknown>).type ?? "");
    return type !== "text" && type !== "input_text";
  });
  return mediaBlocks.length ? JSON.stringify(mediaBlocks) : "";
};

const isAlreadyInjected = (serializedMediaBlocks: string, item: AgentMediaInput): boolean => {
  if (!serializedMediaBlocks) return false;
  if (item.base64Data) {
    const sample = item.base64Data.slice(0, 96);
    if (sample && serializedMediaBlocks.includes(sample)) return true;
  }
  return Boolean(item.url) && serializedMediaBlocks.includes(item.url);
};

const dataUriOf = (item: AgentMediaInput): string | undefined =>
  item.base64Data ? `data:${item.mimeType || "image/png"};base64,${item.base64Data}` : undefined;

/** OMP 的 before_provider_request 钩子使用：直接向网关 payload 注入图片（优先 base64）与视频多模态块。 */
export function injectMediaIntoProviderPayload(
  payload: unknown,
  media: AgentMediaInput[],
  api = "anthropic-messages",
): unknown {
  if (!payload || typeof payload !== "object" || !media.length) return payload;
  const root = payload as Record<string, unknown>;
  if (api === "openai-responses") {
    if (typeof root.input === "string") {
      const additions = media.flatMap((item): Record<string, unknown>[] => {
        if (item.kind === "image") {
          const imageUrl = dataUriOf(item) ?? item.url;
          return imageUrl ? [{ type: "input_image", image_url: imageUrl }] : [];
        }
        return item.url ? [{ type: "video_url", video_url: { url: item.url } }] : [];
      });
      if (!additions.length) return payload;
      return {
        ...root,
        input: [{
          role: "user",
          content: [{ type: "input_text", text: root.input }, ...additions],
        }],
      };
    }
    if (!Array.isArray(root.input)) return payload;
    const input = root.input.map((item) =>
      item && typeof item === "object" ? { ...(item as Record<string, unknown>) } : item);
    const target = [...input].reverse().find((item) =>
      item && typeof item === "object" && (item as Record<string, unknown>).role === "user") as
        Record<string, unknown> | undefined;
    if (!target) return payload;
    const serializedMedia = existingMediaBlocksJson(target.content);
    const additions = media
      .filter((item) => !isAlreadyInjected(serializedMedia, item))
      .flatMap((item): Record<string, unknown>[] => {
        if (item.kind === "image") {
          const imageUrl = dataUriOf(item) ?? item.url;
          return imageUrl ? [{ type: "input_image", image_url: imageUrl }] : [];
        }
        return item.url ? [{ type: "video_url", video_url: { url: item.url } }] : [];
      });
    if (!additions.length) return payload;
    target.content = [...withResponsesContentArray(target), ...additions];
    return { ...root, input };
  }
  if (!Array.isArray(root.messages)) return payload;
  const messages = root.messages.map((item) =>
    item && typeof item === "object" ? { ...(item as Record<string, unknown>) } : item);
  const target = messages.find((item) =>
    item && typeof item === "object" && (item as Record<string, unknown>).role === "user") as
      Record<string, unknown> | undefined;
  if (!target) return payload;
  const serializedMedia = existingMediaBlocksJson(target.content);
  const additions = media
    .filter((item) => !isAlreadyInjected(serializedMedia, item))
    .flatMap((item): Record<string, unknown>[] => {
      if (api === "anthropic-messages") {
        if (item.kind === "image") {
          if (item.base64Data) {
            return [{
              type: "image",
              source: { type: "base64", media_type: item.mimeType || "image/png", data: item.base64Data },
            }];
          }
          return item.url ? [{ type: "image", source: { type: "url", url: item.url } }] : [];
        }
        return item.url ? [{ type: "video_url", video_url: { url: item.url } }] : [];
      }
      if (item.kind === "image") {
        const imageUrl = dataUriOf(item) ?? item.url;
        return imageUrl ? [{ type: "image_url", image_url: { url: imageUrl } }] : [];
      }
      return item.url ? [{ type: "video_url", video_url: { url: item.url } }] : [];
    });
  if (!additions.length) return payload;
  target.content = [...withContentArray(target), ...additions];
  return { ...root, messages };
}

const withResponsesContentArray = (message: Record<string, unknown>): Record<string, unknown>[] => {
  if (Array.isArray(message.content)) return [...message.content] as Record<string, unknown>[];
  if (typeof message.content === "string") return [{ type: "input_text", text: message.content }];
  return [];
};

export function isMediaCapabilityError(text: string): boolean {
  return /(?:unsupported|invalid).*?(?:image|video|content)|(?:image|video).*?(?:unsupported|not supported|invalid)|image_(?:fetch|download)_failed|could not reach the image host/i.test(text);
}
