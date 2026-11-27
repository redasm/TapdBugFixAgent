/** 验证门：确认 Agent 改动被 p4 正确记录 + 测试通过。
 *
 * 流程：
 * 1. p4 opened 非空（Agent 确实开了文件）
 * 2. p4 reconcile -n ./... 兜底：若 Agent 改了仓库目录内文件却没 p4 edit，自动 reconcile 打开，防止改动丢失
 * 3. 运行仓库测试命令
 */

import { spawn, execFile } from "node:child_process";
import type { OpenedFile, P4Client } from "./p4.js";
import { parseVerificationCommands, resolveVerificationCommand, type VerificationCommand } from "./verificationCommands.js";

export class VerificationError extends Error {}

/** 把 Agent 的“根别名:相对路径”转换为当前 P4 仓库内的精确扫描目标。
 *  Git 附加目录和不安全路径不会传给 p4。 */
export function p4ReconcileTargets(files: string[]): string[] {
  const targets = files.flatMap((raw) => {
    const value = raw.trim().replace(/\\/g, "/").replace(/^\.\//, "");
    if (!value) return [];
    const separator = value.indexOf(":");
    const alias = separator >= 0 ? value.slice(0, separator).toLowerCase() : "project";
    const relative = separator >= 0 ? value.slice(separator + 1) : value;
    if (alias !== "project" || !relative || relative.startsWith("/") || /^[a-z]:\//i.test(relative)) return [];
    if (relative.includes("*") || relative.includes("?") || relative.split("/").includes("..")) return [];
    return [`./${relative}`];
  });
  return [...new Set(targets)];
}

/** 确保 Agent 的改动都在 p4 中打开，返回 opened 列表。
 *  只收集 default changelist 的文件：pending changelist 的 Files 列表只允许
 *  default 里的文件（p4 change 规范），编号 changelist 是其它 bug 的产物。 */
export async function checkAndPrepareP4(
  p4: P4Client,
  reconcileTargets: string[] = [],
): Promise<OpenedFile[]> {
  const opened = await p4.opened("default");
  // Agent 正常执行 p4 edit/add 时无需再扫描磁盘；这是主路径，也避免大型 Unreal
  // 工作区每个 Bug 都做一次数分钟的全目录摘要计算。
  if (opened.length) return opened;

  const preview = await p4.reconcilePreview(reconcileTargets);

  if (!preview.trim()) {
    const elsewhere = (await p4.opened()).filter((o) => o.changelist !== "default");
    const hint = elsewhere.length
      ? `（另有 ${elsewhere.length} 个文件开在编号 changelist ` +
        [...new Set(elsewhere.map((o) => o.changelist))].join(", ") +
        "——那是其它 bug 的 pending changelist，或 Agent 违规使用了 p4 change；本工具只收集 default changelist 的改动）"
      : "（未产生改动，或遗漏 p4 edit）";
    throw new VerificationError("Agent 未在 default changelist 打开任何文件" + hint);
  }

  if (preview.trim()) {
    await p4.reconcile(preview);
    const openedAfter = await p4.opened("default");
    if (!openedAfter.length) {
      throw new VerificationError("reconcile 后仍无 opened 文件");
    }
    return openedAfter;
  }

  return opened;
}

export interface TestResult {
  ok: boolean;
  output: string;
}

export interface VerificationStep extends TestResult {
  command: string;
  cwd: string;
  timeout_sec: number;
}

export interface VerificationPipelineResult {
  configured: boolean;
  ok: boolean;
  steps: VerificationStep[];
  summary: string;
}

export interface PatchScopeResult {
  ok: boolean;
  changed_files: number;
  changed_lines: number;
  prod_changed_lines: number;
  test_changed_lines: number;
  reasons: string[];
}

export interface PlannedScopeResult {
  ok: boolean;
  unplanned_files: string[];
}

export interface RootedChangedFile {
  root: string;
  path: string;
}

/** 运行测试命令，返回 (是否通过, 输出尾部)。未配置测试命令视为通过。 */
export function runTests(repoPath: string, testCmd: string, timeout = 600000): Promise<TestResult> {
  if (!testCmd || !testCmd.trim()) {
    return Promise.resolve({ ok: true, output: "(未配置测试命令，跳过)" });
  }
  return new Promise((resolve) => {
    const child = spawn(testCmd, {
      shell: true,
      cwd: repoPath,
      windowsHide: true,
      detached: process.platform !== "win32",
    });
    let output = "", timedOut = false;
    const sink = (d: Buffer) => {
      output = (output + d.toString()).slice(-100000);
    };
    child.stdout?.on("data", sink);
    child.stderr?.on("data", sink);
    const timer = setTimeout(() => {
      timedOut = true;
      if (process.platform === "win32" && child.pid) {
        execFile("taskkill", ["/F", "/T", "/PID", String(child.pid)], { windowsHide: true }, () => child.kill());
      } else if (child.pid) {
        try { process.kill(-child.pid, "SIGKILL"); } catch { child.kill("SIGKILL"); }
      }
    }, timeout);
    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({ ok: false, output: `无法运行测试命令: ${err.message}` });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ ok: !timedOut && code === 0, output: timedOut ? `测试超时(${Math.round(timeout / 1000)}s)` : output.slice(-1500) });
    });
  });
}

/** 顺序执行机器验证；严格模式下无命令不是成功，而是“未验证”。 */
export async function runVerificationPipeline(
  repoPath: string,
  commands: VerificationCommand[],
  required: boolean,
  timeout = 600000,
): Promise<VerificationPipelineResult> {
  const normalized = parseVerificationCommands(commands).map(command => resolveVerificationCommand(repoPath, command, timeout));
  if (!normalized.length) {
    return {
      configured: false,
      ok: !required,
      steps: [],
      summary: required ? "未配置机器验证命令，候选补丁不能标记为已验证" : "未配置验证命令",
    };
  }

  const steps: VerificationStep[] = [];
  for (const { command, cwd, timeout_ms } of normalized) {
    const result = await runTests(cwd, command, timeout_ms);
    steps.push({ command, cwd, timeout_sec: timeout_ms / 1000, ...result });
    if (!result.ok) {
      return {
        configured: true,
        ok: false,
        steps,
        summary: `验证失败: ${command} (cwd: ${cwd})\n${result.output}`,
      };
    }
  }
  return {
    configured: true,
    ok: true,
    steps,
    summary: steps.map((step) => `[PASS] ${step.command} (cwd: ${step.cwd})`).join("\n"),
  };
}

/** 判断路径是否属于测试文件（与业务源码分开统计 diff 上限，避免合理单测把最小修复顶进 manual_review）。 */
export function isTestFilePath(filePath: string): boolean {
  const normalized = filePath.trim().replace(/\\/g, "/");
  if (!normalized) return false;
  return /(?:^|\/)(?:__tests__|tests?|InGameUnitTest)\//i.test(normalized)
    || /(?:\.test|\.spec|Test)\.[cm]?[jt]sx?$/i.test(normalized)
    || /(?:_test|Tests?)\.(?:cpp|cc|h|hpp|cs|py|go|rs)$/i.test(normalized);
}

/** 从 unified diff（兼容 P4 `=== ... ===`、Git `diff --git` 与 `+++ / ---`）拆分业务代码与测试代码改动行数。
 *  若 diff 不含文件头（如纯单测构造的 `+1\n+2`），默认全计为业务代码以保持严格门禁。 */
export function splitDiffLinesByKind(unifiedDiff: string): { prodLines: number; testLines: number } {
  let currentFile = "";
  let prodLines = 0;
  let testLines = 0;
  for (const line of unifiedDiff.split(/\r?\n/)) {
    const p4Header = /^====\s+(.+?)(?:#\d+)?\s+-\s+/.exec(line) ?? /^===\s+(.+?)(?:#\d+)?\s+-\s+/.exec(line);
    if (p4Header) {
      currentFile = p4Header[1].trim();
      continue;
    }
    const gitHeader = /^diff --git a\/.+?\s+b\/(.+)$/.exec(line);
    if (gitHeader) {
      currentFile = gitHeader[1].trim();
      continue;
    }
    if (line.startsWith("+++ ")) {
      const target = line.slice(4).trim().split(/\t/)[0].replace(/^b\//, "");
      if (target && target !== "/dev/null") currentFile = target;
      continue;
    }
    if (line.startsWith("--- ")) {
      const source = line.slice(4).trim().split(/\t/)[0].replace(/^a\//, "");
      if (!currentFile && source && source !== "/dev/null") currentFile = source;
      continue;
    }
    const isChanged = (line.startsWith("+") && !line.startsWith("+++"))
      || (line.startsWith("-") && !line.startsWith("---"));
    if (!isChanged) continue;
    if (currentFile && isTestFilePath(currentFile)) testLines += 1;
    else prodLines += 1;
  }
  return { prodLines, testLines };
}

/** 限制自动补丁范围；超过阈值转人工评审而不是把大改误标为高置信度修复。
 *  业务源码行数受 `maxDiffLines` 约束；测试文件单独受 `maxTestDiffLines`（>0 时生效）约束，
 *  防止新建合理单测文件把小范围业务修复误拦成 manual_review。 */
export function assessPatchScope(
  files: string[],
  unifiedDiff: string,
  maxFiles: number,
  maxDiffLines: number,
  maxTestDiffLines = 0,
): PatchScopeResult {
  const changedFiles = new Set(files.filter(Boolean)).size;
  const { prodLines, testLines } = splitDiffLinesByKind(unifiedDiff);
  const changedLines = prodLines + testLines;
  const reasons: string[] = [];
  if (maxFiles > 0 && changedFiles > maxFiles) {
    reasons.push(`修改文件数 ${changedFiles} 超过自动修复上限 ${maxFiles}`);
  }
  if (maxDiffLines > 0 && prodLines > maxDiffLines) {
    reasons.push(`业务代码 diff 改动行数 ${prodLines} 超过自动修复上限 ${maxDiffLines}`);
  }
  if (maxTestDiffLines > 0 && testLines > maxTestDiffLines) {
    reasons.push(`测试代码 diff 改动行数 ${testLines} 超过自动修复上限 ${maxTestDiffLines}`);
  }
  return {
    ok: reasons.length === 0,
    changed_files: changedFiles,
    changed_lines: changedLines,
    prod_changed_lines: prodLines,
    test_changed_lines: testLines,
    reasons,
  };
}

/** 调查阶段的 planned_files 是最小修改白名单；支持 P4 depot 路径以相同相对路径结尾。 */
export function assessPlannedScope(files: string[], plannedFiles: string[]): PlannedScopeResult {
  const normalize = (value: string): string => value.replace(/\\/g, "/").replace(/^\.\//, "").toLowerCase();
  const planned = plannedFiles.map(normalize).filter(Boolean);
  const unplanned = files.filter((file) => {
    const actual = normalize(file);
    return !planned.some((expected) => {
      if (actual === expected) return true;
      // 兼容旧版无根别名输出：project:Foo.cpp 可匹配 Foo.cpp，P4 depot 路径也可按后缀匹配。
      const expectedRoot = expected.includes(":") ? expected.slice(0, expected.indexOf(":")) : "";
      const actualRoot = actual.includes(":") ? actual.slice(0, actual.indexOf(":")) : "";
      if (expectedRoot && actualRoot && expectedRoot !== actualRoot) return false;
      const expectedPath = expected.includes(":") ? expected.slice(expected.indexOf(":") + 1) : expected;
      const actualPath = actual.includes(":") ? actual.slice(actual.indexOf(":") + 1) : actual;
      return actualPath === expectedPath || actualPath.endsWith(`/${expectedPath}`);
    });
  });
  return { ok: unplanned.length === 0, unplanned_files: unplanned };
}
