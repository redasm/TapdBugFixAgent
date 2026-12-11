/** 下载 TAPD 日志/文本/ZIP 附件与图片到本地临时目录，并生成紧凑摘要与 base64 多模态输入。
 *
 *  设计目标：
 *  1. 规避 TAPD 临时下载链接 300s 过期（token expire2）与网关无法直接抓取内网/防盗链 URL 的问题；
 *  2. 过滤登录页 HTML / 过期错误页，绝不把错误响应伪装成图片或日志喂给模型；
 *  3. 日志文件落盘到只读临时目录并提取关键错误/堆栈摘要，Agent 可直接 read/grep 完整日志。
 */

import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import type { AgentMediaInput } from "./media.js";
import type { TapdAttachmentItem } from "./tapd.js";
const DOWNLOAD_TIMEOUT_MS = 30_000;
const MAX_TEXT_ATTACHMENT_BYTES = 64 * 1024 * 1024;
const MAX_ZIP_ATTACHMENT_BYTES = 64 * 1024 * 1024;
const MAX_ZIP_ENTRY_BYTES = 32 * 1024 * 1024;
const MAX_ZIP_TEXT_ENTRIES = 5;
const MAX_IMAGE_DOWNLOAD_BYTES = 8 * 1024 * 1024;
const MAX_INLINE_BASE64_IMAGE_BYTES = 4 * 1024 * 1024;
const MAX_INLINE_BASE64_IMAGES = 6;
const MAX_EXCERPT_CHARS_PER_FILE = 4000;
const MAX_TOTAL_EXCERPT_CHARS = 12000;
const MAX_LOG_ATTACHMENTS = 8;

const TEXT_LOG_EXT_RE = /\.(?:log|txt|json|jsonl|csv|tsv|xml|ini|cfg|conf|yaml|yml|md|stack|trace|out|err|crash|dmp\.txt)$/i;
const ZIP_EXT_RE = /\.zip$/i;
const MEDIA_EXT_RE = /\.(?:avif|bmp|gif|jpe?g|png|svg|webp|avi|m4v|mkv|mov|mp4|mpeg|mpg|webm)$/i;
const ERROR_SIGNAL_RE = /(?:error|exception|fatal|crash|assert|checkverify|ensure\s*failed|traceback|stack\s*trace|uncaught|unhandled|typeerror|referenceerror|nullpointer|access violation|^\s+at\s+|\.ts:\d+|\.cpp:\d+|\.h:\d+|报错|异常|崩溃)/i;
const LOGIN_OR_EXPIRE_HTML_RE = /(?:<title>\s*登录\s*[-—]\s*TAPD|token\s*expire|tapd\.cn\/letters|请登录|window\.location.*login)/i;

export interface DownloadedLogAttachment {
  name: string;
  localPath: string;
  excerpt: string;
  sizeBytes: number;
}

export interface AttachmentMaterializeResult {
  logs: DownloadedLogAttachment[];
  media: AgentMediaInput[];
  downloadedFilesCount: number;
  warnings: string[];
}

export const isTextLogAttachment = (name: string, mime = ""): boolean => {
  if (MEDIA_EXT_RE.test(name)) return false;
  if (TEXT_LOG_EXT_RE.test(name)) return true;
  if (/^(?:text\/(?!html\b)|application\/(?:json|xml|x-ndjson))/i.test(mime)) return true;
  return false;
};

export const isZipAttachment = (name: string, mime = ""): boolean =>
  ZIP_EXT_RE.test(name) || /^application\/(?:x-)?zip(?:-compressed)?$/i.test(mime);

const sanitizeFileName = (name: string, fallback = "attachment"): string => {
  const base = path.basename(name || fallback).replace(/[<>:"/\\|?*\x00-\x1f]/g, "_").trim();
  const safe = base.replace(/^\.+/, "") || fallback;
  return safe.slice(0, 120);
};

const uniqueFilePath = (dir: string, desiredName: string): string => {
  fs.mkdirSync(dir, { recursive: true });
  const safe = sanitizeFileName(desiredName);
  const ext = path.extname(safe);
  const stem = ext ? safe.slice(0, -ext.length) : safe;
  let candidate = path.join(dir, safe);
  let idx = 1;
  while (fs.existsSync(candidate)) {
    candidate = path.join(dir, `${stem}_${idx}${ext}`);
    idx += 1;
  }
  return candidate;
};

/** 从二进制头部嗅探图片 MIME，防止服务器返回错误 Content-Type 或 HTML 登录页。 */
export function sniffImageMime(buf: Buffer, headerContentType = "", nameHint = ""): string | undefined {
  if (buf.length < 4) return undefined;
  // PNG: 89 50 4E 47
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return "image/png";
  // JPEG: FF D8 FF
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "image/jpeg";
  // GIF: GIF8
  if (buf.subarray(0, 4).toString("ascii") === "GIF8") return "image/gif";
  // WebP: RIFF....WEBP
  if (buf.length >= 12 && buf.subarray(0, 4).toString("ascii") === "RIFF" && buf.subarray(8, 12).toString("ascii") === "WEBP") {
    return "image/webp";
  }
  // BMP: BM
  if (buf[0] === 0x42 && buf[1] === 0x4d) return "image/bmp";
  // 排除 HTML/JSON/纯文本错误页（例如 token expire2 或 TAPD 登录页）
  const headText = buf.subarray(0, Math.min(buf.length, 512)).toString("utf-8").trimStart();
  if (/^(?:<!doctype\s+html|<html|<head|<body|\{|token\s*expire)/i.test(headText)) return undefined;
  const normalizedHeader = headerContentType.split(";")[0]?.trim().toLowerCase() ?? "";
  if (normalizedHeader.startsWith("image/") && normalizedHeader !== "image/svg+xml") {
    return normalizedHeader;
  }
  if (/\.png$/i.test(nameHint) && normalizedHeader === "application/octet-stream") return "image/png";
  if (/\.jpe?g$/i.test(nameHint) && normalizedHeader === "application/octet-stream") return "image/jpeg";
  if (/\.webp$/i.test(nameHint) && normalizedHeader === "application/octet-stream") return "image/webp";
  return undefined;
}

const extForImageMime = (mime: string): string => {
  if (mime === "image/jpeg") return ".jpg";
  if (mime === "image/webp") return ".webp";
  if (mime === "image/gif") return ".gif";
  if (mime === "image/bmp") return ".bmp";
  return ".png";
};

/** 提取日志文件的关键片段：小文件全文保留；大文件为头部、报错/堆栈上下文和尾部各自预留配额，避免尾部崩溃行被饿死。 */
export function buildLogExcerpt(text: string, maxChars = MAX_EXCERPT_CHARS_PER_FILE): string {
  const normalized = text.replace(/\r\n/g, "\n").replace(/\0/g, "").trim();
  if (!normalized) return "";
  if (normalized.length <= maxChars) return normalized;

  const lines = normalized.split("\n");
  const fmtLine = (idx: number): string => `L${idx + 1}: ${lines[idx].slice(0, 400)}`;
  const headBudget = Math.floor(maxChars * 0.25);
  const tailBudget = Math.floor(maxChars * 0.30);
  const midBudget = Math.max(200, maxChars - headBudget - tailBudget - 80);

  const headSet = new Set<number>();
  let used = 0;
  for (let i = 0; i < Math.min(12, lines.length); i++) {
    const line = fmtLine(i);
    if (used + line.length + 1 > headBudget) break;
    headSet.add(i);
    used += line.length + 1;
  }

  const tailSet = new Set<number>();
  used = 0;
  for (let i = lines.length - 1; i >= Math.max(0, lines.length - 20); i--) {
    if (headSet.has(i)) break;
    const line = fmtLine(i);
    if (used + line.length + 1 > tailBudget) break;
    tailSet.add(i);
    used += line.length + 1;
  }

  const midSet = new Set<number>();
  used = 0;
  let signalHits = 0;
  for (let i = 0; i < lines.length && signalHits < 25; i++) {
    if (!ERROR_SIGNAL_RE.test(lines[i])) continue;
    signalHits += 1;
    for (let j = Math.max(0, i - 2); j <= Math.min(lines.length - 1, i + 3); j++) {
      if (headSet.has(j) || tailSet.has(j) || midSet.has(j)) continue;
      const line = fmtLine(j);
      if (used + line.length + 1 > midBudget) break;
      midSet.add(j);
      used += line.length + 1;
    }
  }

  const ordered = [...new Set([...headSet, ...midSet, ...tailSet])].sort((a, b) => a - b);
  const parts: string[] = [];
  let prev = -1;
  for (const idx of ordered) {
    if (prev >= 0 && idx > prev + 1) {
      parts.push(`...（省略 ${idx - prev - 1} 行）...`);
    }
    parts.push(fmtLine(idx));
    prev = idx;
  }
  return parts.join("\n").slice(0, maxChars);
}

/** 轻量级零依赖 ZIP 解压：仅提取其中的文本/日志条目（支持 Stored=0 与 Deflate=8）。 */
export function extractTextEntriesFromZip(
  zipBuf: Buffer,
  maxEntries = MAX_ZIP_TEXT_ENTRIES,
  maxEntryBytes = MAX_ZIP_ENTRY_BYTES,
): Array<{ name: string; content: Buffer }> {
  // 从尾部搜索 End of Central Directory (EOCD: 0x06054b50)
  let eocdOffset = -1;
  const searchStart = Math.max(0, zipBuf.length - 65557);
  for (let i = zipBuf.length - 22; i >= searchStart; i--) {
    if (zipBuf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) return [];
  const totalEntries = zipBuf.readUInt16LE(eocdOffset + 10);
  const cdOffset = zipBuf.readUInt32LE(eocdOffset + 16);
  const entries: Array<{ name: string; content: Buffer }> = [];
  let offset = cdOffset;
  for (let i = 0; i < totalEntries && entries.length < maxEntries; i++) {
    if (offset + 46 > zipBuf.length || zipBuf.readUInt32LE(offset) !== 0x02014b50) break;
    const method = zipBuf.readUInt16LE(offset + 10);
    const compSize = zipBuf.readUInt32LE(offset + 20);
    const uncompSize = zipBuf.readUInt32LE(offset + 24);
    const nameLen = zipBuf.readUInt16LE(offset + 28);
    const extraLen = zipBuf.readUInt16LE(offset + 30);
    const commentLen = zipBuf.readUInt16LE(offset + 32);
    const localHeaderOffset = zipBuf.readUInt32LE(offset + 42);
    const entryName = zipBuf.subarray(offset + 46, offset + 46 + nameLen).toString("utf-8");
    offset += 46 + nameLen + extraLen + commentLen;

    if (entryName.endsWith("/") || !isTextLogAttachment(entryName)) continue;
    if (uncompSize === 0 || uncompSize > maxEntryBytes || compSize > maxEntryBytes) continue;
    if (localHeaderOffset + 30 > zipBuf.length || zipBuf.readUInt32LE(localHeaderOffset) !== 0x04034b50) continue;
    const lhNameLen = zipBuf.readUInt16LE(localHeaderOffset + 26);
    const lhExtraLen = zipBuf.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + lhNameLen + lhExtraLen;
    if (dataStart + compSize > zipBuf.length) continue;
    const compressed = zipBuf.subarray(dataStart, dataStart + compSize);
    try {
      let content: Buffer;
      if (method === 0) {
        content = Buffer.from(compressed);
      } else if (method === 8) {
        content = zlib.inflateRawSync(compressed, { maxOutputLength: maxEntryBytes });
      } else {
        continue;
      }
      entries.push({ name: entryName, content });
    } catch {
      // 跳过损坏或加密条目
    }
  }
  return entries;
}

async function fetchBufferBounded(
  url: string,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<{ buffer: Buffer; contentType: string }> {
  const timeoutSignal = AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS);
  const combined = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
  const resp = await fetch(url, { redirect: "follow", signal: combined });
  if (!resp.ok) {
    throw new Error(`HTTP ${resp.status}`);
  }
  const contentType = resp.headers.get("content-type") ?? "";
  const contentLength = Number(resp.headers.get("content-length") ?? 0);
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    throw new Error(`体积超限 (${Math.round(contentLength / 1024 / 1024)}MB > ${Math.round(maxBytes / 1024 / 1024)}MB)`);
  }
  const arrayBuf = await resp.arrayBuffer();
  if (arrayBuf.byteLength > maxBytes) {
    throw new Error(`体积超限 (${Math.round(arrayBuf.byteLength / 1024 / 1024)}MB)`);
  }
  return { buffer: Buffer.from(arrayBuf), contentType };
}

const looksLikeTapdErrorPage = (buffer: Buffer, contentType: string): boolean => {
  const sample = buffer.subarray(0, Math.min(buffer.length, 1024)).toString("utf-8");
  if (/^text\/html/i.test(contentType) && LOGIN_OR_EXPIRE_HTML_RE.test(sample)) return true;
  if (buffer.length < 256 && /token\s*expire/i.test(sample)) return true;
  return false;
};

/** 并发下载非媒体日志/文本/ZIP 附件与图片/视频附件到本地只读临时目录。 */
export async function materializeBugAttachmentsAndMedia(params: {
  attachments: TapdAttachmentItem[];
  mediaInputs: AgentMediaInput[];
  resolveDownloadUrl: (att: Pick<TapdAttachmentItem, "id" | "name" | "url">) => Promise<string | undefined>;
  ensureTargetDir: () => string;
  signal?: AbortSignal;
}): Promise<AttachmentMaterializeResult> {
  const logs: DownloadedLogAttachment[] = [];
  const warnings: string[] = [];
  let downloadedFilesCount = 0;

  // 1) 下载日志 / 文本 / ZIP 附件
  const logCandidates = params.attachments
    .filter((att) => isTextLogAttachment(att.name, att.mime) || isZipAttachment(att.name, att.mime))
    .slice(0, MAX_LOG_ATTACHMENTS);

  let remainingExcerptChars = MAX_TOTAL_EXCERPT_CHARS;
  for (const att of logCandidates) {
    try {
      const url = await params.resolveDownloadUrl(att);
      if (!url) continue;
      const isZip = isZipAttachment(att.name, att.mime);
      const { buffer, contentType } = await fetchBufferBounded(
        url,
        isZip ? MAX_ZIP_ATTACHMENT_BYTES : MAX_TEXT_ATTACHMENT_BYTES,
        params.signal,
      );
      if (looksLikeTapdErrorPage(buffer, contentType)) {
        warnings.push(`附件 ${att.name} 下载返回登录页或过期令牌，已跳过`);
        continue;
      }
      const logsDir = path.join(params.ensureTargetDir(), "logs");
      if (isZip) {
        const extracted = extractTextEntriesFromZip(buffer);
        if (!extracted.length) {
          const zipPath = uniqueFilePath(logsDir, att.name);
          fs.writeFileSync(zipPath, buffer);
          att.local_path = zipPath;
          downloadedFilesCount += 1;
          continue;
        }
        for (const entry of extracted) {
          const outPath = uniqueFilePath(logsDir, `${path.parse(att.name).name}_${path.basename(entry.name)}`);
          fs.writeFileSync(outPath, entry.content);
          downloadedFilesCount += 1;
          if (!att.local_path) att.local_path = outPath;
          const excerptBudget = Math.min(MAX_EXCERPT_CHARS_PER_FILE, Math.max(0, remainingExcerptChars));
          const excerpt = excerptBudget > 200 ? buildLogExcerpt(entry.content.toString("utf-8"), excerptBudget) : "";
          remainingExcerptChars -= excerpt.length;
          logs.push({
            name: `${att.name}!${entry.name}`,
            localPath: outPath,
            excerpt,
            sizeBytes: entry.content.length,
          });
        }
      } else {
        const outPath = uniqueFilePath(logsDir, att.name);
        fs.writeFileSync(outPath, buffer);
        att.local_path = outPath;
        downloadedFilesCount += 1;
        const excerptBudget = Math.min(MAX_EXCERPT_CHARS_PER_FILE, Math.max(0, remainingExcerptChars));
        const excerpt = excerptBudget > 200 ? buildLogExcerpt(buffer.toString("utf-8"), excerptBudget) : "";
        remainingExcerptChars -= excerpt.length;
        logs.push({
          name: att.name,
          localPath: outPath,
          excerpt,
          sizeBytes: buffer.length,
        });
      }
    } catch (error) {
      warnings.push(`附件 ${att.name} 下载失败: ${(error as Error).message}`);
    }
  }

  // 2) 下载图片到本地并校验二进制头，供 base64 多模态注入 + 本地 read 双重兜底
  let inlineImageCount = 0;
  const media: AgentMediaInput[] = [];
  for (const item of params.mediaInputs) {
    if (item.kind !== "image" || !/^https?:\/\//i.test(item.url)) {
      media.push(item);
      continue;
    }
    try {
      const { buffer, contentType } = await fetchBufferBounded(item.url, MAX_IMAGE_DOWNLOAD_BYTES, params.signal);
      if (looksLikeTapdErrorPage(buffer, contentType)) {
        warnings.push(`图片 ${item.name || item.url} 返回登录页或过期令牌，已跳过`);
        continue;
      }
      const mime = sniffImageMime(buffer, contentType, item.name || item.url);
      if (!mime) {
        warnings.push(`图片 ${item.name || item.url} 响应不是有效图片格式（Content-Type=${contentType || "unknown"}），已跳过`);
        continue;
      }
      const mediaDir = path.join(params.ensureTargetDir(), "media");
      const baseName = item.name && path.extname(item.name) ? item.name : `${item.name || "image"}${extForImageMime(mime)}`;
      const localPath = uniqueFilePath(mediaDir, baseName);
      fs.writeFileSync(localPath, buffer);
      downloadedFilesCount += 1;
      const canInline = inlineImageCount < MAX_INLINE_BASE64_IMAGES && buffer.length <= MAX_INLINE_BASE64_IMAGE_BYTES;
      if (canInline) inlineImageCount += 1;
      media.push({
        ...item,
        localPath,
        mimeType: mime,
        ...(canInline ? { base64Data: buffer.toString("base64") } : {}),
      });
    } catch (error) {
      warnings.push(`图片 ${item.name || item.url} 本地缓存失败（保留原链接）: ${(error as Error).message}`);
      media.push(item);
    }
  }

  return { logs, media, downloadedFilesCount, warnings };
}
