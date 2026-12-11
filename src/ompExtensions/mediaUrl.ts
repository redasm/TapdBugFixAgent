import fs from "node:fs";
import type { AgentMediaInput } from "../media.js";
import { injectMediaIntoProviderPayload } from "../media.js";

const MAX_INLINE_IMAGE_BYTES = 4 * 1024 * 1024;

interface OmpExtensionApi {
  on(
    event: "before_provider_request",
    handler: (
      event: { payload: unknown },
      context: { model?: { api?: string }; agent?: { kind?: string } },
    ) => unknown,
  ): void;
}

const hydrateLocalImage = (item: AgentMediaInput): AgentMediaInput => {
  if (item.kind !== "image" || item.base64Data || !item.localPath) return item;
  try {
    const stat = fs.statSync(item.localPath);
    if (!stat.isFile() || stat.size === 0 || stat.size > MAX_INLINE_IMAGE_BYTES) return item;
    const data = fs.readFileSync(item.localPath);
    return { ...item, base64Data: data.toString("base64") };
  } catch {
    return item;
  }
};

const parseMediaList = (raw: string): AgentMediaInput[] => {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((item): item is AgentMediaInput => Boolean(
        item && typeof item === "object"
          && ((item as AgentMediaInput).kind === "image" || (item as AgentMediaInput).kind === "video")
          && (typeof (item as AgentMediaInput).url === "string" || typeof (item as AgentMediaInput).localPath === "string"),
      ))
      .map(hydrateLocalImage);
  } catch {
    return [];
  }
};

const mediaFromEnv = (): AgentMediaInput[] => {
  const manifestFile = process.env.TAPD_BUGFIX_MEDIA_FILE?.trim();
  if (manifestFile) {
    try {
      return parseMediaList(fs.readFileSync(manifestFile, "utf-8"));
    } catch {
      // 回退到内联环境变量
    }
  }
  const raw = process.env.TAPD_BUGFIX_MEDIA_INPUTS;
  if (!raw) return [];
  return parseMediaList(raw);
};

export default function mediaUrlExtension(omp: OmpExtensionApi): void {
  const media = mediaFromEnv();
  if (!media.length) return;
  omp.on("before_provider_request", (event, context) => {
    // 子代理（如只读 scout）负责定向检索源码，不继承主会话的媒体注入，避免无谓消耗上下文或触发上游图片校验错误。
    if (context.agent?.kind === "sub") return undefined;
    return injectMediaIntoProviderPayload(event.payload, media, context.model?.api);
  });
}
