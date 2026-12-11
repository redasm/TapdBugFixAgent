import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildLogExcerpt,
  extractTextEntriesFromZip,
  isTextLogAttachment,
  materializeBugAttachmentsAndMedia,
  sniffImageMime,
} from "../src/bugAttachments.js";

/** 构造最小合法 ZIP buffer（Deflate 压缩），用于离线单测验证 ZIP 日志提取。 */
function createSimpleZip(entries: Array<{ name: string; content: Buffer }>): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, "utf-8");
    const deflated = zlib.deflateRawSync(entry.content);
    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(8, 8); // Deflate
    localHeader.writeUInt32LE(deflated.length, 18);
    localHeader.writeUInt32LE(entry.content.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);

    localParts.push(localHeader, nameBuf, deflated);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(8, 10);
    centralHeader.writeUInt32LE(deflated.length, 20);
    centralHeader.writeUInt32LE(entry.content.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt32LE(offset, 42);
    centralParts.push(centralHeader, nameBuf);

    offset += localHeader.length + nameBuf.length + deflated.length;
  }

  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);

  return Buffer.concat([...localParts, centralDir, eocd]);
}

describe("bugAttachments", () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it("识别真实图片魔数并拒绝 TAPD 登录页/token expire2 HTML 伪装图片", () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const jpg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
    const loginHtml = Buffer.from("<!DOCTYPE html><html><head><title>登录-TAPD</title></head></html>");
    const tokenExpire = Buffer.from("token expire2");

    expect(sniffImageMime(png, "application/octet-stream")).toBe("image/png");
    expect(sniffImageMime(jpg, "")).toBe("image/jpeg");
    expect(sniffImageMime(loginHtml, "text/html")).toBeUndefined();
    expect(sniffImageMime(tokenExpire, "text/html")).toBeUndefined();
    expect(isTextLogAttachment("client.log")).toBe(true);
    expect(isTextLogAttachment("shot.png")).toBe(false);
  });

  it("大日志文件自动提取头部、报错堆栈上下文和尾部", () => {
    const lines: string[] = [];
    for (let i = 1; i <= 200; i++) {
      lines.push(i === 100 ? "ERROR TypeError: Cannot read properties of undefined (reading 'SetVisible') at MapMark.ts:88" : `INFO tick line ${i} ${"x".repeat(40)}`);
    }
    const excerpt = buildLogExcerpt(lines.join("\n"), 1800);
    expect(excerpt).toContain("L1:");
    expect(excerpt).toContain("L100: ERROR TypeError");
    expect(excerpt).toContain("L200:");
    expect(excerpt.length).toBeLessThanOrEqual(1900);
  });

  it("从 ZIP 附件安全解压文本/日志条目并跳过二进制文件", () => {
    const zip = createSimpleZip([
      { name: "logs/client.log", content: Buffer.from("Fatal error at Foo.cpp:42\n") },
      { name: "crash.dmp", content: Buffer.from([0x4d, 0x44, 0x4d, 0x50]) },
    ]);
    const entries = extractTextEntriesFromZip(zip);
    expect(entries).toHaveLength(1);
    expect(entries[0].name).toBe("logs/client.log");
    expect(entries[0].content.toString("utf-8")).toContain("Foo.cpp:42");
  });

  it("下载 .log/.zip 附件和有效图片到本地目录，同时过滤失效图片链接", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "bug-att-test-"));
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02]);
    const zipBytes = createSimpleZip([
      { name: "stack.txt", content: Buffer.from("Exception in QuestTrack.ts:123\n") },
    ]);

    globalThis.fetch = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes("client.log")) {
        return new Response("2026-12-09 ERROR MapController.ts:77 null ref", {
          status: 200,
          headers: { "content-type": "text/plain" },
        });
      }
      if (url.includes("bundle.zip")) {
        return new Response(new Uint8Array(zipBytes), {
          status: 200,
          headers: { "content-type": "application/zip" },
        });
      }
      if (url.includes("valid.png")) {
        return new Response(new Uint8Array(pngBytes), {
          status: 200,
          headers: { "content-type": "image/png" },
        });
      }
      if (url.includes("expired.png")) {
        return new Response("token expire2", {
          status: 200,
          headers: { "content-type": "text/html" },
        });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    try {
      const attachments = [
        { id: "1", name: "client.log", url: "https://file.tapd.cn/client.log" },
        { id: "2", name: "bundle.zip", url: "https://file.tapd.cn/bundle.zip" },
        { id: "3", name: "valid.png", url: "https://file.tapd.cn/valid.png" },
      ];
      const result = await materializeBugAttachmentsAndMedia({
        attachments,
        mediaInputs: [
          { kind: "image", name: "valid.png", url: "https://file.tapd.cn/valid.png" },
          { kind: "image", name: "expired.png", url: "https://file.tapd.cn/expired.png" },
        ],
        resolveDownloadUrl: async (att) => att.url,
        ensureTargetDir: () => tmpDir,
      });

      expect(result.logs).toHaveLength(2);
      expect(result.logs[0].excerpt).toContain("MapController.ts:77");
      expect(fs.existsSync(result.logs[0].localPath)).toBe(true);
      expect(result.logs[1].name).toBe("bundle.zip!stack.txt");
      expect(result.logs[1].excerpt).toContain("QuestTrack.ts:123");
      expect(attachments[0].local_path).toBe(result.logs[0].localPath);

      expect(result.media).toHaveLength(1);
      expect(result.media[0].mimeType).toBe("image/png");
      expect(result.media[0].base64Data).toBe(pngBytes.toString("base64"));
      expect(result.media[0].localPath && fs.existsSync(result.media[0].localPath)).toBe(true);
      expect(result.warnings.some((w) => w.includes("expired.png"))).toBe(true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
