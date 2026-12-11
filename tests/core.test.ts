import { contractFixture } from "./contractFixture.js";
/** 核心逻辑测试（纯本地，无网络/p4 依赖）——由 tests/test_core.py 移植。 */
import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import yaml from "js-yaml";

import { bugFromDict, dumps } from "../src/models.js";
import type { AgentResult, Bug } from "../src/models.js";
import { buildDescription, bugShortId } from "../src/descgen.js";
import {
  DEFAULT_PRIORITY_WEIGHT,
  applySettingsOverrides,
  loadConfig,
  priorityRank,
  readSettingsOverrides,
  saveSettingsOverrides,
  validateConfig,
} from "../src/config.js";
import type { Config, RepoConfig } from "../src/config.js";
import { SCHEMA_VERSION, StateStore } from "../src/state.js";
import { ensureP4IgnoreFile, GENERATED_P4IGNORE, isP4ConnectionFailure, P4CancelledError, P4Client, P4ConnectionError, P4Error, P4SyncTimeoutError, p4EnvFromConfig, p4PathIgnored, setSpecField } from "../src/p4.js";
import type { OpenedFile } from "../src/p4.js";
import { VerificationError, checkAndPrepareP4, p4ReconcileTargets } from "../src/verify.js";
import {
  AgentCancelledError,
  AgentInfrastructureError,
  AgentInvestigationLimitError,
  AgentRuntimeError,
  AgentTimeoutError,
  CancelEvent,
  CommandExecutionGuard,
  WriteProgressGuard,
  isFileWriteToolCall,
  OmpAgent,
  ProviderUnavailableError,
  classifyProviderFailure,
  effectiveOmpModel,
  ensureOmpModels,
  extractFinalJson,
  extractFinalText,
  extractOmpProviderError,
  ompRecoveryTrace,
  formatRetryEvidence,
  progressFromLine,
  resultFromOutput,
} from "../src/agent.js";
import {
  SUPPLEMENTARY_COMMAND_BUDGET,
  Worker,
  derivedRecoveryTimeoutS,
  isLegacyInvestigationNeedsInfo,
  isRecoverableProviderBlock,
  mainInvestigationTimeoutS,
  mergeInvestigationEvidence,
  providerCooldownMs,
  requireExistingPlannedFiles,
} from "../src/worker.js";
import { TapdMcpClient } from "../src/tapdMcp.js";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import { reviewerModel } from "../src/review.js";
import {
  configuredManualKeywords,
  inspectMcpServer,
  mcpToolGuidance,
  parseMcpServers,
  probeMcpServer,
  resolveMcpServers,
} from "../src/mcpServers.js";
import { assessFixability } from "../src/quality.js";
import { buildFixBranchName, GitWorkspace, GitWorkspaceError } from "../src/git.js";

// mock MCP SDK：给 tapdMcp 回归测试用（不发起真实子进程/网络）
const mcpMockState = vi.hoisted(() => ({
  tools: [] as Array<Record<string, unknown>>,
  callResult: { content: [] as Array<Record<string, unknown>> },
  calledTools: [] as string[],
  closed: 0,
  connects: 0,
  /** 依次让 callTool 抛出的错误（取完为止），用于模拟超时/断连。 */
  callErrors: [] as unknown[],
}));
vi.mock("@modelcontextprotocol/sdk/client/index.js", () => ({
  Client: class {
    async connect(): Promise<void> { mcpMockState.connects += 1; }
    async listTools(): Promise<{ tools: unknown[] }> {
      return { tools: mcpMockState.tools };
    }
    async callTool(input: { name: string }): Promise<unknown> {
      mcpMockState.calledTools.push(input.name);
      const error = mcpMockState.callErrors.shift();
      if (error) throw error;
      return mcpMockState.callResult;
    }
    async close(): Promise<void> { mcpMockState.closed += 1; }
  },
}));
vi.mock("@modelcontextprotocol/sdk/client/stdio.js", () => ({
  StdioClientTransport: class {},
}));
vi.mock("@modelcontextprotocol/sdk/client/streamableHttp.js", () => ({
  StreamableHTTPClientTransport: class {},
}));

// ---------------------------------------------------------------------------
// 工具
// ---------------------------------------------------------------------------
function makeBug(over: Record<string, unknown> = {}): Bug {
  const data: Record<string, unknown> = {
    id: "1123456780001234007", // 字符串：>2^53 的大整数，Number 字面量会丢精度
    workspace_id: "1123456780",
    title: "登录页偶现崩溃",
    description: "在快速点击登录按钮时偶现崩溃，堆栈在 xxx。",
    status: "new",
    priority: "1",
    priority_label: "高",
    severity: "严重",
    module: "login",
    current_owner: "me",
    reporter: "tester",
    created: "2026-08-05 10:00:00",
    ...over,
  };
  return bugFromDict(data, String(data.workspace_id));
}

function makeResult(over: Partial<AgentResult> = {}): AgentResult {
  return {
    ok: true,
    summary: "",
    changed_files: [],
    manual_assets: [],
    blocked_reasons: [],
    exit_code: 0,
    log: "",
    raw_output: "",
    ...over,
  };
}

function makeInvestigation(file: string): AgentResult {
  return makeResult({
    raw_output: `FINAL_RESULT: {"repair_contract":{"acceptance_cases":[{"given":"已进入目标功能","when":"触发工单操作","then":"返回预期结果且不再出现目标异常","source_refs":["evidence:0"]}],"preserved_behaviors":["正常输入继续完成原业务操作"],"domain_facts":[{"concept":"操作状态","meaning":"本次操作的业务结果","source_refs":["evidence:0"]}],"reuse_options":[{"symbol":"目标操作入口","action":"reuse","reason":"沿用原入口及错误处理路径"}],"open_questions":[]},"root_cause":"测试根因","evidence":["[观察] ${file}:1","[推断] 根因由该观察事实支持"],"reproduction":{"command":"","before":"复现失败"},"planned_files":["${file}"],"confidence":0.9,"blocked_reasons":[]}`,
  });
}

function makeConfig(): Config {
  return {
    max_bugs_per_run: 10,
    max_attempts: 1,
    agent_timeout_s: 900,
    mcp_servers: {},
    quality: {
      admission: {
        min_score: 0,
        require_reproduction_signal: false,
        manual_keywords: [],
      },
      require_verification: false,
      max_changed_files: 8,
      max_diff_lines: 500,
    },
    review: { enabled: false, max_fix_rounds: 0 },
    exclude_status: ["resolved", "closed", "rejected"],
    priority_weight: { ...DEFAULT_PRIORITY_WEIGHT },
    workspaces: [],
    omp: { provider: undefined },
    p4: {},
    web: {},
    tapd: {},
    config_path: "",
  };
}

function tmpdir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "tapd-test-"));
}

/** 只经由 mock 访问的假仓库根：必须保证本机不存在。根目录不存在时 planned_files 存在性检查会跳过，
 *  这批用例依赖这一点；不能写死 C:\tmp 这类真实路径，否则本机一旦有该目录，用例就随环境失败。 */
const FAKE_REPO_ROOT = path.join(os.tmpdir(), `tapd-test-missing-root-${process.pid}-${Date.now()}`);

/** 建一个带一个 workspace（repos 可注入）的 worker。 */
function makeWorker(repos: RepoConfig[] = []): Worker {
  const store = new StateStore(":memory:");
  const cfg = makeConfig();
  cfg.workspaces = [
    {
      workspace_id: "111",
      owner: "me",
      repos,
      default_repo: "",
    },
  ];
  return new Worker(cfg, store);
}

class FakeTapd {
  private bugs: Bug[];
  constructor(bugs: Bug[] = []) {
    this.bugs = bugs;
  }
  async getBug(bugId: string): Promise<Bug> {
    const b = this.bugs.find((x) => x.id === bugId);
    if (!b) throw new Error("not found");
    return b;
  }
}

/** 把假 tapd 塞进 worker 的客户端缓存（backend=rest 时 key = workspace_id）。 */
function stubTapd(w: Worker, fake: FakeTapd): void {
  (w as unknown as { clients: Record<string, unknown> }).clients["111"] = fake;
}

function stubMyBugs(w: Worker, bugs: Bug[]): void {
  (w as unknown as { fetchMyBugs: () => Promise<Bug[]> }).fetchMyBugs = async () => bugs;
}

afterEach(() => {
  vi.restoreAllMocks();
});

// ---------------------------------------------------------------------------
// descgen
// ---------------------------------------------------------------------------
describe("descgen", () => {
  it("build_description", () => {
    const bug = makeBug();
    const result = makeResult({
      summary: "修复了空指针，增加判空。",
      changed_files: ["src/login.cpp"],
      manual_assets: [{ path: "Assets/login.prefab", reason: "Unity 二进制资源" }],
    });
    const desc = buildDescription(bug, result, "pytest 1 passed");
    expect(desc).toContain("【b1234007】登录页偶现崩溃"); // 首行 = swarm 校验格式（短号）
    expect(desc).toContain("登录页偶现崩溃");
    expect(desc).toContain("需人工处理的资源");
    expect(desc).toContain("Unity 二进制资源");
    expect(desc).toContain("pytest 1 passed");
  });

  it("manual_only 不含修改文件段", () => {
    const bug = makeBug();
    const result = makeResult({
      summary: "无代码改动",
      manual_assets: [{ path: "a.xlsx", reason: "表格" }],
    });
    const desc = buildDescription(bug, result);
    expect(desc).not.toContain("修改文件:");
    expect(desc).toContain("a.xlsx");
  });

  it("bugShortId：示例 id = 1+workspace+前导零序号 → 去前导零短号", () => {
    // 示例形态：workspace 12345678，id 112345678·0001257090 → b1257090
    expect(bugShortId({ id: "1123456780001257090", workspace_id: "12345678" })).toBe("1257090");
    // 序号无前导零
    expect(bugShortId({ id: "1123456780001256834", workspace_id: "12345678" })).toBe("1256834");
  });

  it("bugShortId：前缀不匹配（异常数据）→ 回退末 7 位去前导零", () => {
    expect(bugShortId({ id: "1123456780001234007", workspace_id: "1123456780" })).toBe("1234007");
    expect(bugShortId({ id: "99000123", workspace_id: "12345678" })).toBe("9000123"); // 末 7 位无前导零
    // 全零/空保底：返回完整 id，不产生 b 后空串
    expect(bugShortId({ id: "0", workspace_id: "12345678" })).toBe("0");
  });

  it("bugShortId + 标题 = Tapd「复制Bug单信息」的文本格式（示例单验证）", () => {
    // 示例单：id 1123456780001257090，标题自带【模块】前缀（swarm 校验用）
    const bug = makeBug({
      id: "1123456780001257090",
      workspace_id: "12345678",
      title: "【示例模块】【排行榜】排名显示错误，预期显示13实际显示了9",
    });
    const desc = buildDescription(bug, makeResult({ summary: "修复" }));
    expect(desc.split("\n")[0]).toBe("【b1257090】【示例模块】【排行榜】排名显示错误，预期显示13实际显示了9");
  });
});

// ---------------------------------------------------------------------------
// config
// ---------------------------------------------------------------------------
describe("config", () => {
  it("priority_rank", () => {
    const cfg = makeConfig();
    expect(priorityRank(cfg, makeBug({ priority: "1" }))).toBe(0);
    expect(priorityRank(cfg, makeBug({ priority: "4" }))).toBe(3);
    // 优先级与 label 都未知 -> 排最后
    expect(priorityRank(cfg, makeBug({ priority: "未知值", priority_label: "" }))).toBeGreaterThan(3);
  });

  it("load_from_yaml", () => {
    const d = tmpdir();
    const cfgPath = path.join(d, "config.yaml");
    fs.writeFileSync(
      cfgPath,
      `workspaces:
  - workspace_id: "111"
    owner: me
    repos:
      - name: p
        path: "."
        verify_cmds: ["echo ok"]
priority_weight:
  高: 0
  低: 1
`,
      "utf-8",
    );
    const cfg = loadConfig(cfgPath);
    expect(cfg.workspaces[0].workspace_id).toBe("111");
    expect(cfg.workspaces[0].repos[0].name).toBe("p");
    expect(cfg.priority_weight["低"]).toBe(1);
  });

  it("loadConfig 拒绝旧 pi 段与旧 omp.model 字段", () => {
    const dir = tmpdir();
    const legacyPiPath = path.join(dir, "legacy-pi.yaml");
    fs.writeFileSync(legacyPiPath, "pi:\n  provider:\n    base_url: https://gateway.example.com\n", "utf-8");
    expect(() => loadConfig(legacyPiPath)).toThrow(/不再支持的配置字段.*pi/);

    const cfgPath = path.join(dir, "c.yaml");
    fs.writeFileSync(
      cfgPath,
      `omp:
  model: "custom/legacy"
  provider:
    id: "custom"
    base_url: "https://gateway.example.com"
    api_key_env: "ANTHROPIC_AUTH_TOKEN"
    auth_header: true
    model_id: "deepseek-v4-flash"
`,
      "utf-8",
    );
    expect(() => loadConfig(cfgPath)).toThrow(/不再支持的配置字段.*omp\.model/);
  });

  it("loadConfig 解析 omp.skill_dirs（团队共享 skill 目录）", () => {
    const dir = tmpdir();
    const cfgPath = path.join(dir, "c.yaml");
    fs.writeFileSync(
      cfgPath,
      `omp:
  skill_dirs:
    - ".agents/skills"
    - "D:/shared/skills"
`,
      "utf-8",
    );
    const cfg = loadConfig(cfgPath);
    expect(cfg.omp.skill_dirs).toEqual([".agents/skills", "D:/shared/skills"]);
  });

  it("loadConfig 解析项目下的多个 Git 附加目录", () => {
    const root = tmpdir();
    const project = path.join(root, "project");
    const engine = path.join(root, "engine");
    fs.mkdirSync(project);
    fs.mkdirSync(engine);
    const cfgPath = path.join(root, "config.yaml");
    fs.writeFileSync(cfgPath, `workspaces:
  - workspace_id: "111"
    owner: developer
    default_repo: game
    repos:
      - name: game
        path: ${JSON.stringify(project)}
        ignore_paths:
          - Config/
          - "**/Saved/"
        preflight_reconcile: once
        verify_cmds: []
        additional_dirs:
          - name: engine
            path: ${JSON.stringify(engine)}
            vcs: git
            base_branch: branch_0.7.0
            author: developer
            ignore_paths:
              - Engine/Binaries/Win64/UnrealBuildAccelerator/
            verify_cmds: ["npm test"]
`, "utf-8");

    const cfg = loadConfig(cfgPath);

    expect(cfg.workspaces[0].repos[0].ignore_paths).toEqual(["Config/", "**/Saved/"]);
    expect(cfg.workspaces[0].repos[0].preflight_reconcile).toBe("once");
    expect(cfg.workspaces[0].repos[0].additional_dirs).toEqual([{
      name: "engine",
      path: engine,
      vcs: "git",
      base_branch: "branch_0.7.0",
      author: "developer",
      ignore_paths: ["Engine/Binaries/Win64/UnrealBuildAccelerator/"],
      verify_cmds: ["npm test"],
    }]);
  });

  it("validate 报告缺少凭据", () => {
    const cfg = makeConfig();
    const problems = validateConfig(cfg);
    expect(problems.some((p) => p.includes("TAPD"))).toBe(true);
  });
});

describe("OMP 模型和执行守卫", () => {
  it("Reviewer 模型只认 agents.roles.review.model，裸模型名自动继承 provider 前缀", () => {
    const cfg = makeConfig();
    cfg.omp.provider = {
      id: "custom", base_url: "https://example.test", api_key_env: "TEST_KEY",
      auth_header: true, model_id: "deepseek-v4-pro", reasoning: true,
      context_window: 1000000, max_tokens: 32000,
    };
    // 未配置角色模型：Reviewer 用 omp.provider 默认模型
    expect(reviewerModel(cfg)).toBe("custom/deepseek-v4-pro");
    // 旧的 review.model 已不是 Config 字段：写进去也不会生效
    (cfg.review as unknown as Record<string, unknown>).model = "legacy/review-model";
    expect(reviewerModel(cfg)).toBe("custom/deepseek-v4-pro");
    cfg.agents = { roles: { review: { model: "deepseek-v4-pro" } }, problems: [] };
    expect(reviewerModel(cfg)).toBe("custom/deepseek-v4-pro");
    cfg.agents = { roles: { review: { model: "other/model" } }, problems: [] };
    expect(reviewerModel(cfg)).toBe("other/model");
  });

  it("OMP 调查守卫阻止重复命令和超出命令预算", () => {
    const repeated = new CommandExecutionGuard(10, 2);
    repeated.observe("rg -n Foo Source");
    repeated.observe("  RG   -n foo source ");
    expect(() => repeated.observe("rg -n Foo Source")).toThrow(/重复超过 2 次/);

    const budget = new CommandExecutionGuard(2, 10);
    budget.observe("one");
    budget.observe("two");
    expect(() => budget.observe("three")).toThrow(/超过预算 2 次/);
  });

  it("实施阶段连续只读调用会在首次写入前熔断", () => {
    const guard = new WriteProgressGuard(2);
    expect(guard.hasWritten).toBe(false);
    guard.observeTool("read", { path: "a.ts" });
    guard.observeTool("grep", { pattern: "Foo" });
    expect(() => guard.observeTool("read", { path: "b.ts" })).toThrow(/仍未修改文件/);
  });

  it("真实编辑解除首次落笔熔断，但 p4 edit 不算内容修改", () => {
    expect(isFileWriteToolCall("Bash", { command: "p4 edit Source/Foo.cpp" })).toBe(false);
    expect(isFileWriteToolCall("apply_patch", { patch: "..." })).toBe(true);
    expect(isFileWriteToolCall("filesystem_write_file", { path: "a.ts" })).toBe(true);
    expect(isFileWriteToolCall("update_plan", { plan: [] })).toBe(false);
    expect(isFileWriteToolCall("Bash", { command: "apply_patch < fix.patch" })).toBe(true);
    expect(isFileWriteToolCall("Bash", { command: "Set-Content a.ts fixed" })).toBe(true);
    expect(isFileWriteToolCall("Bash", { command: "rg Foo Source 2>&1" })).toBe(false);
    expect(isFileWriteToolCall("Bash", { command: "rg Foo Source >/dev/null 2>&1" })).toBe(false);
    expect(isFileWriteToolCall("Bash", { command: "rg Foo Source >NUL 2>&1" })).toBe(false);

    const guard = new WriteProgressGuard(2);
    guard.observeTool("read", { path: "a.ts" });
    guard.observeTool("Bash", { command: "p4 edit Source/Foo.cpp" });
    expect(guard.hasWritten).toBe(false);
    guard.observeTool("Edit", { path: "a.ts" });
    expect(guard.hasWritten).toBe(true);
    guard.observeTool("read", { path: "a.ts" });
    guard.observeTool("read", { path: "b.ts" });
    expect(() => guard.observeTool("read", { path: "c.ts" })).toThrow(/仍未修改文件/);
  });

});

describe("Git 附加工作区", () => {
  it("按主分支、作者和秒级时间生成分支名", () => {
    expect(buildFixBranchName(
      "branch_0.7.0", "developer", new Date(2026, 6, 7, 17, 17, 30),
    )).toBe("branch_0.7.0_developer20260707171730");
  });

  it("创建修复分支、本地提交并切回主分支", async () => {
    const repo = tmpdir();
    execFileSync("git", ["init", "-b", "branch_0.7.0"], { cwd: repo });
    execFileSync("git", ["config", "user.name", "Test User"], { cwd: repo });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repo });
    fs.writeFileSync(path.join(repo, "engine.txt"), "before\n");
    execFileSync("git", ["add", "engine.txt"], { cwd: repo });
    execFileSync("git", ["commit", "-m", "base"], { cwd: repo });
    const workspace = new GitWorkspace(repo);
    const session = await workspace.prepareBranch(
      "branch_0.7.0", "developer", new Date(2026, 6, 7, 17, 17, 30),
    );
    fs.writeFileSync(path.join(repo, "engine.txt"), "after\n");

    const result = await workspace.finalize(session, "fix engine bug");

    expect(result?.branch).toBe("branch_0.7.0_developer20260707171730");
    expect(result?.files).toEqual(["engine.txt"]);
    expect(execFileSync("git", ["branch", "--show-current"], { cwd: repo }).toString().trim())
      .toBe("branch_0.7.0");
    expect(execFileSync("git", ["show", `${result?.commit}:engine.txt`], { cwd: repo }).toString())
      .toBe("after\n");
  });

  it("失败回滚只清理本次创建的分支", async () => {
    const repo = tmpdir();
    execFileSync("git", ["init", "-b", "main"], { cwd: repo });
    execFileSync("git", ["config", "user.name", "Test User"], { cwd: repo });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repo });
    fs.writeFileSync(path.join(repo, "tracked.txt"), "base\n");
    execFileSync("git", ["add", "tracked.txt"], { cwd: repo });
    execFileSync("git", ["commit", "-m", "base"], { cwd: repo });
    const workspace = new GitWorkspace(repo);
    const session = await workspace.prepareBranch("main", "developer", new Date(2026, 0, 2, 3, 4, 5));
    fs.writeFileSync(path.join(repo, "tracked.txt"), "dirty\n");
    fs.writeFileSync(path.join(repo, "new.txt"), "temporary\n");

    await workspace.rollback(session);

    expect(execFileSync("git", ["branch", "--show-current"], { cwd: repo }).toString().trim()).toBe("main");
    expect(execFileSync("git", ["branch", "--list", session.branch], { cwd: repo }).toString().trim()).toBe("");
    expect(fs.readFileSync(path.join(repo, "tracked.txt"), "utf-8").replace(/\r\n/g, "\n"))
      .toBe("base\n");
    expect(fs.existsSync(path.join(repo, "new.txt"))).toBe(false);
  });

  it("忽略已跟踪和未跟踪的本地构建目录，不阻塞、提交或回滚", async () => {
    const repo = tmpdir();
    execFileSync("git", ["init", "-b", "main"], { cwd: repo });
    execFileSync("git", ["config", "user.name", "Test User"], { cwd: repo });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repo });
    fs.mkdirSync(path.join(repo, "Build"));
    fs.writeFileSync(path.join(repo, "engine.txt"), "base\n");
    fs.writeFileSync(path.join(repo, "Build", "tracked.bin"), "base build\n");
    execFileSync("git", ["add", "."], { cwd: repo });
    execFileSync("git", ["commit", "-m", "base"], { cwd: repo });

    fs.writeFileSync(path.join(repo, "Build", "tracked.bin"), "local build\n");
    fs.writeFileSync(path.join(repo, "Build", "untracked.pdb"), "local symbols\n");
    const workspace = new GitWorkspace(repo, ["Build/"]);
    const session = await workspace.prepareBranch("main", "developer", new Date(2026, 0, 2, 3, 4, 5));
    fs.writeFileSync(path.join(repo, "engine.txt"), "fixed\n");

    const result = await workspace.finalize(session, "fix engine bug");

    expect(result?.files).toEqual(["engine.txt"]);
    expect(fs.readFileSync(path.join(repo, "Build", "tracked.bin"), "utf-8")).toBe("local build\n");
    expect(fs.readFileSync(path.join(repo, "Build", "untracked.pdb"), "utf-8")).toBe("local symbols\n");
    expect(execFileSync("git", ["show", "--name-only", "--format=", result!.commit], { cwd: repo })
      .toString().trim()).toBe("engine.txt");
  });

  it("带忽略目录的失败回滚保留本地构建产物", async () => {
    const repo = tmpdir();
    execFileSync("git", ["init", "-b", "main"], { cwd: repo });
    execFileSync("git", ["config", "user.name", "Test User"], { cwd: repo });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repo });
    fs.mkdirSync(path.join(repo, "Build"));
    fs.writeFileSync(path.join(repo, "tracked.txt"), "base\n");
    fs.writeFileSync(path.join(repo, "Build", "tracked.bin"), "base build\n");
    execFileSync("git", ["add", "."], { cwd: repo });
    execFileSync("git", ["commit", "-m", "base"], { cwd: repo });

    const workspace = new GitWorkspace(repo, ["Build/"]);
    const session = await workspace.prepareBranch("main", "developer", new Date(2026, 0, 2, 3, 4, 5));
    fs.writeFileSync(path.join(repo, "tracked.txt"), "dirty\n");
    fs.writeFileSync(path.join(repo, "temporary.txt"), "temporary\n");
    fs.writeFileSync(path.join(repo, "Build", "tracked.bin"), "local build\n");
    fs.writeFileSync(path.join(repo, "Build", "untracked.pdb"), "local symbols\n");

    await workspace.rollback(session);

    expect(fs.readFileSync(path.join(repo, "tracked.txt"), "utf-8").replace(/\r\n/g, "\n"))
      .toBe("base\n");
    expect(fs.existsSync(path.join(repo, "temporary.txt"))).toBe(false);
    expect(fs.readFileSync(path.join(repo, "Build", "tracked.bin"), "utf-8")).toBe("local build\n");
    expect(fs.readFileSync(path.join(repo, "Build", "untracked.pdb"), "utf-8")).toBe("local symbols\n");
  });
});

describe("通用 MCP Agent 接入", () => {
  beforeEach(() => {
    mcpMockState.tools = [];
    mcpMockState.callResult = { content: [] };
    mcpMockState.calledTools = [];
    mcpMockState.closed = 0;
  });

  it("按仓库根解析所有启用服务，调查阶段应用只读 MCP 白名单", () => {
    const repo = tmpdir();
    const firstCwd = path.join(repo, "tools", "first");
    const secondCwd = path.join(repo, "tools", "second");
    fs.mkdirSync(firstCwd, { recursive: true });
    fs.mkdirSync(secondCwd, { recursive: true });
    const cfg = parseMcpServers({
      demo_mcp: {
        command: "python-test",
        args: ["{repo}\\tools\\first\\server.py"],
        cwd: "${repo}\\tools\\first",
        env: { PROJECT_ROOT: "{repo}" },
        read_only_tools: ["ping", "inspect"],
        disabled_tools: ["execute_python"],
      },
      second_mcp: {
        command: "node",
        args: ["server.js"],
        cwd: "{repo}\\tools\\second",
        enabled_tools: ["read", "write"],
        read_only_tools: ["read"],
      },
      agent_local_mcp: {
        command: "cmd",
        cwd: "{agent}",
        read_only_tools: [],
      },
      disabled_mcp: { enabled: false, command: "ignored" },
    });
    const servers = resolveMcpServers(cfg, repo, true);

    expect(servers).toHaveLength(3);
    expect(servers[0].args).toEqual([path.join(firstCwd, "server.py")]);
    expect(servers[0].cwd).toBe(firstCwd);
    expect(servers[0].env.PROJECT_ROOT).toBe(repo);
    expect(servers[0].enabledTools).toEqual(["ping", "inspect"]);
    expect(servers[1].enabledTools).toEqual(["read"]);
    expect(servers[2].cwd).toBe(path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."));
    expect(servers[0].disabledTools).toContain("execute_python");
  });

  it("实施阶段使用 enabled_tools，未配置 allowlist 时开放除 denylist 外的工具", () => {
    const repo = tmpdir();
    const cfg = parseMcpServers({
      allowlisted: { command: "node", cwd: "{repo}", enabled_tools: ["read", "write"] },
      unrestricted: { command: "node", cwd: "{repo}", disabled_tools: ["dangerous"] },
    });
    const servers = resolveMcpServers(cfg, repo, false);

    expect(servers[0].enabledTools).toEqual(["read", "write"]);
    expect(servers[1].enabledTools).toBeUndefined();
    expect(servers[1].disabledTools).toEqual(["dangerous"]);
  });

  it("远程 HTTP MCP 保留连接、鉴权和只读工具配置", () => {
    const cfg = parseMcpServers({
      docs: {
        url: "https://mcp.example.com/mcp",
        bearer_token_env_var: "MCP_TOKEN",
        http_headers: { "X-Region": "cn" },
        env_http_headers: { "X-Tenant": "MCP_TENANT" },
        read_only_tools: ["search"],
      },
    });
    const [server] = resolveMcpServers(cfg, tmpdir(), true);

    expect(server).toMatchObject({
      url: "https://mcp.example.com/mcp",
      bearerTokenEnvVar: "MCP_TOKEN",
      httpHeaders: { "X-Region": "cn" },
      envHttpHeaders: { "X-Tenant": "MCP_TENANT" },
      enabledTools: ["search"],
    });
    expect(server.command).toBe("");
  });

  it("MCP 预检枚举实际工具、调用 ping，并生成禁止误用 resources API 的提示", async () => {
    const repo = tmpdir();
    mcpMockState.tools = [
      { name: "ping", inputSchema: { type: "object" } },
      { name: "read_blueprint_content", inputSchema: { type: "object" } },
      { name: "execute_python", inputSchema: { type: "object" } },
    ];
    mcpMockState.callResult = { content: [{ type: "text", text: "pong" }] };
    const [server] = resolveMcpServers(parseMcpServers({
      unreal_mcp: {
        command: "python",
        cwd: "{repo}",
        read_only_tools: ["ping", "read_blueprint_content", "missing_tool"],
        disabled_tools: ["execute_python"],
      },
    }), repo, true);

    const inspection = inspectMcpServer(server, await probeMcpServer(server));
    const guidance = mcpToolGuidance([inspection]);

    expect(inspection.availableTools).toEqual(["ping", "read_blueprint_content"]);
    expect(inspection.missingEnabledTools).toEqual(["missing_tool"]);
    expect(mcpMockState.calledTools).toEqual(["ping"]);
    expect(mcpMockState.closed).toBe(1);
    expect(guidance).toContain("服务 `unreal_mcp`");
    expect(guidance).toContain("`read_blueprint_content`");
    expect(guidance).toContain("禁止用 read_mcp_resource");
    expect(guidance).toContain("禁止把 tool 名当作 resource URI");
  });

  it("Chrome MCP 预检调用 list_pages，提前发现未开启远程调试", async () => {
    const repo = tmpdir();
    mcpMockState.tools = [
      { name: "list_pages", inputSchema: { type: "object" } },
      { name: "take_snapshot", inputSchema: { type: "object" } },
    ];
    mcpMockState.callResult = { content: [{ type: "text", text: "page 1" }] };
    const [server] = resolveMcpServers(parseMcpServers({
      chrome_devtools: {
        command: "npx",
        cwd: "{repo}",
        read_only_tools: ["list_pages", "take_snapshot"],
      },
    }), repo, true);

    const probe = await probeMcpServer(server);

    expect(probe.healthCheckTool).toBe("list_pages");
    expect(mcpMockState.calledTools).toEqual(["list_pages"]);
  });

  it("MCP 自己声明资源门禁关键词，禁用时转人工、启用时自动放行", () => {
    const disabled = parseMcpServers({
      prefab: { enabled: false, command: "node", automates_manual_keywords: ["prefab"] },
    });
    const policy = {
      min_score: 0,
      require_reproduction_signal: false,
      manual_keywords: configuredManualKeywords(disabled),
    };
    const bug = makeBug({ title: "prefab 显示异常" });

    expect(assessFixability(bug, policy, []).disposition).toBe("manual_only");
    disabled.prefab.enabled = true;
    expect(assessFixability(bug, policy, ["prefab"]).disposition).toBe("auto_fix");
  });

  it("同时命中可自动和不可自动资源时仍保持人工门禁", () => {
    const bug = makeBug({ title: "prefab 引用的 xlsx 数据错误" });
    const result = assessFixability(bug, {
      min_score: 0,
      require_reproduction_signal: false,
      manual_keywords: ["prefab", "xlsx"],
    }, ["prefab"]);

    expect(result.disposition).toBe("manual_only");
    expect(result.reasons.join(" ")).toContain("xlsx");
  });

  it("配置校验会拒绝不存在的绝对 command 和 cwd", () => {
    const cfg = makeConfig();
    const root = tmpdir();
    cfg.workspaces = [{
      workspace_id: "111", owner: "me", default_repo: "r",
      repos: [{ name: "r", path: root, verify_cmds: [] }],
    }];
    cfg.mcp_servers = parseMcpServers({
      broken: {
        command: path.join(root, "missing-python.exe"),
        cwd: "{repo}\\missing-cwd",
      },
    });

    const problems = validateConfig(cfg).join("\n");
    expect(problems).toContain("mcp_servers.broken.command 不存在");
    expect(problems).toContain("mcp_servers.broken.cwd 不存在");
  });
});

// ---------------------------------------------------------------------------
// settings overrides：web 设置页 → overrides.yaml
// ---------------------------------------------------------------------------
describe("settings overrides", () => {
  it("loadConfig 合并 overrides.yaml（字段级，未覆盖的保留）", () => {
    // 清掉真实环境里的 P4*/TAPD_* 变量，避免 env 覆盖干扰本次断言（结束后还原）
    const envKeys = ["P4PORT", "P4CLIENT", "P4USER", "P4PASSWD", "TAPD_ACCESS_TOKEN", "TAPD_API_USER", "TAPD_API_PASSWORD"];
    const saved = new Map(envKeys.map((k) => [k, process.env[k]]));
    for (const k of envKeys) delete process.env[k];
    try {
      const dir = tmpdir();
      const cfgPath = path.join(dir, "c.yaml");
      fs.writeFileSync(
        cfgPath,
        `omp:
  provider:
    id: custom
    base_url: "https://base.example.com"
    model_id: "from-yaml"
p4:
  port: "yaml:1666"
  user: u
`,
        "utf-8",
      );
      const ovPath = path.join(dir, "ov.yaml");
      fs.writeFileSync(
        ovPath,
        `omp:
  provider:
    base_url: "https://override.example.com"
    model_id: "from-override"
p4:
  port: "override:1666"
`,
        "utf-8",
      );
      const cfg = loadConfig(cfgPath, "NO_SUCH_ENV_FILE.env", ovPath);
      expect(cfg.omp.provider?.base_url).toBe("https://override.example.com");
      expect(cfg.omp.provider?.model_id).toBe("from-override");
      expect(cfg.omp.provider?.id).toBe("custom"); // 未覆盖字段保留
      expect(cfg.p4.port).toBe("override:1666");
      expect(cfg.p4.user).toBe("u"); // 未覆盖字段保留
    } finally {
      for (const [k, v] of saved) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });

  it("applySettingsOverrides 直接改运行中 config（web POST 路径）", () => {
    const cfg = makeConfig();
    cfg.omp.provider = { id: "custom", base_url: "https://old", model_id: "m1" };
    applySettingsOverrides(cfg, {
      omp: { provider: { model_id: "m2" } },
      p4: { client: "new-client" },
    });
    expect(cfg.omp.provider?.model_id).toBe("m2");
    expect(cfg.omp.provider?.base_url).toBe("https://old"); // 未提供字段保留
    expect(cfg.p4.client).toBe("new-client");
  });

  it("设置覆盖只作用于评审开关/轮数与 OMP 模型；旧 review.model 不再被合并", () => {
    const cfg = makeConfig();
    applySettingsOverrides(cfg, {
      omp: { provider: { id: "test", model_id: "fix-model" } },
      review: { enabled: true, max_fix_rounds: 2 },
    });
    expect(effectiveOmpModel(cfg.omp)).toBe("test/fix-model");
    expect(cfg.review).toEqual({ enabled: true, max_fix_rounds: 2 });
    // 评审模型统一走角色入口：设置里给旧字段也不会生效
    applySettingsOverrides(cfg, { review: { model: "review-model" } } as never);
    expect(reviewerModel(cfg)).toBe("test/fix-model");
    expect(cfg.review).toEqual({ enabled: true, max_fix_rounds: 2 });
    cfg.agents = { roles: { review: { model: "review-model" } }, problems: [] };
    expect(reviewerModel(cfg)).toBe("test/review-model");
  });

  it("saveSettingsOverrides 保留已有项，多次保存合并", () => {
    const dir = tmpdir();
    const p = path.join(dir, "ov.yaml");
    saveSettingsOverrides({ p4: { port: "a:1666" } }, p);
    saveSettingsOverrides({ omp: { provider: { model_id: "m" } } }, p);
    const ov = readSettingsOverrides(p);
    expect(ov?.p4?.port).toBe("a:1666");
    expect(ov?.omp?.provider?.model_id).toBe("m");
    // 写出的 YAML 可再被 loadConfig 读回
    const cfg = makeConfig();
    applySettingsOverrides(cfg, readSettingsOverrides(p));
    expect(cfg.p4.port).toBe("a:1666");
    expect(cfg.omp.provider?.model_id).toBe("m");
  });

  it("null/空值不覆盖（密钥留空保持原样）", () => {
    const cfg = makeConfig();
    cfg.p4.password = "secret";
    applySettingsOverrides(cfg, { p4: { password: "" }, tapd: { backend: "mcp" } });
    expect(cfg.p4.password).toBe("secret");
    expect(cfg.tapd.backend).toBe("mcp");
  });
});

// ---------------------------------------------------------------------------
// state
// ---------------------------------------------------------------------------
describe("state", () => {
  it("store_crud", () => {
    const d = tmpdir();
    const store = new StateStore(path.join(d, "t.db"));
    try {
      expect(store.getControl()).toBe("stopped");
      store.setControl("running");
      expect(store.getControl()).toBe("running");

      const bug = makeBug();
      store.upsertJob(bug, { agent_state: "in_progress" });
      store.updateJob(bug.id, { agent_state: "review_pending", changelist: 42 });
      const job = store.getJob(bug.id);
      expect(job?.changelist).toBe(42);
      expect(job?.agent_state).toBe("review_pending");

      store.addEvent("test", "info", bug.id);
      const events = store.listEvents(bug.id);
      expect(events.length).toBe(1);
      expect(store.jobCount()).toBe(1);
      expect(store.jobStateCounts()["review_pending"]).toBe(1);
    } finally {
      store.close();
    }
  });

  it("files/manual_assets 为 null 时存真 NULL，不存字面 'null'（回归：web 详情 JSON.parse('null') 崩溃）", () => {
    const d = tmpdir();
    const store = new StateStore(path.join(d, "t.db"));
    try {
      const bug = makeBug();
      store.upsertJob(bug, { agent_state: "pending" });
      // retryBug 等路径传 null 表示「无内容」，必须落库为 NULL，不能变成字符串 "null"
      store.updateJob(bug.id, { files: null, manual_assets: null });
      const raw = (store as unknown as { db: Database.Database }).db
        .prepare("SELECT files, manual_assets, typeof(files) AS ft, typeof(manual_assets) AS mt FROM jobs WHERE bug_id=?")
        .get(bug.id) as { files: unknown; manual_assets: unknown; ft: string; mt: string };
      expect(raw.files).toBeNull();
      expect(raw.manual_assets).toBeNull();
      expect(raw.ft).toBe("null"); // SQLite typeof(NULL) === 'null'
      expect(raw.mt).toBe("null");
      // 数组仍存为 JSON 字符串，供前端 parse
      store.updateJob(bug.id, { files: ["//depot/a.cpp"], manual_assets: [{ path: "x", reason: "r" }] });
      const job = store.getJob(bug.id);
      expect(job?.files).toBe('["//depot/a.cpp"]');
      expect(JSON.parse(String(job?.manual_assets))[0].path).toBe("x");
      // 再清回 null 仍是 NULL
      store.updateJob(bug.id, { files: null });
      const raw2 = (store as unknown as { db: Database.Database }).db
        .prepare("SELECT files, typeof(files) AS ft FROM jobs WHERE bug_id=?")
        .get(bug.id) as { files: unknown; ft: string };
      expect(raw2.files).toBeNull();
      expect(raw2.ft).toBe("null");
    } finally {
      store.close();
    }
  });

  it("model 列存在且可读写", () => {
    const d = tmpdir();
    const store = new StateStore(path.join(d, "t.db"));
    try {
      const bug = makeBug();
      store.upsertJob(bug, { agent_state: "in_progress", agent: "omp", model: "claude-sonnet-5" });
      const job = store.getJob(bug.id);
      expect(job?.agent).toBe("omp");
      expect(job?.model).toBe("claude-sonnet-5");
    } finally {
      store.close();
    }
  });

  it("旧数据库（无版本标记）拒绝启动，且不改动原表、版本标记与业务数据", () => {
    const d = tmpdir();
    const p = path.join(d, "old.db");
    const bugId = "1152729922001247900";
    const conn = new Database(p);
    conn.exec(`CREATE TABLE control (
                 id INTEGER PRIMARY KEY CHECK (id = 1), state TEXT NOT NULL, updated_at TEXT);
               CREATE TABLE jobs (
                 bug_id INTEGER PRIMARY KEY, workspace_id TEXT, title TEXT, priority TEXT,
                 priority_label TEXT, tapd_status TEXT, agent_state TEXT, changelist INTEGER,
                 generated_description TEXT, files TEXT, manual_assets TEXT, failure_reason TEXT,
                 agent TEXT, attempts INTEGER DEFAULT 0, started_at TEXT, finished_at TEXT);
               CREATE TABLE events (
                 id INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT, level TEXT, bug_id INTEGER, msg TEXT);
               CREATE TABLE job_feedback (
                 id INTEGER PRIMARY KEY AUTOINCREMENT, bug_id INTEGER NOT NULL, outcome TEXT NOT NULL,
                 reason TEXT, human_changed_lines INTEGER DEFAULT 0, submitted_changelist INTEGER, created_at TEXT);
               CREATE INDEX idx_jobs_state ON jobs(agent_state);
               CREATE INDEX idx_events_bug ON events(bug_id);
               CREATE INDEX idx_feedback_bug ON job_feedback(bug_id);`);
    conn.prepare("INSERT INTO control(id, state, updated_at) VALUES (1,'running','2026-09-18 12:00:00')").run();
    conn.prepare(`INSERT INTO jobs(bug_id, workspace_id, title, agent_state, changelist)
                  VALUES (?,?,?,?,?)`).run(bugId, "111", "跨地图传送", "accepted", 4242);
    conn.prepare(`INSERT INTO job_feedback(bug_id,outcome,reason,human_changed_lines,submitted_changelist,created_at)
                  VALUES (?,?,?,?,?,?)`).run(bugId, "accepted_unchanged", "原样通过", 0, 4242, "2026-09-17 10:00:00");
    // 拒绝前后的比较基准：表/索引定义、版本标记、journal_mode 与业务样本
    const snapshot = (db: Database.Database) => ({
      schema: db.prepare("SELECT type, name, sql FROM sqlite_master ORDER BY type, name").all(),
      userVersion: Number(db.pragma("user_version", { simple: true })),
      // readonly 连接下 journal_mode 读出来仍是旧库原本的模式
      journalMode: String(db.pragma("journal_mode", { simple: true })),
      control: db.prepare("SELECT state, updated_at FROM control").all(),
      jobs: db.prepare("SELECT bug_id, title, agent_state, changelist FROM jobs").all(),
      feedback: db.prepare("SELECT bug_id, outcome, reason FROM job_feedback").all(),
    });
    const before = snapshot(conn);
    expect(before.userVersion).toBe(0);
    expect(before.journalMode).not.toBe("wal");
    conn.close();

    expect(() => new StateStore(p)).toThrow(/旧版状态库|版本不匹配/);

    const unchanged = new Database(p, { readonly: true });
    expect(snapshot(unchanged)).toEqual(before); // 原数据、表结构、版本标记与 journal_mode 全部保持原样
    expect(unchanged.prepare("SELECT name FROM sqlite_master WHERE name='repair_attempts'").get()).toBeUndefined();
    unchanged.close();
  });

  it.each([0, 2, 4])("版本标记为 %i 的非空库被拒绝，且不写库、不改动样本数据", (version) => {
    const d = tmpdir();
    const p = path.join(d, `v${version}.db`);
    const conn = new Database(p);
    conn.exec("CREATE TABLE sentinel(value TEXT);");
    conn.prepare("INSERT INTO sentinel(value) VALUES ('keep-me')").run();
    conn.pragma(`user_version = ${version}`);
    const snapshot = (db: Database.Database) => ({
      schema: db.prepare("SELECT type, name, sql FROM sqlite_master ORDER BY type, name").all(),
      userVersion: Number(db.pragma("user_version", { simple: true })),
      sentinel: db.prepare("SELECT value FROM sentinel").all(),
    });
    const before = snapshot(conn);
    conn.close();

    expect(() => new StateStore(p)).toThrow(`期望 ${SCHEMA_VERSION}，实际 ${version}`);

    const after = new Database(p, { readonly: true });
    expect(snapshot(after)).toEqual(before);
    expect(after.prepare("SELECT name FROM sqlite_master WHERE name='repair_attempts'").get()).toBeUndefined();
    expect(after.prepare("SELECT name FROM sqlite_master WHERE name='jobs'").get()).toBeUndefined();
    after.close();
  });

  it("版本标记正确但缺少必需列时按缺少列拒绝，且不写入审计表", () => {
    const d = tmpdir();
    const p = path.join(d, "partial.db");
    const conn = new Database(p);
    conn.exec("CREATE TABLE jobs(bug_id INTEGER PRIMARY KEY, title TEXT);");
    conn.prepare("INSERT INTO jobs(bug_id, title) VALUES (7, '旧列样本')").run();
    conn.pragma(`user_version = ${SCHEMA_VERSION}`);
    const before = {
      schema: conn.prepare("SELECT type, name, sql FROM sqlite_master ORDER BY type, name").all(),
      rows: conn.prepare("SELECT bug_id, title FROM jobs").all(),
    };
    conn.close();

    expect(() => new StateStore(p)).toThrow(/缺少列: .*model/);

    const after = new Database(p, { readonly: true });
    expect(Number(after.pragma("user_version", { simple: true }))).toBe(SCHEMA_VERSION);
    expect(after.prepare("SELECT type, name, sql FROM sqlite_master ORDER BY type, name").all()).toEqual(before.schema);
    expect(after.prepare("SELECT bug_id, title FROM jobs").all()).toEqual(before.rows);
    expect(after.prepare("SELECT name FROM sqlite_master WHERE name='repair_attempts'").get()).toBeUndefined();
    expect(after.prepare("SELECT name FROM sqlite_master WHERE name='control'").get()).toBeUndefined();
    after.close();
  });

  it("新库使用当前 schema 版本、不含旧架构表，并可安全重开", () => {
    const d = tmpdir();
    const p = path.join(d, "state.db");
    const first = new StateStore(p);
    const bug = makeBug();
    first.upsertJob(bug, { agent_state: "pending" });
    const tables = (): string[] => ((first as unknown as { db: Database.Database }).db
      .prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name: string }>).map(t => t.name);
    expect(tables()).not.toContain("job_feedback");
    expect(tables()).not.toContain("legacy_job_snapshots");
    expect(tables()).toContain("repair_attempts");
    const version = (db: Database.Database) => Number(db.pragma("user_version", { simple: true }));
    expect(version((first as unknown as { db: Database.Database }).db)).toBe(SCHEMA_VERSION);
    first.close();

    // 重开当前库：版本检查不能误拒自己写的库，业务行仍在
    const second = new StateStore(p);
    try {
      expect(version((second as unknown as { db: Database.Database }).db)).toBe(SCHEMA_VERSION);
      expect(second.jobCount()).toBe(1);
      expect(second.getJob(bug.id)?.agent_state).toBe("pending");
      expect(second.qualityMetrics().candidates).toMatchObject({ inputs: 0, attempts: 0, reviewed: 0 });
    } finally {
      second.close();
    }
  });

  it("记录人工接受、修改、拒绝和 reopen，并计算真实准确率指标", () => {
    const store = new StateStore(":memory:");
    const accepted = makeBug({ id: "1123456780001234001" });
    const modified = makeBug({ id: "1123456780001234002" });
    const rejected = makeBug({ id: "1123456780001234003" });
    store.upsertJob(accepted, { agent_state: "review_pending", changelist: 101 });
    store.upsertJob(modified, { agent_state: "review_pending", changelist: 102 });
    store.upsertJob(rejected, { agent_state: "review_pending", changelist: 103 });

    const candidateIds = new Map([accepted, modified, rejected].map(bug => {
      const attempt = store.audit.begin({ bug_id: bug.id, workspace_id: bug.workspace_id, input: bug, metadata: {} });
      const candidate = store.audit.candidate(attempt, { diff: "-bad\n+fixed\n", files: ["a.ts"], delivery: "complete", evidence: {} });
      store.audit.event(attempt, "finished", { state: "review_pending" });
      return [bug.id, candidate];
    }));
    store.recordFeedback(accepted.id, {
      candidate_id: candidateIds.get(accepted.id)!,
      outcome: "accepted_unchanged",
      reason: "原样提交",
      human_changed_lines: 0,
      submitted_changelist: 101,
    });
    store.recordFeedback(modified.id, {
      candidate_id: candidateIds.get(modified.id)!,
      outcome: "accepted_modified",
      reason: "补了一个边界判断",
      human_changed_lines: 4,
      submitted_changelist: 202,
    });
    store.recordFeedback(rejected.id, {
      candidate_id: candidateIds.get(rejected.id)!,
      outcome: "rejected_wrong_root_cause",
      reason: "根因判断错误",
      human_changed_lines: 0,
      submitted_changelist: null,
    });
    store.recordFeedback(accepted.id, {
      candidate_id: candidateIds.get(accepted.id)!,
      outcome: "reopened",
      reason: "线上再次复现",
      human_changed_lines: 0,
      submitted_changelist: 101,
    });

    expect(store.getJob(accepted.id)?.agent_state).toBe("reopened");
    expect(store.getJob(modified.id)?.agent_state).toBe("accepted_modified");
    expect(store.getJob(rejected.id)?.agent_state).toBe("rejected");
    const metrics = store.qualityMetrics().candidates;
    expect(metrics.reviewed).toBe(3);
    expect(metrics.accepted_unchanged).toBe(1);
    expect(metrics.accepted_modified).toBe(1);
    expect(metrics.rejected).toBe(1);
    expect(metrics.reopened_candidates).toBe(1);
    expect(metrics.candidate_precision).toBeCloseTo(2 / 3);
    expect(metrics.unchanged_acceptance_rate).toBeCloseTo(1 / 3);
  });

  it("拒绝未知反馈结果，避免污染评测标签", () => {
    const store = new StateStore(":memory:");
    const bug = makeBug();
    store.upsertJob(bug, { agent_state: "review_pending" });

    expect(() => store.recordFeedback(bug.id, {
      candidate_id: "",
      outcome: "looks_good" as never,
      reason: "",
      human_changed_lines: 0,
      submitted_changelist: null,
    })).toThrow("未知反馈结果");
  });
});

// ---------------------------------------------------------------------------
// p4 spec / 重试
// ---------------------------------------------------------------------------
describe("p4", () => {
  it("p4.ignore 映射为 P4IGNORE", () => {
    expect(p4EnvFromConfig({ ignore: ".p4ignore" })).toEqual({ P4IGNORE: ".p4ignore" });
  });

  it("P4 ignore_paths 可忽略已跟踪目录和任意层级生成目录", () => {
    const ignored = ["Config/", "Binaries/", "**/.github/agents/"];
    expect(p4PathIgnored("//project/branch/Source/Client/Config/Build.ini", ignored)).toBe(true);
    expect(p4PathIgnored("//project/branch/Source/Client/TypeScript/.github/agents/a.md", ignored)).toBe(true);
    expect(p4PathIgnored("//project/branch/Source/Client/Source/Feature.cpp", ignored)).toBe(false);
  });

  it("由 ignore_paths 自动生成 P4IGNORE 文件，无需重复配置 p4.ignore", () => {
    const dir = tmpdir();
    expect(ensureP4IgnoreFile(dir, ["Saved/", "**/.github/agents/"])).toBe(GENERATED_P4IGNORE);
    expect(fs.readFileSync(path.join(dir, GENERATED_P4IGNORE), "utf-8")).toContain([
      GENERATED_P4IGNORE,
      "Saved/",
      "**/.github/agents/",
    ].join("\n"));
  });

  it("set_description", () => {
    const spec = "Change:\tnew\n\nClient:\ttapd-agent_x\n\nDescription:\n\t<enter description here>\n\nFiles:\n\t//depot/a.cpp#1 edit\n";
    const out = setSpecField(spec, "Description", "第一行\n第二行");
    expect(out).toContain("Description:\n\t第一行\n\t第二行");
    expect(out).toContain("//depot/a.cpp#1 edit"); // Files 段保留
    for (const line of out.split("\n")) {
      if (line.includes("第一行") || line.includes("第二行")) {
        expect(line.startsWith("\t")).toBe(true); // p4 spec 字段值须 Tab 缩进
      }
    }
  });

  it("opened() 解析真实 p4 输出（#rev 与路径间无空格）", async () => {
    const client = new P4Client("C:\\tmp", { client: "test-client" });
    (client as unknown as { run: () => Promise<string> }).run = async () => [
      "//project/branch_0.7.0/a.ts#6 - edit default change (text)",
      "//project/branch_0.7.0/b.ts#9 - edit change 1234 (unicode)",
      "//project/branch_0.7.0/c.ts#1 - add default change (text)",
    ].join("\n");
    const o = await client.opened();
    expect(o).toHaveLength(3);
    expect(o[0]).toEqual({ depot: "//project/branch_0.7.0/a.ts", action: "edit", changelist: "default", type: "text" });
    expect(o[1]).toEqual({ depot: "//project/branch_0.7.0/b.ts", action: "edit", changelist: "1234", type: "unicode" });
    expect(o[2]).toEqual({ depot: "//project/branch_0.7.0/c.ts", action: "add", changelist: "default", type: "text" });
  });

  it("edit() 由编排器把已有计划文件打开到 default changelist", async () => {
    const client = new P4Client("C:\\tmp", { client: "test-client" });
    const calls: string[][] = [];
    (client as unknown as { run: (a: string[]) => Promise<string> }).run = async (args: string[]) => {
      calls.push(args);
      return "";
    };
    await client.edit(["./a.ts", "./a.ts", "./b.ts"]);
    expect(calls).toEqual([["edit", "-c", "default", "./a.ts", "./b.ts"]]);
  });

  it("revertUnchanged() 只清理 default 中没有内容变化的预打开文件", async () => {
    const client = new P4Client("C:\\tmp", { client: "test-client" });
    const calls: string[][] = [];
    (client as unknown as { run: (a: string[]) => Promise<string> }).run = async (args: string[]) => {
      calls.push(args);
      return "";
    };
    await client.revertUnchanged(["./a.ts"]);
    expect(calls).toEqual([["revert", "-a", "-c", "default", "./a.ts"]]);
  });

  it("opened() 排除 P4 ignore_paths 中已受控的文件", async () => {
    const client = new P4Client("C:\\tmp", {}, undefined, undefined, ["Config/"]);
    (client as unknown as { run: () => Promise<string> }).run = async () => [
      "//project/branch/Source/Client/Config/Build.ini#1 - edit default change (text)",
      "//project/branch/Source/Client/Source/Fix.cpp#2 - edit default change (text)",
    ].join("\n");
    expect(await client.opened("default")).toEqual([{
      depot: "//project/branch/Source/Client/Source/Fix.cpp",
      action: "edit",
      changelist: "default",
      type: "text",
    }]);
  });

  it("回归：opened('default') 必须带 -c default（不带会把编号 changelist 的文件混进新 pending，p4 change -i 报 Can't include file(s) not already opened）", async () => {
    const client = new P4Client("C:\\tmp", { client: "test-client" });
    const calls: string[][] = [];
    (client as unknown as { run: (a: string[]) => Promise<string> }).run = async (args: string[]) => {
      calls.push(args);
      return "";
    };
    await client.opened("default");
    await client.opened();
    expect(calls[0]).toEqual(["opened", "-c", "default"]);
    expect(calls[1]).toEqual(["opened"]);
  });

  it("opened 严格模式遇到连接异常时抛错，避免误报 P4 连接成功", async () => {
    const client = new P4Client("C:\\tmp", { client: "test-client" });
    (client as unknown as { run: () => Promise<string> }).run = async () => {
      throw new P4Error("Connect to server failed");
    };
    await expect(client.opened("default", true)).rejects.toThrow("Connect to server failed");
  });

  it("识别休眠、VPN 和服务器拒绝造成的 P4 连接故障", () => {
    expect(isP4ConnectionFailure("Connect to server failed; WSAECONNREFUSED")).toBe(true);
    expect(isP4ConnectionFailure("TCP connect failed: network is unreachable")).toBe(true);
    expect(isP4ConnectionFailure("no such file(s)")).toBe(false);
  });

  it("opened 遇到短暂 P4 断线时自动重连后继续", async () => {
    const client = new P4Client("C:\\tmp", { client: "test-client" });
    let calls = 0;
    (client as unknown as { run: () => Promise<string> }).run = async () => {
      calls += 1;
      if (calls < 3) throw new P4ConnectionError("Connect to server failed; WSAECONNREFUSED");
      return "//depot/Fix.ts#1 - edit default change (text)";
    };
    client.sleep = async () => {};

    expect(await client.opened("default", true)).toHaveLength(1);
    expect(calls).toBe(3);
  });

  it("取消后的结束清点客户端不继承取消信号，并保留 P4 环境与忽略规则", async () => {
    const cancel = new CancelEvent();
    cancel.set();
    const client = new P4Client(
      "C:\\tmp",
      { client: "test-client", port: "ssl:test:1666" },
      undefined,
      cancel,
      ["Config/"],
    );
    const cleanup = client.forkForCleanup();
    const run = vi.spyOn(P4Client.prototype, "run").mockImplementation(async function () {
      const signal = (this as unknown as { cancelSignal?: { cancelled: boolean } }).cancelSignal;
      if (signal?.cancelled) throw new P4CancelledError("人工取消 P4");
      return [
        "//depot/Config/Generated.ini#1 - edit default change (text)",
        "//depot/Fix.ts#2 - edit default change (text)",
      ].join("\n");
    });

    await expect(client.opened("default", true)).rejects.toBeInstanceOf(P4CancelledError);
    await expect(cleanup.opened("default", true)).resolves.toEqual([{
      depot: "//depot/Fix.ts",
      action: "edit",
      changelist: "default",
      type: "text",
    }]);
    expect(cleanup.path).toBe(client.path);
    expect(cleanup.env.P4CLIENT).toBe("test-client");
    expect(cleanup.env.P4PORT).toBe("ssl:test:1666");
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("diff 连接失败时单次降级，不重试也不中断已完成修复", async () => {
    const client = new P4Client("C:\\tmp", { client: "test-client" });
    let calls = 0;
    (client as unknown as { run: () => Promise<string> }).run = async () => {
      calls += 1;
      throw new P4ConnectionError("Connect to server failed; WSAECONNREFUSED");
    };

    await expect(client.diffUnified(["//depot/Fix.ts"])).resolves.toBe("");
    expect(calls).toBe(1);
  });

  it("reconcile -n 默认扫描当前仓库目录并使用 2 分钟超时", async () => {
    const client = new P4Client("C:\\tmp", { client: "test-client" });
    const calls: Array<{ args: string[]; timeout?: number }> = [];
    (client as unknown as {
      run: (args: string[], input?: string, timeout?: number) => Promise<string>;
    }).run = async (args: string[], _input?: string, timeout?: number) => {
      calls.push({ args, timeout });
      return "";
    };
    await client.reconcilePreview();
    expect(calls).toEqual([{ args: ["reconcile", "-n", "./..."], timeout: 2 * 60 * 1000 }]);
  });

  it("reconcile -n 可只扫描 planned_files", async () => {
    const client = new P4Client("C:\\tmp", { client: "test-client" });
    const calls: string[][] = [];
    (client as unknown as { run: (args: string[]) => Promise<string> }).run = async (args: string[]) => {
      calls.push(args);
      return "";
    };
    await client.reconcilePreview(["./Source/Foo.cpp", "./Content/A.uasset"]);
    expect(calls).toEqual([[
      "reconcile", "-n", "./Source/Foo.cpp", "./Content/A.uasset",
    ]]);
  });

  it("reconcile 过滤忽略路径，并只打开预览中允许的文件", async () => {
    const client = new P4Client("C:\\tmp", {}, undefined, undefined, ["Config/", "**/.github/agents/"]);
    const calls: string[][] = [];
    (client as unknown as { run: (args: string[]) => Promise<string> }).run = async (args: string[]) => {
      calls.push(args);
      return [
        "//project/branch/Source/Client/Config/Build.ini#1 - opened for edit",
        "... //project/branch/Source/Client/Config/Build.ini - also opened by other@client",
        "//project/branch/Source/Client/TypeScript/.github/agents/a.md#1 - opened for add",
        "//project/branch/Source/Client/Source/Fix.cpp#2 - opened for edit",
      ].join("\n");
    };
    const preview = await client.reconcilePreview();
    expect(preview).toContain("Source/Fix.cpp");
    expect(preview).not.toContain("Config/Build.ini");
    expect(preview).not.toContain("also opened by");
    expect(preview).not.toContain(".github/agents/a.md");
    await client.reconcile(preview);
    expect(calls[1]).toEqual(["reconcile", "//project/branch/Source/Client/Source/Fix.cpp"]);
  });

  it("reconcile -n 被人工取消时向上抛出，不降级成无本地改动", async () => {
    const client = new P4Client("C:\\tmp", { client: "test-client" });
    (client as unknown as { run: () => Promise<string> }).run = async () => {
      throw new P4CancelledError("人工取消");
    };

    await expect(client.reconcilePreview()).rejects.toBeInstanceOf(P4CancelledError);
  });

  it("回归：revert 默认带 -c default（绝不误撤编号 changelist 里其它 bug 的改动）", async () => {
    const client = new P4Client("C:\\tmp", { client: "test-client" });
    const calls: string[][] = [];
    (client as unknown as { run: (a: string[]) => Promise<string> }).run = async (args: string[]) => {
      calls.push(args);
      return "";
    };
    await client.revert(["//depot/a.ts"]);
    expect(calls[0]).toEqual(["revert", "-c", "default", "//depot/a.ts"]);
    expect(await client.revert([])).toBe("");
    expect(calls).toHaveLength(1);
  });

  it("sync 瞬时错误重试后成功", async () => {
    const client = new P4Client("C:\\tmp", { client: "test-client" });
    const calls = { n: 0 };
    (client as unknown as { run: () => Promise<string> }).run = async () => {
      calls.n += 1;
      if (calls.n < 3) throw new P4Error("rename: failed to rename ... 文件被占用");
      return "updated";
    };
    const out = await client.sync(["./..."], 600000, 3, 0);
    expect(out).toBe("updated");
    expect(calls.n).toBe(3);
  });

  it("sync 默认同步当前仓库目录并使用 10 分钟超时", async () => {
    const client = new P4Client("C:\\tmp", { client: "test-client" });
    const calls: Array<{ args: string[]; timeout?: number }> = [];
    (client as unknown as {
      run: (args: string[], input?: string, timeout?: number) => Promise<string>;
    }).run = async (args: string[], _input?: string, timeout?: number) => {
      calls.push({ args, timeout });
      return "updated";
    };
    await client.sync();
    expect(calls).toEqual([{
      args: ["sync", "--parallel=threads=4,min=10", "./..."],
      timeout: 10 * 60 * 1000,
    }]);
  });

  it("sync 可只同步 planned_files 目标", async () => {
    const client = new P4Client("C:\\tmp", { client: "test-client" });
    const calls: string[][] = [];
    (client as unknown as { run: (args: string[]) => Promise<string> }).run = async (args) => {
      calls.push(args);
      return "updated";
    };
    await client.sync(["./Source/Foo.cpp", "./Content/A.uasset"]);
    expect(calls).toEqual([[
      "sync", "--parallel=threads=4,min=10", "./Source/Foo.cpp", "./Content/A.uasset",
    ]]);
  });

  it("sync 超时立即失败，不继续重试", async () => {
    const client = new P4Client("C:\\tmp", { client: "test-client" });
    let calls = 0;
    (client as unknown as { run: () => Promise<string> }).run = async () => {
      calls += 1;
      throw new P4Error("p4 sync ./... 超时(600s)");
    };
    await expect(client.sync(["./..."], 600000, 3, 0)).rejects.toThrow("超时(600s)");
    expect(calls).toBe(1);
  });

  it("sync 普通确定性错误不重试", async () => {
    const client = new P4Client("C:\\tmp", { client: "test-client" });
    let calls = 0;
    (client as unknown as { run: () => Promise<string> }).run = async () => {
      calls += 1;
      throw new P4Error("p4 sync ./... 失败: no such file(s)");
    };
    await expect(client.sync(["./..."], 600000, 3, 0)).rejects.toThrow("no such file");
    expect(calls).toBe(1);
  });

  it("sync 持续失败抛最后一次错误", async () => {
    const client = new P4Client("C:\\tmp", { client: "test-client" });
    let lastErr: unknown = null;
    (client as unknown as { run: () => Promise<string> }).run = async () => {
      lastErr = new P4Error("rename: failed to rename ... 文件被占用");
      throw lastErr;
    };
    await expect(client.sync(["./..."], 600000, 2, 0)).rejects.toBeInstanceOf(P4Error);
    expect(lastErr).not.toBeNull();
  });
});

describe("planned_files 工作区校验", () => {
  const investigation = (file: string, evidence: string[] = ["[观察] 文件定位", "[推断] 根因"]): any => ({
    ok: true,
    repair_contract: contractFixture,
    root_cause: "测试根因",
    evidence,
    reproduction: { command: "", before: "失败" },
    diagnostic_pages: [],
    planned_files: [file],
    confidence: 0.9,
    blocked_reasons: [],
    validation_errors: [],
  });

  it("不存在的计划路径触发调查恢复，避免把旧路径交给编码 Agent", () => {
    const repo = tmpdir();
    const checked = requireExistingPlannedFiles(
      investigation("project:TypeScript/Src/Old/Moved.ts"),
      [{ alias: "project", path: repo }],
    );
    expect(checked.ok).toBe(false);
    expect(checked.validation_errors.join("\n")).toContain("实际文件路径");
  });

  it("未知根别名不能绕过 Git 分支准备和变更采集", () => {
    const checked = requireExistingPlannedFiles(
      investigation("unknown-engine:Engine/Source/Foo.cpp"),
      [{ alias: "project", path: "C:/project" }, { alias: "engine", path: "E:/engine" }],
    );
    expect(checked.ok).toBe(false);
    expect(checked.validation_errors.join("\n")).toContain("未配置的根别名");
  });

  it("明确标记为新文件时允许 planned_files 尚不存在", () => {
    const repo = tmpdir();
    const file = "project:tests/new-regression.test.ts";
    const checked = requireExistingPlannedFiles(
      investigation(file, [`[新文件] 新建测试文件 ${file}`, "[观察] 现有行为", "[推断] 根因"]),
      [{ alias: "project", path: repo }],
    );
    expect(checked.ok).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// verify: reconcile 兜底
// ---------------------------------------------------------------------------
class FakeP4 {
  private _opened: OpenedFile[];
  preview: string;
  reconciled = false;
  constructor(opened: OpenedFile[], preview: string) {
    this._opened = opened;
    this.preview = preview;
  }
  async opened(cl?: string): Promise<OpenedFile[]> {
    // 模拟真实 p4 opened -c <cl>：按 changelist 过滤；不传返回全部
    return [...this._opened].filter((o) => !cl || o.changelist === cl);
  }
  async reconcilePreview(): Promise<string> {
    return this.preview;
  }
  async reconcile(): Promise<string> {
    this.reconciled = true;
    if (this.preview.trim() && !this._opened.length) {
      this._opened = [
        { depot: "//project/.../x.cpp", action: "edit", changelist: "default", type: "text" },
      ];
    }
    return "";
  }
}

describe("checkAndPrepareP4", () => {
  it("只把 project planned_files 转成精确 P4 reconcile 目标", () => {
    expect(p4ReconcileTargets([
      "project:Source/Foo.cpp",
      "project:Content/A.uasset",
      "engine:Engine/Source/Bar.cpp",
      "project:../outside.txt",
      "project:Source/Foo.cpp",
    ])).toEqual(["./Source/Foo.cpp", "./Content/A.uasset"]);
  });

  it("Agent 漏了 p4 edit 时 reconcile 兜底", async () => {
    const fake = new FakeP4([], "...//x.cpp#1 - edit from D:/...");
    const opened = await checkAndPrepareP4(fake as unknown as P4Client, ["./x.cpp"]);
    expect(fake.reconciled).toBe(true);
    expect(opened.length).toBe(1);
  });

  it("完全无改动抛 VerificationError", async () => {
    const fake = new FakeP4([], "");
    await expect(checkAndPrepareP4(fake as unknown as P4Client)).rejects.toBeInstanceOf(VerificationError);
    expect(fake.reconciled).toBe(false);
  });

  it("已有 opened 且无差异时跳过 reconcile", async () => {
    const fake = new FakeP4(
      [{ depot: "//project/.../x.cpp", action: "edit", changelist: "default", type: "text" }],
      "",
    );
    const opened = await checkAndPrepareP4(fake as unknown as P4Client);
    expect(fake.reconciled).toBe(false);
    expect(opened.length).toBe(1);
  });

  it("回归：只收集 default changelist 的文件，绝不混入编号 changelist（其它 bug 的 pending CL）", async () => {
    const fake = new FakeP4(
      [
        { depot: "//project/.../mine.ts", action: "edit", changelist: "default", type: "text" },
        { depot: "//project/.../other1.ts", action: "edit", changelist: "737633", type: "text" },
        { depot: "//project/.../other2.ts", action: "edit", changelist: "737633", type: "text" },
      ],
      "",
    );
    const opened = await checkAndPrepareP4(fake as unknown as P4Client);
    expect(opened.map((o) => o.depot)).toEqual(["//project/.../mine.ts"]);
  });

  it("回归：default 无改动但编号 changelist 有文件时，报错信息点明编号 changelist", async () => {
    const fake = new FakeP4(
      [{ depot: "//project/.../other.ts", action: "edit", changelist: "737633", type: "text" }],
      "",
    );
    await expect(checkAndPrepareP4(fake as unknown as P4Client)).rejects.toThrow(/737633/);
  });
});

// ---------------------------------------------------------------------------
// agent 解析
// ---------------------------------------------------------------------------
describe("agent parsing", () => {
  it("extract_final_json_marker", () => {
    const text = 'xx\nFINAL_RESULT:\n```json\n{"summary": "ok", "changed_files": ["a.cpp"], "manual_assets": [{"path":"p","reason":"r"}]}\n```';
    const data = extractFinalJson(text);
    expect(data?.summary).toBe("ok");
    expect(data?.changed_files).toEqual(["a.cpp"]);
  });

  it("回归：FINAL_RESULT 后的 JSON 拖着网关泄漏的 DSML 协议标签仍可解析（bug 1256834 实例）", () => {
    const text =
      'Now I have a good picture. Implement the fix...\n' +
      'FINAL_RESULT: {"summary": "修复了 AOI 外坐标解析，tsc 0 错误。", "changed_files": ["TypeScript/Src/Game/Module/Map/MapUtil.ts"], "manual_assets": [], "blocked_reasons": []}</｜｜DSML｜｜parameter>\n</｜｜DSML｜｜invoke>\n</｜｜DSML｜｜tool_calls>';
    const data = extractFinalJson(text);
    expect(data?.summary).toContain("AOI");
    expect(data?.changed_files).toEqual(["TypeScript/Src/Game/Module/Map/MapUtil.ts"]);
  });

  it("回归：JSON 被网关整体转义（\\\"key\\\":）时反转义后解析", () => {
    const text =
      'FINAL_RESULT: {\\"summary\\": \\"修复\\", \\"changed_files\\": [\\"a.ts\\"], \\"manual_assets\\": [], \\"blocked_reasons\\": []}尾部残渣';
    const data = extractFinalJson(text);
    expect(data?.summary).toBe("修复");
    expect(data?.changed_files).toEqual(["a.ts"]);
  });

  it("回归：没有 FINAL_RESULT 标记时，从输出尾部兜底提取结果形状的 JSON", () => {
    const text = '分析……（网关吞掉了标记）\n{"summary": "s", "changed_files": ["x.ts"], "manual_assets": [], "blocked_reasons": []}';
    const data = extractFinalJson(text);
    expect(data?.changed_files).toEqual(["x.ts"]);
  });

  it("结构化输出为纯调查 JSON 时也可提取", () => {
    const text = JSON.stringify({
      repair_contract: contractFixture,
      root_cause: "缓存失效后仍解引用旧对象",
      evidence: ["[观察] project:Login.ts:42", "[推断] 旧对象为空导致崩溃"],
      reproduction: { command: "npm test -- login", before: "FAIL" },
      diagnostic_pages: [],
      planned_files: ["project:Login.ts"],
      confidence: 0.9,
      blocked_reasons: [],
    });
    const data = extractFinalJson(text);
    expect(data?.root_cause).toContain("缓存失效");
    expect(data?.planned_files).toEqual(["project:Login.ts"]);
  });

  it("回归：围栏开栏行后直接跟 JSON（stripCodeFence 曾把正文清成空串）", () => {
    const text = 'FINAL_RESULT:\n```json\n{"summary": "围栏", "changed_files": ["b.ts"]}\n```';
    const data = extractFinalJson(text);
    expect(data?.summary).toBe("围栏");
    expect(data?.changed_files).toEqual(["b.ts"]);
  });

  it("JSON 字符串值里的花括号不影响配平扫描", () => {
    const text = 'FINAL_RESULT: {"summary": "改了 if (a) { b } 的判断", "changed_files": ["c.ts"], "manual_assets": [], "blocked_reasons": []}';
    const data = extractFinalJson(text);
    expect(data?.summary).toBe("改了 if (a) { b } 的判断");
  });

  it("result_from_output 解析结构化结果", () => {
    const ar = resultFromOutput('FINAL_RESULT: {"summary": "修复", "manual_assets": [{"path":"a.prefab"}]}', 0);
    expect(ar.ok).toBe(true);
    expect(ar.summary).toBe("修复");
    expect(ar.manual_assets.length).toBe(1);
  });

  it("长输出保留末尾 FINAL_RESULT，供调查和 Reviewer 二次解析", () => {
    const final = 'FINAL_RESULT: {"summary":"完成","changed_files":["a.ts"],"blocked_reasons":[]}';
    const ar = resultFromOutput("分析".repeat(20000) + final, 0);

    expect(ar.raw_output).toContain(final);
    expect(ar.raw_output.length).toBeLessThanOrEqual(32000);
  });

  it("即使输出了结构化 JSON，非零退出码仍保持失败", () => {
    const ar = resultFromOutput(
      'FINAL_RESULT: {"summary":"部分完成","changed_files":["a.ts"],"blocked_reasons":[]}',
      2,
    );

    expect(ar.ok).toBe(false);
    expect(ar.changed_files).toEqual(["a.ts"]);
  });

  it("无 JSON 时回落为文本摘要", () => {
    const ar = resultFromOutput("some random text", 0);
    expect(ar.ok).toBe(true);
    expect(ar.summary).toBeTruthy();
  });

  it("extract_final_text 从 agent_end 拼接最终文本", () => {
    const lines = [
      JSON.stringify({
        type: "agent_end",
        messages: [{ role: "assistant", content: [{ type: "text", text: "修复完成" }] }],
      }),
    ];
    expect(extractFinalText(lines)).toBe("修复完成");
  });

  it("OMP provider 报错时不从 user prompt 回显解析 FINAL_RESULT 示例", () => {
    const prompt = 'FINAL_RESULT: {"repair_contract":{"acceptance_cases":[{"given":"已进入目标功能","when":"触发工单操作","then":"返回预期结果且不再出现目标异常","source_refs":["evidence:0"]}],"preserved_behaviors":["正常输入继续完成原业务操作"],"domain_facts":[{"concept":"操作状态","meaning":"本次操作的业务结果","source_refs":["evidence:0"]}],"reuse_options":[{"symbol":"目标操作入口","action":"reuse","reason":"沿用原入口及错误处理路径"}],"open_questions":[]},"root_cause":"根因","planned_files":["project:相对路径"]}';
    const lines = [
      JSON.stringify({ type: "message_end", message: { role: "user", content: [{ type: "text", text: prompt }] } }),
      JSON.stringify({
        type: "message_end",
        message: { role: "assistant", content: [], stopReason: "error", errorMessage: "Connection error." },
      }),
      JSON.stringify({
        type: "agent_end",
        messages: [
          { role: "user", content: [{ type: "text", text: prompt }] },
          { role: "assistant", content: [], stopReason: "error", errorMessage: "Connection error." },
        ],
      }),
    ];

    expect(extractFinalText(lines)).toBe("");
    expect(extractOmpProviderError(lines)).toBe("Connection error.");
    expect(resultFromOutput(extractFinalText(lines), 1).changed_files).toEqual([]);
  });

  it("OMP provider 自动重试后成功时忽略早先的错误事件", () => {
    const lines = [
      JSON.stringify({
        type: "agent_end",
        messages: [{ role: "assistant", content: [], stopReason: "error", errorMessage: "temporary" }],
      }),
      JSON.stringify({ type: "auto_retry_start", attempt: 1, errorMessage: "temporary" }),
      JSON.stringify({
        type: "agent_end",
        messages: [{ role: "assistant", content: [{ type: "text", text: "ok" }], stopReason: "stop" }],
      }),
    ];

    expect(extractOmpProviderError(lines)).toBeUndefined();
    expect(extractFinalText(lines)).toBe("ok");
  });

  it("progress_from_tool_execution_start", () => {
    const line = JSON.stringify({ type: "tool_execution_start", toolName: "Grep", args: { pattern: "foo" } });
    const msg = progressFromLine(line);
    expect(msg).toBeTruthy();
    expect(msg).toContain("Grep");
    expect(msg).toContain("foo");
  });

  it("progress_from_message_update（omp 真实形状）", () => {
    // omp 的 message_update 事件：文本增量在 assistantMessageEvent.delta，累计全文在 message.content（可选）
    const line = JSON.stringify({
      type: "message_update",
      message: { content: [{ type: "text", text: "分析中" }] },
      assistantMessageEvent: { type: "text_delta", delta: "分析中", partial: {} },
    });
    expect(progressFromLine(line)).toBe("Agent: 分析中");
  });

  it("progress 忽略 thinking 增量与无关行", () => {
    expect(progressFromLine(JSON.stringify({
      type: "message_update",
      assistantMessageEvent: { type: "thinking_delta", delta: "…思考…" },
    }))).toBeUndefined();
    expect(progressFromLine("not json")).toBeUndefined();
    expect(progressFromLine(JSON.stringify({ type: "session" }))).toBeUndefined();
    expect(progressFromLine(JSON.stringify({ type: "result" }))).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// OmpAgent 子进程：超时 / 取消 / 流式（仅验证本地 fake omp 行为，不调真实 omp）
// ---------------------------------------------------------------------------
function writeFakeOmp(dir: string, body: string): void {
  if (process.platform === "win32") {
    fs.writeFileSync(path.join(dir, "omp.cmd"), "@echo off\r\n" + body + "\r\n");
  } else {
    fs.writeFileSync(path.join(dir, "omp"), "#!/bin/sh\n" + body + "\n");
    fs.chmodSync(path.join(dir, "omp"), 0o755);
  }
}

function withFakeOmpOnPath(dir: string, fn: () => Promise<void>): Promise<void> {
  const orig = process.env.PATH;
  process.env.PATH = dir + path.delimiter + (orig ?? "");
  return fn().finally(() => {
    process.env.PATH = orig;
  });
}

/** 用现成的 fake omp shim 机制跑一个本地 node 脚本（不引入真实 omp / 模型 / p4 依赖）。 */
function writeFakeOmpScript(dir: string, name: string, source: string): void {
  const script = path.join(dir, name);
  fs.writeFileSync(script, source);
  writeFakeOmp(dir, `node "${script}"`);
}

/** 进度行统一形如 `[omp#<调用ID>] 原文`：断言每行都带标签、同一次调用标签一致，
 *  返回该调用的标签与去掉标签后的原文（原文主要子串保持可见，便于 UI/既有断言复用）。 */
const OMP_CALL_TAG_RE = /^\[omp#[0-9a-z]+-[0-9a-z]{4}\] /;
function splitOmpCallTag(progress: string[]): { tag: string; text: string[] } {
  const tags = new Set(progress.map((msg) => {
    const matched = OMP_CALL_TAG_RE.exec(msg);
    expect(matched, `进度行缺少调用关联标签: ${msg}`).not.toBeNull();
    return matched![0].trim();
  }));
  expect(tags.size).toBe(1);
  return { tag: [...tags][0], text: progress.map((msg) => msg.replace(OMP_CALL_TAG_RE, "")) };
}

/** 新增的纯诊断行（PID / 首个事件），不属于原有进度契约。 */
const isOmpDiagnosticLine = (line: string): boolean =>
  line.startsWith("OMP: 已启动子进程") || line.startsWith("OMP 首个事件:");

describe("OmpAgent 子进程控制", () => {
  it("调查收尾显式空工具列表禁用全部 OMP 工具，且不与 --extension 联用", async () => {
    const d = tmpdir();
    const script = path.join(d, "args.cjs");
    fs.writeFileSync(script, "require('fs').writeFileSync('args.txt',JSON.stringify(process.argv.slice(2))); console.log('done');");
    writeFakeOmp(d, process.platform === "win32" ? `node "${script}" %*` : `node "${script}" "$@"`);
    await withFakeOmpOnPath(d, async () => {
      await new OmpAgent(makeConfig()).run({
        prompt: "收尾", repoDir: d, timeoutS: 60, tools: [], thinkingLevel: "off",
        media: [{ kind: "image", url: "https://example.test/a.png", label: "a.png" }],
      });
    });
    const args = JSON.parse(fs.readFileSync(path.join(d, "args.txt"), "utf8"));
    expect(args).toContain("--no-tools");
    expect(args).not.toContain("--extension");
    expect(args[args.indexOf("--thinking") + 1]).toBe("off");
  });

  it("恢复轨迹保留多条完整证据，不混入用户示例和巨型增量事件", () => {
    const trace = ompRecoveryTrace([
      { type: "message_end", message: { role: "user", content: [{ type: "text", text: "FINAL_RESULT: 用户示例" }] } },
      { type: "tool_execution_start", toolName: "read", args: { path: "Map.ts" } },
      { type: "tool_execution_end", toolName: "read", result: { content: [{ type: "text", text: "代码证据" }] } },
      { type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "已定位空值分支" }] } },
      { type: "message_update", message: { content: "x".repeat(64000) } },
    ].map((event) => JSON.stringify(event)));
    expect(trace).toContain("Map.ts");
    expect(trace).toContain("代码证据");
    expect(trace).toContain("已定位空值分支");
    expect(trace).not.toContain("用户示例");
    expect(trace.length).toBeLessThan(1000);
  });

  it("OMP 进程 exit=0 但 provider stopReason=error 时按基础设施失败处理", async () => {
    const d = tmpdir();
    const script = path.join(d, "provider-error.cjs");
    fs.writeFileSync(script, `console.log(JSON.stringify({
      type: "agent_end",
      messages: [
        { role: "user", content: [{ type: "text", text: 'FINAL_RESULT: {"repair_contract":{"acceptance_cases":[{"given":"已进入目标功能","when":"触发工单操作","then":"返回预期结果且不再出现目标异常","source_refs":["evidence:0"]}],"preserved_behaviors":["正常输入继续完成原业务操作"],"domain_facts":[{"concept":"操作状态","meaning":"本次操作的业务结果","source_refs":["evidence:0"]}],"reuse_options":[{"symbol":"目标操作入口","action":"reuse","reason":"沿用原入口及错误处理路径"}],"open_questions":[]},"root_cause":"根因"}' }] },
        { role: "assistant", content: [], stopReason: "error", errorMessage: "max_tokens 参数非法" },
      ],
    }));`);
    writeFakeOmp(d, `node "${script}"`);
    const agent = new OmpAgent(makeConfig());

    await withFakeOmpOnPath(d, async () => {
      await expect(agent.run({ prompt: "x", repoDir: d, timeoutS: 60 }))
        .rejects.toThrow(/max_tokens 参数非法/);
    });
  });

  it("只读调查统一挂载所有 OMP MCP 并限制为各自只读工具", async () => {
    const d = tmpdir();
    writeFakeOmp(d, "echo %* > args.txt & node -e \"console.log('done')\"");
    const cfg = makeConfig();
    cfg.mcp_servers = parseMcpServers({
      unreal_mcp: {
        command: "python",
        cwd: "{repo}",
        read_only_tools: ["ping", "inspect"],
        disabled_tools: ["execute_python"],
      },
      prefab_mcp2: {
        command: "python",
        cwd: "{repo}",
        read_only_tools: ["lgui_ping"],
      },
    });
    const agent = new OmpAgent(cfg);
    await withFakeOmpOnPath(d, async () => {
      await agent.run({
        prompt: "x",
        repoDir: d,
        timeoutS: 60,
        tools: ["read", "grep"],
        sandboxMode: "read-only",
      });
    });

    const args = fs.readFileSync(path.join(d, "args.txt"), "utf-8");
    expect(args).toContain("--extension");
    expect(args).toContain("unreal_mcp_ping");
    expect(args).toContain("prefab_mcp2_lgui_ping");
    expect(args).not.toContain("unreal_mcp_execute_python");
  });

  it("显式传空 MCP 列表时不向普通代码 Bug 注入任何 MCP", async () => {
    const d = tmpdir();
    writeFakeOmp(d, "echo %* > args.txt & node -e \"console.log('done')\"");
    const cfg = makeConfig();
    cfg.mcp_servers = parseMcpServers({
      chrome_devtools: { command: "node", cwd: "{repo}", read_only_tools: ["list_pages"] },
      unreal_mcp: { command: "python", cwd: "{repo}", read_only_tools: ["ping"] },
    });
    const agent = new OmpAgent(cfg);
    await withFakeOmpOnPath(d, async () => {
      await agent.run({
        prompt: "x",
        repoDir: d,
        timeoutS: 60,
        tools: ["read", "grep"],
        sandboxMode: "read-only",
        requiredMcpServers: [],
      });
    });

    const args = fs.readFileSync(path.join(d, "args.txt"), "utf-8");
    expect(args).not.toContain("mcpProxy");
    expect(args).toContain("scopedSearch");
    expect(args).not.toContain("chrome_devtools_list_pages");
    expect(args).not.toContain("unreal_mcp_ping");
  });

  it("只读阶段通过 --tools 限制为代码浏览工具（自动过滤 OMP 无效的 ls），支持 --add-dir 与覆盖评审模型", async () => {
    const d = tmpdir();
    const extraDir = tmpdir();
    const script = path.join(d, "args.cjs");
    fs.writeFileSync(script, "require('fs').writeFileSync('args.txt',JSON.stringify(process.argv.slice(2))); console.log('done');");
    writeFakeOmp(d, process.platform === "win32" ? `node "${script}" %*` : `node "${script}" "$@"`);
    const agent = new OmpAgent(makeConfig());
    await withFakeOmpOnPath(d, async () => {
      await agent.run({
        prompt: "x",
        repoDir: d,
        additionalDirs: [extraDir],
        timeoutS: 60,
        tools: ["read", "grep", "find", "ls"],
        model: "custom/reviewer-model",
      });
    });

    const args: string[] = JSON.parse(fs.readFileSync(path.join(d, "args.txt"), "utf-8"));
    expect(args).toContain("--tools");
    const toolsList = args[args.indexOf("--tools") + 1].split(",");
    expect(toolsList).toContain("read");
    expect(toolsList).toContain("grep");
    expect(toolsList).toContain("find");
    expect(toolsList).not.toContain("ls");
    expect(args[args.indexOf("--add-dir") + 1]).toBe(extraDir);
    expect(args[args.indexOf("--model") + 1]).toBe("custom/reviewer-model");
  });

  it("超时杀进程树并抛 AgentRuntimeError", async () => {
    const d = tmpdir();
    writeFakeOmp(d, 'node -e "setTimeout(()=>{},120000)"');
    const agent = new OmpAgent(makeConfig());
    const t0 = Date.now();
    await withFakeOmpOnPath(d, async () => {
      await expect(agent.run({ prompt: "x", repoDir: d, timeoutS: 2 })).rejects.toBeInstanceOf(AgentRuntimeError);
    });
    expect(Date.now() - t0).toBeLessThan(20000);
  });

  it("人工取消抛 AgentCancelledError", async () => {
    const d = tmpdir();
    writeFakeOmp(d, 'node -e "setTimeout(()=>{},120000)"');
    const agent = new OmpAgent(makeConfig());
    const evt = new CancelEvent();
    // Real subprocess cancellation relies on the live watchdog timer polling CancelEvent.
    setTimeout(() => evt.set(), 300);
    const t0 = Date.now();
    await withFakeOmpOnPath(d, async () => {
      await expect(
        agent.run({ prompt: "x", repoDir: d, timeoutS: 60, cancelEvent: evt }),
      ).rejects.toBeInstanceOf(AgentCancelledError);
    });
    expect(Date.now() - t0).toBeLessThan(20000);
  });

  it("未取消时正常完成", async () => {
    const d = tmpdir();
    writeFakeOmp(d, "node -e \"console.log('done')\"");
    const agent = new OmpAgent(makeConfig());
    await withFakeOmpOnPath(d, async () => {
      const ar = await agent.run({ prompt: "x", repoDir: d, timeoutS: 60 });
      expect(ar.ok).toBe(true);
      expect(ar.summary).toContain("done");
    });
  });

  it("spawn 参数含 OMP 无头标志：默认开启原生 LSP，无工具或 enable_lsp=false 时传 --no-lsp", async () => {
    const d = tmpdir();
    const script = path.join(d, "args.cjs");
    fs.writeFileSync(script, "require('fs').writeFileSync('args.txt',JSON.stringify(process.argv.slice(2))); console.log('done');");
    writeFakeOmp(d, process.platform === "win32" ? `node "${script}" %*` : `node "${script}" "$@"`);
    const agent = new OmpAgent(makeConfig());
    await withFakeOmpOnPath(d, async () => {
      const ar = await agent.run({ prompt: "x", repoDir: d, timeoutS: 60 });
      expect(ar.ok).toBe(true);
    });
    const args: string[] = JSON.parse(fs.readFileSync(path.join(d, "args.txt"), "utf-8"));
    expect(args).toContain("--print");
    expect(args[args.indexOf("--mode") + 1]).toBe("json");
    expect(args).toContain("--no-session");
    expect(args).toContain("--no-title");
    expect(args).not.toContain("--no-lsp");
    expect(args).toContain("--no-pty");
    expect(args).toContain("--no-extensions");
    expect(args[args.indexOf("--approval-mode") + 1]).toBe("yolo");

    const noLspCfg = makeConfig();
    noLspCfg.omp.enable_lsp = false;
    await withFakeOmpOnPath(d, async () => {
      await new OmpAgent(noLspCfg).run({ prompt: "x", repoDir: d, timeoutS: 60 });
    });
    const noLspArgs: string[] = JSON.parse(fs.readFileSync(path.join(d, "args.txt"), "utf-8"));
    expect(noLspArgs).toContain("--no-lsp");
  });

  it("只读调查开启 scout 子代理时把 task 加入 --tools，并通过 overlay 禁用全部写权限子代理", async () => {
    const d = tmpdir();
    const script = path.join(d, "capture.cjs");
    fs.writeFileSync(script, `
      const fs = require("fs");
      const args = process.argv.slice(2);
      fs.writeFileSync("args.txt", JSON.stringify(args));
      const idx = args.indexOf("--config");
      if (idx >= 0) fs.writeFileSync("overlay.yml", fs.readFileSync(args[idx + 1], "utf8"));
      console.log("done");
    `);
    writeFakeOmp(d, process.platform === "win32" ? `node "${script}" %*` : `node "${script}" "$@"`);
    await withFakeOmpOnPath(d, async () => {
      await new OmpAgent(makeConfig()).run({
        prompt: "x", repoDir: d, timeoutS: 60,
        tools: ["read", "grep", "find", "lsp"],
        sandboxMode: "read-only",
        enableReadOnlySubagents: true,
      });
    });
    const args: string[] = JSON.parse(fs.readFileSync(path.join(d, "args.txt"), "utf-8"));
    const toolsList = args[args.indexOf("--tools") + 1].split(",");
    expect(toolsList).toContain("lsp");
    expect(toolsList).toContain("task");
    const overlay = yaml.load(fs.readFileSync(path.join(d, "overlay.yml"), "utf-8")) as {
      task?: { disabledAgents?: string[]; maxRecursionDepth?: number };
      async?: { enabled?: boolean };
    };
    expect(overlay.task?.disabledAgents).toEqual(["task", "sonic", "reviewer", "security-reviewer"]);
    expect(overlay.task?.maxRecursionDepth).toBe(1);
    expect(overlay.async?.enabled).toBe(false);
  });

  it("提供 sessionDir 时采集 session_id 并支持 --resume；续跑无输出失败时自动回退全新会话", async () => {
    const d = tmpdir();
    const sessDir = path.join(d, "sessions");
    const script = path.join(d, "sess.cjs");
    fs.writeFileSync(script, `
      const fs = require("fs");
      const args = process.argv.slice(2);
      const runs = fs.existsSync("runs.json") ? JSON.parse(fs.readFileSync("runs.json", "utf8")) : [];
      runs.push(args);
      fs.writeFileSync("runs.json", JSON.stringify(runs));
      if (args.includes("--resume") && args[args.indexOf("--resume") + 1] === "broken-sid") {
        console.error("corrupt session");
        process.exit(1);
      }
      console.log(JSON.stringify({ type: "session", id: "sess-12345" }));
      console.log(JSON.stringify({ type: "agent_end", messages: [{ role: "assistant", content: [{ type: "text", text: "ok" }] }] }));
    `);
    writeFakeOmp(d, process.platform === "win32" ? `node "${script}" %*` : `node "${script}" "$@"`);
    const agent = new OmpAgent(makeConfig());
    await withFakeOmpOnPath(d, async () => {
      const first = await agent.run({ prompt: "x", repoDir: d, timeoutS: 60, sessionDir: sessDir });
      expect(first.ok).toBe(true);
      expect(first.session_id).toBe("sess-12345");

      const recovered = await agent.run({ prompt: "y", repoDir: d, timeoutS: 60, sessionDir: sessDir, resumeSessionId: "broken-sid" });
      expect(recovered.ok).toBe(true);
      expect(recovered.session_id).toBe("sess-12345");
    });
    const runs: string[][] = JSON.parse(fs.readFileSync(path.join(d, "runs.json"), "utf-8"));
    expect(runs).toHaveLength(3);
    expect(runs[0]).toContain("--session-dir");
    expect(runs[0]).not.toContain("--no-session");
    expect(runs[1]).toContain("--resume");
    expect(runs[1][runs[1].indexOf("--resume") + 1]).toBe("broken-sid");
    expect(runs[2]).not.toContain("--resume");
  });
  it("团队共享 skill 目录：仓库下存在 .agents/skills / .agent/skills 时通过 --config overlay 注入 skills.customDirectories", async () => {
    const d = tmpdir();
    fs.mkdirSync(path.join(d, ".agents", "skills", "team-skill"), { recursive: true });
    fs.mkdirSync(path.join(d, ".agent", "skills"), { recursive: true });
    const script = path.join(d, "capture.cjs");
    fs.writeFileSync(script, `
      const fs = require("fs");
      const args = process.argv.slice(2);
      fs.writeFileSync("args.txt", JSON.stringify(args));
      const idx = args.indexOf("--config");
      if (idx >= 0) fs.writeFileSync("overlay.yml", fs.readFileSync(args[idx + 1], "utf8"));
      console.log("done");
    `);
    writeFakeOmp(d, process.platform === "win32" ? `node "${script}" %*` : `node "${script}" "$@"`);
    const agent = new OmpAgent(makeConfig());
    await withFakeOmpOnPath(d, async () => {
      await agent.run({ prompt: "x", repoDir: d, timeoutS: 60 });
    });
    const args: string[] = JSON.parse(fs.readFileSync(path.join(d, "args.txt"), "utf-8"));
    expect(args).not.toContain("--skill");
    expect(args).toContain("--config");
    const overlay = yaml.load(fs.readFileSync(path.join(d, "overlay.yml"), "utf-8")) as { skills?: { customDirectories?: string[] } };
    expect(overlay.skills?.customDirectories).toEqual([
      path.join(d, ".agents", "skills"),
      path.join(d, ".agent", "skills"),
    ]);
  });

  it("仓库下没有 .agent(s) 目录时不传 --config（保持现状，不报错）", async () => {
    const d = tmpdir();
    const script = path.join(d, "args.cjs");
    fs.writeFileSync(script, "require('fs').writeFileSync('args.txt',JSON.stringify(process.argv.slice(2))); console.log('done');");
    writeFakeOmp(d, process.platform === "win32" ? `node "${script}" %*` : `node "${script}" "$@"`);
    const agent = new OmpAgent(makeConfig());
    await withFakeOmpOnPath(d, async () => {
      await agent.run({ prompt: "x", repoDir: d, timeoutS: 60 });
    });
    const args: string[] = JSON.parse(fs.readFileSync(path.join(d, "args.txt"), "utf-8"));
    expect(args).not.toContain("--skill");
    expect(args).not.toContain("--config");
  });

  it("omp.skill_dirs 配置覆盖默认目录（含绝对路径；存在的默认目录通过 overlay 禁用自动发现而被排除）", async () => {
    const d = tmpdir();
    const custom = tmpdir();
    fs.mkdirSync(custom, { recursive: true });
    fs.mkdirSync(path.join(d, ".agents", "skills"), { recursive: true });
    fs.mkdirSync(path.join(d, ".agent", "skills"), { recursive: true });
    const cfg = makeConfig();
    cfg.omp.skill_dirs = [custom, ".agents/skills"];
    const script = path.join(d, "capture.cjs");
    fs.writeFileSync(script, `
      const fs = require("fs");
      const args = process.argv.slice(2);
      const idx = args.indexOf("--config");
      if (idx >= 0) fs.writeFileSync("overlay.yml", fs.readFileSync(args[idx + 1], "utf8"));
      console.log("done");
    `);
    writeFakeOmp(d, process.platform === "win32" ? `node "${script}" %*` : `node "${script}" "$@"`);
    const agent = new OmpAgent(cfg);
    await withFakeOmpOnPath(d, async () => {
      await agent.run({ prompt: "x", repoDir: d, timeoutS: 60 });
    });
    const overlay = yaml.load(fs.readFileSync(path.join(d, "overlay.yml"), "utf-8")) as {
      skills?: { customDirectories?: string[]; enableAgentsProject?: boolean; enablePiProject?: boolean };
    };
    expect(overlay.skills?.enableAgentsProject).toBe(false);
    expect(overlay.skills?.enablePiProject).toBe(false);
    expect(overlay.skills?.customDirectories).toEqual([custom, path.join(d, ".agents", "skills")]);
  });

  it("多行 prompt 不被 cmd 拆成碎片（Windows 用 @file 传引用）", async () => {
    const d = tmpdir();
    if (process.platform === "win32") {
      writeFakeOmp(d, "echo %* > args.txt & node -e \"console.log('done')\"");
    } else {
      writeFakeOmp(d, "echo \"$@\" > args.txt; node -e \"console.log('done')\"");
    }
    const agent = new OmpAgent(makeConfig());
    const prompt =
      "你是自动修复 Tapd Bug 的编码 Agent。请修复下面的 Bug。\n\n# Bug 信息\n标题: 测试标题\n描述: 测试描述内容\n";
    await withFakeOmpOnPath(d, async () => {
      const ar = await agent.run({ prompt, repoDir: d, timeoutS: 60 });
      expect(ar.ok).toBe(true);
    });
    const args = fs.readFileSync(path.join(d, "args.txt"), "utf-8");
    expect(args).toContain("--print");
    expect(args).toContain("--mode");
    if (process.platform === "win32") {
      expect(args).not.toContain("请修复下面的");
      expect(args).not.toContain("Bug 信息");
      expect(args).toMatch(/@[A-Za-z]:[\\/][^\s]*prompt\.md/);
    } else {
      expect(args).toContain("# Bug 信息");
      expect(args).toContain("请修复下面的");
    }
  });

  it("spawn 必须 stdio ignore stdin（否则非 TTY stdin 未关闭会让 omp 一直等待 EOF）", async () => {
    const d = tmpdir();
    const body =
      "node -e \"process.stdin.resume();process.stdin.on('end',()=>{console.log('stdin-eof');process.exit(0)});setTimeout(()=>{console.log('stdin-still-open');process.exit(0)},1500)\"";
    writeFakeOmp(d, body);
    const agent = new OmpAgent(makeConfig());
    await withFakeOmpOnPath(d, async () => {
      const ar = await agent.run({ prompt: "x", repoDir: d, timeoutS: 10 });
      expect(ar.ok).toBe(true);
      expect(ar.summary).toContain("stdin-eof");
      expect(ar.summary).not.toContain("stdin-still-open");
    });
  });

  it("逐行回调 onProgress：文本增量合并上报，工具事件逐条透传", async () => {
    const d = tmpdir();
    const lines = [
      { type: "message_update", message: { content: [{ type: "text", text: "line 0" }] }, assistantMessageEvent: { type: "text_delta", delta: "line 0" } },
      { type: "message_update", message: { content: [{ type: "text", text: "line 1" }] }, assistantMessageEvent: { type: "text_delta", delta: "line 1" } },
      { type: "tool_execution_start", toolName: "Bash", args: { command: "p4 edit a.ts" } },
      { type: "message_update", message: { content: [{ type: "text", text: "line 2" }] }, assistantMessageEvent: { type: "text_delta", delta: "line 2" } },
    ];
    fs.writeFileSync(path.join(d, "lines.json"), lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
    writeFakeOmp(d, "node -e \"require('fs').readFileSync('lines.json','utf8').trim().split(/\\n/).forEach(l=>console.log(l))\"");
    const agent = new OmpAgent(makeConfig());
    const progress: string[] = [];
    await withFakeOmpOnPath(d, async () => {
      const ar = await agent.run({
        prompt: "x",
        repoDir: d,
        timeoutS: 60,
        onProgress: (m) => progress.push(m),
      });
      expect(ar.ok).toBe(true);
    });
    const { tag, text } = splitOmpCallTag(progress);
    expect(tag).toMatch(/^\[omp#[0-9a-z]+-[0-9a-z]{4}\]$/);
    expect(text.filter((line) => line.startsWith("OMP: 已启动子进程"))).toHaveLength(1);
    expect(text.filter((line) => line.startsWith("OMP 首个事件:"))).toEqual([
      expect.stringMatching(/^OMP 首个事件: type=message_update（距调用开始=\d+ms）$/),
    ]);
    expect(text.filter((line) => !isOmpDiagnosticLine(line))).toEqual([
      "OMP: 准备调用模型 (OMP 默认模型)（sandbox=workspace-write，timeout=60s）",
      "Agent: line 0line 1",
      "Agent: Bash p4 edit a.ts",
      "Agent: line 2",
      "OMP: 进程结束（exit=0）",
    ]);
  });

  it("含换行的文本增量立即冲刷（不积压整段输出）", async () => {
    const d = tmpdir();
    const lines = [
      { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "第一行\n" } },
      { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "第二行\n" } },
    ];
    fs.writeFileSync(path.join(d, "lines.json"), lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
    writeFakeOmp(d, "node -e \"require('fs').readFileSync('lines.json','utf8').trim().split(/\\n/).forEach(l=>console.log(l))\"");
    const agent = new OmpAgent(makeConfig());
    const progress: string[] = [];
    await withFakeOmpOnPath(d, async () => {
      await agent.run({ prompt: "x", repoDir: d, timeoutS: 60, onProgress: (m) => progress.push(m) });
    });
    expect(splitOmpCallTag(progress).text.filter((line) => !isOmpDiagnosticLine(line))).toEqual([
      "OMP: 准备调用模型 (OMP 默认模型)（sandbox=workspace-write，timeout=60s）",
      "Agent: 第一行",
      "Agent: 第二行",
      "OMP: 进程结束（exit=0）",
    ]);
  });

  it("每次调用分配独立关联 ID：本次全部进度行同标签、跨调用不串号，且记录 PID 与首个事件 type（不泄漏 prompt/JSON）", async () => {
    const d = tmpdir();
    writeFakeOmpScript(
      d,
      "events.cjs",
      'console.log(JSON.stringify({ type: "session", note: "PROMPT_MARKER_9f3" }));'
      + 'console.log(JSON.stringify({ type: "turn_start" }));',
    );
    const agent = new OmpAgent(makeConfig());
    const runs: Array<{ tag: string; text: string[] }> = [];
    await withFakeOmpOnPath(d, async () => {
      for (const prompt of ["第一次调用", "第二次调用 PROMPT_MARKER_9f3"]) {
        const progress: string[] = [];
        const ar = await agent.run({ prompt, repoDir: d, timeoutS: 60, onProgress: (m) => progress.push(m) });
        expect(ar.ok).toBe(true);
        runs.push(splitOmpCallTag(progress));
      }
    });
    expect(runs[0].tag).toMatch(/^\[omp#[0-9a-z]+-[0-9a-z]{4}\]$/);
    expect(runs[0].tag).not.toBe(runs[1].tag);
    for (const { text } of runs) {
      const spawnLine = text.find((line) => line.startsWith("OMP: 已启动子进程"));
      expect(spawnLine).toBeDefined();
      const pid = /^OMP: 已启动子进程 pid=(\d+)（距调用开始=(\d+)ms/.exec(spawnLine!);
      expect(pid, `PID 行格式不符: ${spawnLine}`).not.toBeNull();
      expect(Number(pid![1])).toBeGreaterThan(0);
      if (process.platform === "win32") {
        expect(spawnLine).toContain("cmd.exe 外壳 PID，非 omp 进程 PID");
      }
      expect(text.filter((line) => line.startsWith("OMP 首个事件:"))).toEqual([
        expect.stringMatching(/^OMP 首个事件: type=session（距调用开始=\d+ms）$/),
      ]);
      const joined = text.join("\n");
      expect(joined).not.toContain("PROMPT_MARKER_9f3");
      expect(joined).not.toContain("{");
    }
  });

  it("并发两个调用的进度交错时按关联 ID 归属，各自的结束行不串号", async () => {
    const slowDir = tmpdir();
    const fastDir = tmpdir();
    writeFakeOmpScript(
      slowDir,
      "slow.cjs",
      'console.log(JSON.stringify({ type: "session" }));'
      + 'setTimeout(() => console.log(JSON.stringify({ type: "turn_start" })), 1000);',
    );
    writeFakeOmpScript(fastDir, "fast.cjs", 'console.log(JSON.stringify({ type: "turn_start" }));');
    const agent = new OmpAgent(makeConfig());
    const progress: string[] = [];
    const origPath = process.env.PATH;
    let fastStart = 0;
    let slow: Promise<AgentResult> | undefined;
    let slowFailure: Error | undefined;
    try {
      process.env.PATH = slowDir + path.delimiter + (origPath ?? "");
      slow = agent.run({ prompt: "slow", repoDir: slowDir, timeoutS: 60, onProgress: (m) => progress.push(m) });
      const waitStart = Date.now();
      // Real child processes interleave over live stdout streams; wait for the slow child's first event.
      while (!progress.some((m) => m.includes("OMP 首个事件"))) {
        if (Date.now() - waitStart > 10000) throw new Error("慢调用未在 10s 内产生首个事件");
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      fastStart = progress.length;
      process.env.PATH = fastDir + path.delimiter + (origPath ?? "");
      const fastResult = await agent.run({ prompt: "fast", repoDir: fastDir, timeoutS: 60, onProgress: (m) => progress.push(m) });
      expect(fastResult.ok).toBe(true);
    } finally {
      process.env.PATH = origPath;
      if (slow) slowFailure = await slow.then(() => undefined, (error: unknown) => (error instanceof Error ? error : new Error(String(error))));
    }
    if (slowFailure) throw slowFailure;
    const slowTag = OMP_CALL_TAG_RE.exec(progress[0])![0].trim();
    const fastTag = OMP_CALL_TAG_RE.exec(progress[fastStart])![0].trim();
    expect(slowTag).not.toBe(fastTag);
    const closes = progress.filter((m) => m.includes("OMP: 进程结束"));
    expect(closes).toHaveLength(2);
    expect(closes.filter((m) => m.includes(slowTag))).toEqual([`${slowTag} OMP: 进程结束（exit=0）`]);
    expect(closes.filter((m) => m.includes(fastTag))).toEqual([`${fastTag} OMP: 进程结束（exit=0）`]);
  }, 20000);
});

// ---------------------------------------------------------------------------
// worker web 合并
// ---------------------------------------------------------------------------
describe("worker web 合并", () => {
  it("列表包含未处理 bug", async () => {
    const w = makeWorker();
    stubMyBugs(w, [makeBug({ id: "1123456780001254287" })]);
    const rows = await w.listBugsForWeb();
    expect(rows.length).toBe(1);
    expect(rows[0].agent_state).toBeUndefined();
    expect(rows[0].has_local).toBe(false);
  });

  it("列表合并本地处理状态", async () => {
    const w = makeWorker();
    const bug = makeBug({ id: "1123456780001254287" });
    stubMyBugs(w, [bug]);
    w.store.upsertJob(bug, { agent_state: "failed" });
    const rows = await w.listBugsForWeb();
    expect(rows[0].agent_state).toBe("failed");
    expect(rows[0].has_local).toBe(true);
  });

  it("列表排除 rejected 状态", async () => {
    const w = makeWorker();
    stubMyBugs(w, [
      makeBug({ id: "1", status: "new" }),
      makeBug({ id: "2", status: "rejected" }),
    ]);
    const rows = await w.listBugsForWeb();
    expect(rows.length).toBe(1);
    expect(rows[0].bug_id).toBe("1");
  });

  it("bug_id 以字符串传输（大整数防丢精度）", async () => {
    const w = makeWorker();
    const big = "1123456780001234007";
    const bug = makeBug({ id: big });
    stubMyBugs(w, [bug]);
    const rows = await w.listBugsForWeb();
    expect(rows[0].bug_id).toBe(big);

    const d1 = await w.bugDetailForWeb(big);
    expect(d1?.bug_id).toBe(big);

    w.store.upsertJob(bug, { agent_state: "in_progress" });
    const d2 = await w.bugDetailForWeb(big);
    expect(d2?.bug_id).toBe(big); // job 字段覆盖后仍为字符串
  });

  it("未处理详情字段齐全", async () => {
    const w = makeWorker();
    const bug = makeBug({ id: "1123456780001254287", description: "锻造引导后轮盘不显示" });
    stubMyBugs(w, [bug]);
    const d = await w.bugDetailForWeb(bug.id);
    expect(d?.description).toBe("锻造引导后轮盘不显示");
    expect(d?.agent_state).toBeUndefined();
    expect(d?.files).toBe("[]");
    expect(d?.events).toEqual([]);
    expect(d?.progress).toEqual([]);
  });

  it("详情可 JSON 序列化：事件行 id / 数值列不带 BigInt（回归：web 详情 500）", async () => {
    const w = makeWorker();
    const bug = makeBug({ id: "1123456780001254287" });
    stubMyBugs(w, [bug]);
    w.store.upsertJob(bug, { agent_state: "in_progress", attempts: 2, changelist: 12345 });
    w.store.addEvent("Agent 开始", "debug", bug.id);
    w.store.addEvent("已生成 changelist", "info", bug.id);

    // 事件行原始 id 是 BigInt（safeIntegers 打开），正是之前崩 JSON.stringify 的来源
    const rawEvents = w.store.listEvents(bug.id, 10);
    expect(typeof rawEvents[0].id).toBe("bigint");

    const d = await w.bugDetailForWeb(bug.id);
    expect(d?.attempts).toBe(2);
    expect(d?.changelist).toBe(12345);
    expect(typeof d?.events[0]?.id).toBe("number");
    expect(typeof d?.progress[0]?.id).toBe("number");
    expect(() => JSON.stringify(d)).not.toThrow();
  });

  it("列表与详情展示 agent/model", async () => {
    const w = makeWorker();
    const bug = makeBug({ id: "1123456780001254287" });
    stubMyBugs(w, [bug]);
    w.store.upsertJob(bug, { agent_state: "in_progress" });
    w.store.updateJob(bug.id, { agent: "omp", model: "claude-sonnet-5" });
    const rows = await w.listBugsForWeb();
    expect(rows[0].agent).toBe("omp");
    expect(rows[0].model).toBe("claude-sonnet-5");
    const d = await w.bugDetailForWeb(bug.id);
    expect(d?.agent).toBe("omp");
    expect(d?.model).toBe("claude-sonnet-5");
  });

  it("未处理 bug 无 agent/model", async () => {
    const w = makeWorker();
    stubMyBugs(w, [makeBug({ id: "1123456780001254287" })]);
    const rows = await w.listBugsForWeb();
    expect(rows[0].agent).toBeUndefined();
    expect(rows[0].model).toBeUndefined();
  });

  it("详情合并 job 事件", async () => {
    const w = makeWorker();
    const bug = makeBug({ id: "1123456780001254287" });
    stubMyBugs(w, [bug]);
    w.store.upsertJob(bug, { agent_state: "in_progress" });
    w.store.addEvent("开始处理", "info", bug.id);
    const d = await w.bugDetailForWeb(bug.id);
    expect(d?.agent_state).toBe("in_progress");
    expect((d?.events as unknown[]).length).toBe(1);
    expect(d?.has_local).toBe(true);
  });

  it("debug 级事件进 progress，系统事件留 events", async () => {
    const w = makeWorker();
    const bug = makeBug({ id: "1123456780001254287" });
    stubMyBugs(w, [bug]);
    w.store.upsertJob(bug, { agent_state: "in_progress" });
    w.store.addEvent("Agent: Grep pattern", "debug", bug.id);
    w.store.addEvent("p4 sync 完成", "info", bug.id);
    const d = await w.bugDetailForWeb(bug.id);
    expect((d?.progress as Array<{ msg: string }>).map((e) => e.msg)).toEqual(["Agent: Grep pattern"]);
    expect((d?.events as Array<{ msg: string }>).map((e) => e.msg)).toEqual(["p4 sync 完成"]);
  });

  it("详情未找到返回 null", async () => {
    const w = makeWorker();
    stubMyBugs(w, []);
    stubTapd(w, new FakeTapd([]));
    expect(await w.bugDetailForWeb("999999")).toBeNull();
  });

  it("不在列表时按 id 直拉详情", async () => {
    const w = makeWorker();
    const bug = makeBug({ id: "1123456780001254287", description: "直接按 id 拉取" });
    stubMyBugs(w, []);
    stubTapd(w, new FakeTapd([bug]));
    const d = await w.bugDetailForWeb(bug.id);
    expect(d?.title).toBe(bug.title);
    expect(d?.agent_state).toBeUndefined();
  });

  it("未处理 bug 跳过会落 skipped 记录", async () => {
    const w = makeWorker();
    const bug = makeBug({ id: "1123456780001254287" });
    stubMyBugs(w, [bug]);
    expect(await w.skipBug(bug.id)).toBe(true);
    const job = w.store.getJob(bug.id);
    expect(job?.agent_state).toBe("skipped");
    // 从可处理队列消失
    expect(await w.fetchActionable()).toEqual([]);
  });

  it("跳过未知 bug 返回 false", async () => {
    const w = makeWorker();
    stubMyBugs(w, []);
    stubTapd(w, new FakeTapd([]));
    expect(await w.skipBug("999999")).toBe(false);
    expect(w.store.getJob("999999")).toBeUndefined();
  });

  it("不在「分配给我」列表时跳过按 id 直拉", async () => {
    const w = makeWorker();
    const bug = makeBug({ id: "1123456780001254287" });
    stubMyBugs(w, []);
    stubTapd(w, new FakeTapd([bug]));
    expect(await w.skipBug(bug.id)).toBe(true);
    expect(w.store.getJob(bug.id)?.agent_state).toBe("skipped");
  });

  it("未处理 bug 重试为幂等成功", async () => {
    const w = makeWorker();
    const bug = makeBug({ id: "1123456780001254287" });
    stubMyBugs(w, [bug]);
    expect(await w.retryBug(bug.id)).toBe(true);
    expect(w.store.getJob(bug.id)).toBeUndefined();
  });

  it("已跳过 bug 可恢复为待处理并清除跳过完成状态", async () => {
    const w = makeWorker();
    const bug = makeBug({ id: "1123456780001254287" });
    stubMyBugs(w, [bug]);
    w.store.upsertJob(bug, {
      agent_state: "skipped",
      failure_reason: "人工跳过",
      finished_at: "2026-08-28 10:00:00",
    });

    expect(await w.retryBug(bug.id)).toBe(true);
    const job = w.store.getJob(bug.id);
    expect(job?.agent_state).toBe("pending");
    expect(job?.failure_reason).toBeNull();
    expect(job?.finished_at).toBeNull();
    expect(w.store.listEvents(bug.id).some((e) => String(e.msg).includes("从跳过恢复"))).toBe(true);
  });

  it("重试未知 bug 返回 false", async () => {
    const w = makeWorker();
    stubMyBugs(w, []);
    stubTapd(w, new FakeTapd([]));
    expect(await w.retryBug("999999")).toBe(false);
  });

  it("已有 failed 记录的 bug 仍可跳过", async () => {
    const w = makeWorker();
    const bug = makeBug({ id: "1123456780001254287" });
    stubMyBugs(w, [bug]);
    w.store.upsertJob(bug, { agent_state: "failed" });
    expect(await w.skipBug(bug.id)).toBe(true);
    expect(w.store.getJob(bug.id)?.agent_state).toBe("skipped");
  });
});

// ---------------------------------------------------------------------------
// 本地任务可见可处理（回归：不在 Tapd「我的」列表的 bug 点重试毫无效果）
// ---------------------------------------------------------------------------
describe("本地任务（Tapd 列表外）可见可处理", () => {
  it("fetchActionable 纳入本地 pending（Tapd 直拉补全描述）", async () => {
    const w = makeWorker([{ name: "r", path: FAKE_REPO_ROOT, verify_cmds: [] }]);
    const bug = makeBug({ id: "1123456780001254287" });
    stubMyBugs(w, []); // Tapd「我的」列表拉不到它
    stubTapd(w, new FakeTapd([bug])); // 但按 id 直拉能拉到
    w.store.upsertJob(bug, { agent_state: "pending" });

    const actionable = await w.fetchActionable();
    expect(actionable.map((b) => b.id)).toEqual([bug.id]);
    expect(actionable[0].description).toBe(bug.description); // 直拉补全了描述
  });

  it("Tapd 直拉也失败时用本地快照入队（不阻断）", async () => {
    const w = makeWorker([{ name: "r", path: FAKE_REPO_ROOT, verify_cmds: [] }]);
    const bug = makeBug({ id: "1123456780001254287" });
    stubMyBugs(w, []);
    stubTapd(w, new FakeTapd([])); // 直拉也失败
    w.store.upsertJob(bug, { agent_state: "pending" });

    const actionable = await w.fetchActionable();
    expect(actionable.map((b) => b.id)).toEqual([bug.id]);
    expect(actionable[0].title).toBe(bug.title); // 快照里有标题
    expect(actionable[0].description).toBe(""); // 描述缺失但仍在队列
  });

  it("快照 tapd_status 已终态（resolved）的本地 pending 不复活", async () => {
    const w = makeWorker([{ name: "r", path: FAKE_REPO_ROOT, verify_cmds: [] }]);
    const bug = makeBug({ id: "1123456780001254287", status: "resolved" });
    stubMyBugs(w, []);
    stubTapd(w, new FakeTapd([bug]));
    w.store.upsertJob(bug, { agent_state: "pending" }); // upsert 落库 tapd_status=resolved

    expect(await w.fetchActionable()).toEqual([]);
  });

  it("回归：Tapd 确认无此单（直拉返回空壳）→ 本地 pending 自动转 skipped，不入队", async () => {
    const w = makeWorker([{ name: "r", path: FAKE_REPO_ROOT, verify_cmds: [] }]);
    const bug = makeBug({ id: "1123456780001254287" });
    stubMyBugs(w, []);
    // REST/MCP 对不存在的单返回「只有 id 的空壳」（无标题无状态）
    stubTapd(w, {
      getBug: async (id: string) => makeBug({ id, title: "", status: "" }),
    } as unknown as FakeTapd);
    w.store.upsertJob(bug, { agent_state: "pending" });

    expect(await w.fetchActionable()).toEqual([]);
    const job = w.store.getJob(bug.id);
    expect(job?.agent_state).toBe("skipped");
    expect(String(job?.failure_reason)).toContain("Tapd 单已不存在");
    const events = w.store.listEvents(bug.id);
    expect(events.some((e) => String(e.msg).includes("自动跳过"))).toBe(true);
  });

  it("回归：直拉抛错（接口波动）→ 保持 pending 用快照入队，不误杀", async () => {
    const w = makeWorker([{ name: "r", path: FAKE_REPO_ROOT, verify_cmds: [] }]);
    const bug = makeBug({ id: "1123456780001254287" });
    stubMyBugs(w, []);
    stubTapd(w, {
      getBug: async () => { throw new Error("tapd 接口波动"); },
    } as unknown as FakeTapd);
    w.store.upsertJob(bug, { agent_state: "pending" });

    const actionable = await w.fetchActionable();
    expect(actionable.map((b) => b.id)).toEqual([bug.id]);
    expect(w.store.getJob(bug.id)?.agent_state).toBe("pending"); // 没被误跳过
  });

  it("回归：列表拉取失败且直拉返回空壳时保持 pending，不误判单据不存在", async () => {
    const w = makeWorker([{ name: "r", path: FAKE_REPO_ROOT, verify_cmds: [] }]);
    const bug = makeBug({ id: "1123456780001254287" });
    stubTapd(w, {
      listBugs: async () => { throw new Error("fetch failed"); },
      getBug: async (id: string) => makeBug({ id, title: "", status: "" }),
    } as unknown as FakeTapd);
    w.store.upsertJob(bug, { agent_state: "pending" });

    const actionable = await w.fetchActionable();
    expect(actionable.map((b) => b.id)).toEqual([bug.id]);
    expect(w.store.getJob(bug.id)?.agent_state).toBe("pending");
  });

  it("列表显示本地有记录但不在 Tapd 列表的 bug（tapd_missing 标记）", async () => {
    const w = makeWorker();
    const bug = makeBug({ id: "1123456780001254287" });
    stubMyBugs(w, []);
    w.store.upsertJob(bug, { agent_state: "failed" });

    const rows = await w.listBugsForWeb();
    expect(rows.length).toBe(1);
    expect(rows[0].bug_id).toBe(bug.id);
    expect(rows[0].agent_state).toBe("failed");
    expect(rows[0].tapd_missing).toBe(true);
    expect(rows[0].title).toBe(bug.title);
  });

  it("retryAllFailed 重置全部失败任务，非失败状态不动", async () => {
    const w = makeWorker();
    const a = makeBug({ id: "1123456780001254287" });
    const b = makeBug({ id: "1123456780001254288" });
    const ok = makeBug({ id: "1123456780001254289" });
    w.store.upsertJob(a, { agent_state: "failed" });
    w.store.upsertJob(b, { agent_state: "failed" });
    w.store.upsertJob(ok, { agent_state: "accepted" });
    w.store.updateJob(a.id, {
      attempts: 2,
      failure_reason: "旧失败原因",
      retry_evidence: dumps([{ attempt: 1, at: "2026-08-11 09:00:00", failure_reason: "x", opened_files: [], agent_summary: "", manual_assets: [] }]),
      admission_score: 88,
      investigation: { root_cause: "旧根因" },
      verification: { verified: true },
      review_findings: { approved: true },
    });

    const n = w.retryAllFailed();
    expect(n).toBe(2);
    expect(JSON.parse(String(w.store.getJob(a.id)?.retry_evidence))[0].failure_reason).toBe("x");
    for (const job of [w.store.getJob(a.id), w.store.getJob(b.id)]) {
      expect(job?.agent_state).toBe("pending");
      expect(job?.attempts).toBe(0);
      expect(job?.failure_reason).toBeNull();
      expect(job?.retry_evidence).toBe(job?.bug_id === a.id
        ? dumps([{ attempt: 1, at: "2026-08-11 09:00:00", failure_reason: "x", opened_files: [], agent_summary: "", manual_assets: [] }])
        : null);
      expect(job?.admission_score).toBeNull();
      expect(job?.investigation).toBe(job?.bug_id === a.id ? JSON.stringify({root_cause: "旧根因"}) : null);
      expect(job?.verification).toBeNull();
      expect(job?.review_findings).toBeNull();
      expect(job?.finished_at).toBeNull();
    }
    expect(w.store.getJob(ok.id)?.agent_state).toBe("accepted");
    // 重置后进入可处理队列
    stubMyBugs(w, []);
    stubTapd(w, new FakeTapd([a, b]));
    expect((await w.fetchActionable()).length).toBe(2);
  });

  it("resyncFromTapd 保留候选/人工结论并按最新 Tapd 列表重建可重试队列", async () => {
    const w = makeWorker();
    const live1 = makeBug({ id: "1123456780001254287" }); // Tapd 上还在
    const live2 = makeBug({ id: "1123456780001254288", status: "resolved" }); // Tapd 终态 → 不同步
    const gone = makeBug({ id: "1123456780001254290" }); // 只有本地有（Tapd 列表外）→ 应被清掉
    stubMyBugs(w, [live1, live2]);
    w.store.upsertJob(live1, { agent_state: "accepted", changelist: 777 }); // 人工结论保留
    w.store.upsertJob(gone, { agent_state: "failed" });
    const attempt = w.store.audit.begin({ bug_id: live1.id, workspace_id: live1.workspace_id, input: live1, metadata: {} });
    const candidate = w.store.audit.candidate(attempt, { diff: "-bad\n+fixed\n", files: ["a.ts"], delivery: "complete", evidence: {} });
    w.store.audit.event(attempt, "finished", { state: "review_pending" });
    w.store.recordFeedback(live1.id, {
      candidate_id: candidate,
      outcome: "accepted_unchanged",
      reason: "人工确认正确",
      human_changed_lines: 0,
      submitted_changelist: 777,
    });
    w.store.addEvent("旧事件", "info", live1.id);
    expect(w.store.jobCount()).toBe(2);

    const r = await w.resyncFromTapd();
    expect(r.cleared).toBe(1);
    expect(r.preserved).toBe(1);
    expect(r.synced).toBe(1); // resolved 的不同步
    expect(w.store.jobCount()).toBe(1);
    const job = w.store.getJob(live1.id);
    expect(job?.agent_state).toBe("accepted");
    expect(job?.changelist).toBe(777);
    expect(w.store.getJob(gone.id)).toBeUndefined(); // Tapd 外的本地残留已清
    // 已接受任务保留终态，不重新进入队列
    const actionable = await w.fetchActionable();
    expect(actionable).toEqual([]);
    // 已保留任务的事件不丢失
    const evs = w.store.listEvents(undefined, 10);
    expect(evs.some((e) => String(e.msg).includes("重新同步"))).toBe(true);
    expect(evs.some((e) => String(e.msg) === "旧事件")).toBe(true);
    expect(w.store.audit.feedback(live1.id)).toHaveLength(1); // 质量标签不是队列缓存，必须长期保留
    expect(w.store.qualityMetrics().candidates.accepted_unchanged).toBe(1);
  });

  it("resyncFromTapd 运行态拒绝（非运行才可用，后端同 UI 一道闸）", async () => {
    const w = makeWorker();
    const bug = makeBug({ id: "1123456780001254287" });
    stubMyBugs(w, [bug]);
    w.store.setControl("running");
    await expect(w.resyncFromTapd()).rejects.toThrow(/运行中不可清除同步/);
    // 记录未被清
    expect(w.store.jobCount()).toBe(0); // 尚未 upsert，仍是 0；改为先建再拒绝验证
    w.store.upsertJob(bug, { agent_state: "accepted" });
    await expect(w.resyncFromTapd()).rejects.toThrow();
    expect(w.store.jobCount()).toBe(1); // 拒绝时不动数据
    // 停止后可用
    w.store.setControl("stopped");
    const r = await w.resyncFromTapd();
    expect(r.synced).toBe(1);
    expect(r.preserved).toBe(1);
    expect(w.store.getJob(bug.id)?.agent_state).toBe("accepted");
  });

  it("停止后当前任务尚未退出时拒绝清除同步，避免删除运行中任务的状态和日志", async () => {
    const w = makeWorker();
    w.store.setControl("stopped");
    w.currentBugId = "1123456780001254287";

    await expect(w.resyncFromTapd()).rejects.toThrow(/仍在停止中/);
  });
});

// ---------------------------------------------------------------------------
// 控制 / 取消
// ---------------------------------------------------------------------------
describe("worker 控制与取消", () => {
  it("start/pause/resume/stop 设置取消态", () => {
    const w = makeWorker();
    w.start();
    expect(w.cancelEvent.cancelled).toBe(false);
    w.pause();
    expect(w.cancelEvent.cancelled).toBe(true);
    expect(w.state).toBe("paused");
    w.resume();
    expect(w.cancelEvent.cancelled).toBe(false);
    expect(w.state).toBe("running");
    w.stop();
    expect(w.cancelEvent.cancelled).toBe(true);
    expect(w.state).toBe("stopped");
  });

  it("进程启动对账：遗留 in_progress 回退为 pending", async () => {
    const w = makeWorker();
    const a = makeBug({ id: "1123456780001254287" });
    const b = makeBug({ id: "1123456780001254288" });
    w.store.upsertJob(a, { agent_state: "in_progress", started_at: "2026-08-11 20:00:00" });
    w.store.upsertJob(b, { agent_state: "in_progress", started_at: "2026-08-11 20:30:00" });
    w.store.upsertJob(makeBug({ id: "1123456780001254289" }), { agent_state: "skipped" });

    (w as unknown as { reconcileStaleInProgress(): void }).reconcileStaleInProgress();

    expect(w.store.getJob(a.id)?.agent_state).toBe("pending");
    expect(w.store.getJob(a.id)?.started_at).toBeNull();
    expect(w.store.getJob(b.id)?.agent_state).toBe("pending");
    // 非 in_progress 的任务不受影响
    expect(w.store.getJob("1123456780001254289")?.agent_state).toBe("skipped");
    const ev = w.store.listEvents(a.id);
    expect(ev.some((e) => String(e.msg).includes("对账"))).toBe(true);
  });

  it("进程启动对账：旧版本因 Agent 超时或工具预算误标的 needs_info 恢复为 pending", () => {
    const w = makeWorker();
    const timedOut = makeBug({ id: "1123456780001254290" });
    const trulyBlocked = makeBug({ id: "1123456780001254291" });
    const limited = makeBug({ id: "1123456780001254292" });
    w.store.upsertJob(timedOut, {
      agent_state: "needs_info",
      failure_reason: "Agent 调用超时(1800s): omp",
      finished_at: "2026-09-03 21:00:00",
    });
    w.store.upsertJob(trulyBlocked, {
      agent_state: "needs_info",
      failure_reason: "只读 Agent 明确无法定位问题",
    });
    w.store.upsertJob(limited, {
      agent_state: "needs_info",
      failure_reason: "Agent 命令调用超过预算 80 次，已停止继续执行",
      finished_at: "2026-09-04 19:09:28",
    });

    (w as unknown as { reconcileStaleInProgress(): void }).reconcileStaleInProgress();

    expect(w.store.getJob(timedOut.id)?.agent_state).toBe("pending");
    expect(w.store.getJob(timedOut.id)?.failure_reason).toBeNull();
    expect(w.store.getJob(trulyBlocked.id)?.agent_state).toBe("needs_info");
    expect(w.store.getJob(limited.id)?.agent_state).toBe("pending");
    expect(w.store.getJob(limited.id)?.failure_reason).toBeNull();
  });

  it("旧 needs_info 判定：只认旧调查出口的固定外壳，绝不命中准入层原因", () => {
    // 三种旧调查出口：无法定位入口 / 人工外壳 + 业务前缀 / 人工外壳 + 基线前缀
    expect(isLegacyInvestigationNeedsInfo("只读 Agent 明确无法定位问题: 无法根据标题、描述及现有代码定位问题")).toBe(true);
    expect(isLegacyInvestigationNeedsInfo("只读 Agent 明确无法定位问题:无法定位相关模块")).toBe(true); // 冒号后空格差异不影响
    expect(isLegacyInvestigationNeedsInfo("只读调查无法在无人工确认的情况下继续（不消耗修复尝试次数）: 业务条件尚未确认: 标记地图ID来自哪个字段？")).toBe(true);
    expect(isLegacyInvestigationNeedsInfo("只读调查无法在无人工确认的情况下继续（不消耗修复尝试次数）: 基线不可确认（代码疑似已包含修复，需人工确认）: 现有代码疑似已包含修复")).toBe(true);
    // 准入层 / 其它 needs_info 原因绝不被迁移
    expect(isLegacyInvestigationNeedsInfo("问题描述过短；缺少复现步骤或可复现信号；缺少预期结果")).toBe(false);
    expect(isLegacyInvestigationNeedsInfo("涉及需人工处理的资源或工具: 协议")).toBe(false);
    expect(isLegacyInvestigationNeedsInfo("Agent 调用超时(1800s): omp")).toBe(false);
    // 不带冒号与正文的同名短语不是旧外壳（旧出口始终是「外壳: 正文」）
    expect(isLegacyInvestigationNeedsInfo("只读 Agent 明确无法定位问题")).toBe(false);
    expect(isLegacyInvestigationNeedsInfo("只读调查无法在无人工确认的情况下继续（不消耗修复尝试次数）: 其它缺口")).toBe(false);
    expect(isLegacyInvestigationNeedsInfo("")).toBe(false);
  });

  it("启动迁移：只恢复旧调查出口误标的 needs_info，不碰准入层与已有产物", () => {
    // 迁移要求 workspace 配置仍有效：这个 case 的 bug 必须落在已配置的工作区上。
    const w = makeWorker([{ name: "r", path: FAKE_REPO_ROOT, verify_cmds: [] }]);
    const bug = (id: string, workspace_id = "111") => makeBug({ id, workspace_id });
    const unlocatable = bug("1123456780001254300");
    const business = bug("1123456780001254301");
    const baseline = bug("1123456780001254302");
    const admission = bug("1123456780001254303");
    const noColonShell = bug("1123456780001254304");
    const withCandidate = bug("1123456780001254305");
    const spentAttempts = bug("1123456780001254306");
    const unknownWorkspace = bug("1123456780001254307", "999");
    const HUMAN_SHELL = "只读调查无法在无人工确认的情况下继续（不消耗修复尝试次数）: ";
    w.store.upsertJob(unlocatable, {
      agent_state: "needs_info",
      failure_reason: "只读 Agent 明确无法定位问题: 无法根据标题、描述及现有代码定位问题",
      finished_at: "2026-09-03 21:00:00",
    });
    w.store.upsertJob(business, {
      agent_state: "needs_info",
      failure_reason: `${HUMAN_SHELL}业务条件尚未确认: 标记地图ID来自哪个配置字段？`,
      finished_at: "2026-09-03 21:00:00",
    });
    w.store.upsertJob(baseline, {
      agent_state: "needs_info",
      failure_reason: `${HUMAN_SHELL}基线不可确认（代码疑似已包含修复，需人工确认）: 当前代码疑似已包含修复`,
      finished_at: "2026-09-03 21:00:00",
    });
    // 准入层 needs_info（描述过短/缺少复现信号）绝不能恢复
    w.store.upsertJob(admission, {
      agent_state: "needs_info",
      failure_reason: "问题描述过短；缺少复现步骤或可复现信号；缺少预期结果",
      finished_at: "2026-09-03 21:00:00",
    });
    // 不带冒号与正文的同名短语不是旧外壳（旧出口始终是「外壳: 正文」）
    w.store.upsertJob(noColonShell, {
      agent_state: "needs_info",
      failure_reason: "只读 Agent 明确无法定位问题",
      finished_at: "2026-09-03 21:00:00",
    });
    // 已有候选产物 / 已消耗过修复尝试的记录不能当没发生过
    w.store.upsertJob(withCandidate, {
      agent_state: "needs_info",
      failure_reason: "只读 Agent 明确无法定位问题: 无法定位相关模块",
      changelist: 822967,
      finished_at: "2026-09-03 21:00:00",
    });
    w.store.upsertJob(spentAttempts, {
      agent_state: "needs_info",
      failure_reason: "只读 Agent 明确无法定位问题: 无法定位相关模块",
      attempts: 1,
      finished_at: "2026-09-03 21:00:00",
    });
    // workspace 已不在配置中的记录原地保留（放回队列也跑不了）
    w.store.upsertJob(unknownWorkspace, {
      agent_state: "needs_info",
      failure_reason: "只读 Agent 明确无法定位问题: 无法定位相关模块",
      finished_at: "2026-09-03 21:00:00",
    });
    // 迁移不得解除 provider 全局冷却
    w.store.setProviderCooldown({ until_ms: Date.now() + 600_000, kind: "quota", reason: "额度", failures: 2 });

    expect(w.recoverLegacyInvestigationNeedsInfo()).toBe(3);
    for (const restored of [unlocatable, business, baseline]) {
      expect(w.store.getJob(restored.id)?.agent_state).toBe("pending");
      expect(w.store.getJob(restored.id)?.failure_reason).toBeNull();
      expect(w.store.getJob(restored.id)?.finished_at).toBeNull();
      // 每个恢复的任务都留一条带原失败原因的审计事件
      const events = w.store.listEvents(restored.id).filter((e) => String(e.msg).includes("原失败原因"));
      expect(events).toHaveLength(1);
      expect(String(events[0].msg)).toContain("只读");
    }
    for (const untouched of [admission, noColonShell, withCandidate, spentAttempts, unknownWorkspace]) {
      expect(w.store.getJob(untouched.id)?.agent_state, untouched.id).toBe("needs_info");
      expect(w.store.getJob(untouched.id)?.failure_reason).not.toBeNull();
    }
    expect(w.store.getJob(withCandidate.id)?.changelist).toBe(822967);
    expect(w.store.activeProviderCooldown()).not.toBeNull(); // 不解除冷却

    // 幂等：再跑一次不会重复恢复，也不会重复记事件
    expect(w.recoverLegacyInvestigationNeedsInfo()).toBe(0);
    expect(w.store.listEvents(unlocatable.id).filter((e) => String(e.msg).includes("原失败原因"))).toHaveLength(1);
  });

  it("启动迁移：单次限流 5 个，后续启动继续迁移剩余任务", () => {
    const w = makeWorker([{ name: "r", path: FAKE_REPO_ROOT, verify_cmds: [] }]);
    for (let i = 0; i < 7; i += 1) {
      const id = `1123456780001259${String(i).padStart(3, "0")}`;
      w.store.upsertJob(makeBug({ id, workspace_id: "111" }), {
        agent_state: "needs_info",
        failure_reason: `只读 Agent 明确无法定位问题: 未找到相关模块（第 ${i} 个）`,
        finished_at: "2026-09-03 21:00:00",
      });
    }
    expect(w.recoverLegacyInvestigationNeedsInfo()).toBe(5);
    expect(w.store.listJobs("needs_info")).toHaveLength(2);
    expect(w.recoverLegacyInvestigationNeedsInfo()).toBe(2); // 下一次启动继续迁移
    expect(w.store.listJobs("needs_info")).toHaveLength(0);
    expect(w.recoverLegacyInvestigationNeedsInfo()).toBe(0);
  });

  it("runLoop 与 runBatch 两条启动路径都会执行旧 needs_info 迁移", async () => {
    const w = makeWorker([{ name: "r", path: FAKE_REPO_ROOT, verify_cmds: [] }]);
    const legacyReason = "只读 Agent 明确无法定位问题: 无法根据标题、描述及现有代码定位问题";
    const loopBug = makeBug({ id: "1123456780001254350", workspace_id: "111" });
    const batchBug = makeBug({ id: "1123456780001254351", workspace_id: "111" });
    w.store.upsertJob(loopBug, { agent_state: "needs_info", failure_reason: legacyReason });
    w.startLoop();
    await w.shutdown();
    expect(w.store.getJob(loopBug.id)?.agent_state).toBe("pending");

    w.store.upsertJob(batchBug, { agent_state: "needs_info", failure_reason: legacyReason });
    expect(await w.runBatch(0)).toBe(0); // 只跑启动迁移，不领取任务
    expect(w.store.getJob(batchBug.id)?.agent_state).toBe("pending");
  });

  it("启动时恢复旧关键词拦截任务，保留已有候选和实际失败原因", () => {
    const w = makeWorker();
    const blocked = makeBug({ id: "1123456780001271798" });
    const candidate = makeBug({ id: "1123456780001271030" });
    const unfinished = makeBug({ id: "1123456780001273338" });
    const reason = "涉及高风险领域，必须人工确认: 协议";
    w.store.upsertJob(blocked, { agent_state: "manual_review", attempts: 0, failure_reason: reason });
    w.store.upsertJob(candidate, { agent_state: "manual_review", attempts: 0, changelist: 822967, failure_reason: reason });
    w.store.upsertJob(unfinished, { agent_state: "manual_review", attempts: 2, failure_reason: "独立代码评审未通过" });
    const reconcile = () => (w as unknown as { reconcileStaleInProgress(): void }).reconcileStaleInProgress();
    reconcile();
    expect(w.store.getJob(blocked.id)?.agent_state).toBe("pending");
    expect(w.store.getJob(blocked.id)?.failure_reason).toBeNull();
    expect(w.store.getJob(candidate.id)?.agent_state).toBe("manual_review");
    expect(w.store.getJob(candidate.id)?.changelist).toBe(822967);
    expect(w.store.getJob(unfinished.id)?.failure_reason).toBe("独立代码评审未通过");
    reconcile();
    expect(w.store.listEvents(blocked.id).filter(e => String(e.msg).includes("已移除关键词")).length).toBe(1);
  });

  it("agent 被取消时 bug 回到 pending，不算失败", async () => {
    const w = makeWorker([{ name: "r", path: FAKE_REPO_ROOT, verify_cmds: [] }]);
    const bug = makeBug({ id: "1123456780001254287" });
    stubMyBugs(w, [bug]);

    let gotCancel: unknown = null;
    vi.spyOn(OmpAgent.prototype, "run").mockImplementation(async function (
      this: unknown,
      opts: { cancelEvent?: CancelEvent },
    ) {
      gotCancel = opts.cancelEvent;
      throw new AgentCancelledError("Agent 调用被人工取消");
    });
    vi.spyOn(P4Client.prototype, "sync").mockResolvedValue("");
    vi.spyOn(P4Client.prototype, "opened").mockResolvedValue([]);

    await w.processBug(bug);

    const job = w.store.getJob(bug.id);
    expect(job?.agent_state).toBe("pending");
    expect(job?.failure_reason).toBeNull();
    expect(gotCancel).toBe(w.cancelEvent); // worker 把取消事件传给 agent
    const events = w.store.listEvents(bug.id);
    expect(events.some((e) => String(e.msg).includes("人工中断"))).toBe(true);
    expect(events.some((e) => String(e.msg).includes("处理失败"))).toBe(false);
  });

  it("P4 扫描被暂停或关闭取消时 bug 回到 pending，不记为失败", async () => {
    const w = makeWorker([{ name: "r", path: FAKE_REPO_ROOT, verify_cmds: [] }]);
    const bug = makeBug({ id: "1123456780001254287" });
    stubMyBugs(w, [bug]);
    vi.spyOn(P4Client.prototype, "opened").mockRejectedValue(new P4CancelledError("人工取消 P4"));

    await w.processBug(bug);

    const job = w.store.getJob(bug.id);
    expect(job?.agent_state).toBe("pending");
    expect(job?.attempts).toBe(0);
    expect(w.store.listEvents(bug.id).some((e) => String(e.msg).includes("人工中断"))).toBe(true);
  });

  it("回归：人工跳过正在处理的 bug，中断后不把 skipped 覆盖回 pending", async () => {
    const w = makeWorker([{ name: "r", path: FAKE_REPO_ROOT, verify_cmds: [] }]);
    const bug = makeBug({ id: "1123456780001254287" });
    stubMyBugs(w, [bug]);
    const oldEvt = w.cancelEvent;

    vi.spyOn(OmpAgent.prototype, "run").mockImplementation(async () => {
      await new Promise((r) => setTimeout(r, 80)); // 模拟在跑
      throw new AgentCancelledError("Agent 调用被人工取消");
    });
    vi.spyOn(P4Client.prototype, "sync").mockResolvedValue("");
    vi.spyOn(P4Client.prototype, "opened").mockResolvedValue([]);

    w.currentBugId = bug.id;
    const processing = w.processBug(bug);
    await new Promise((r) => setTimeout(r, 20)); // 等 processBug 启动
    expect(await w.skipBug(bug.id)).toBe(true);
    await processing;
    w.currentBugId = null;

    // 旧取消令牌被置位（中断了在跑的尝试），worker 换了新令牌（后续 bug 不受影响）
    expect(oldEvt.cancelled).toBe(true);
    expect(w.cancelEvent).not.toBe(oldEvt);
    expect(w.cancelEvent.cancelled).toBe(false);
    // 人工设置的 skipped 保留，不被取消路径覆盖
    expect(w.store.getJob(bug.id)?.agent_state).toBe("skipped");
    const events = w.store.listEvents(bug.id);
    expect(events.some((e) => String(e.msg).includes("保留人工设置的状态"))).toBe(true);
  });

  it("重试正在处理的 bug：中断当前尝试并换新取消令牌", async () => {
    const w = makeWorker([{ name: "r", path: FAKE_REPO_ROOT, verify_cmds: [] }]);
    const bug = makeBug({ id: "1123456780001254287" });
    w.store.upsertJob(bug, { agent_state: "in_progress" });
    w.store.updateJob(bug.id, { attempts: 2, failure_reason: "旧失败" });

    const oldEvt = w.cancelEvent;
    w.currentBugId = bug.id;
    expect(await w.retryBug(bug.id)).toBe(true);
    w.currentBugId = null;

    expect(oldEvt.cancelled).toBe(true);
    expect(w.cancelEvent).not.toBe(oldEvt);
    expect(w.cancelEvent.cancelled).toBe(false);
    const job = w.store.getJob(bug.id);
    expect(job?.agent_state).toBe("pending");
    expect(job?.attempts).toBe(0);
    expect(job?.failure_reason).toBeNull();
    expect(job?.retry_evidence).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// 带证据的自动重试循环
// ---------------------------------------------------------------------------
describe("formatRetryEvidence", () => {
  it("空数组返回空串", () => {
    expect(formatRetryEvidence([])).toBe("");
    expect(formatRetryEvidence(undefined as unknown as never)).toBe("");
  });

  it("把失败证据压缩成提示文本", () => {
    const text = formatRetryEvidence([
      {
        attempt: 2,
        at: "2026-08-11 10:00:00",
        failure_reason: "测试未通过: assertion failed",
        opened_files: ["//depot/a.cpp", "//depot/b.h"],
        agent_summary: "改了登录逻辑",
        manual_assets: ["Assets/ui.prefab"],
      },
    ]);
    expect(text).toContain("第 2 次尝试");
    expect(text).toContain("测试未通过");
    expect(text).toContain("//depot/a.cpp");
    expect(text).toContain("改了登录逻辑");
    expect(text).toContain("Assets/ui.prefab");
    expect(text).toContain("重新开始");
  });

  it("超时重试要求直接收敛，避免再次耗尽整轮预算", () => {
    const text = formatRetryEvidence([{
      attempt: 1,
      at: "2026-09-04 18:11:41",
      failure_reason: "Error: Agent 调用超时(1800s): omp",
      opened_files: [],
      agent_summary: "",
      manual_assets: [],
    }]);
    expect(text).toContain("禁止重新从头做宽泛搜索");
    expect(text).toContain("只有调查通过且进入编码阶段才实施");
    expect(text).toContain("不得把调查中断当成工单缺少信息");
  });
});

describe("worker 两阶段修复协议", () => {
  it("专用 P4 工作区正常完成后只做一次启动基线扫描", async () => {
    const repo: RepoConfig = {
      name: "game", path: "C:\\project", verify_cmds: [], preflight_reconcile: "once",
    };
    const w = makeWorker([repo]);
    const first = makeBug({ id: "1123456780001234007" });
    const second = makeBug({ id: "1123456780001234008" });
    stubTapd(w, { addComment: async () => {} } as unknown as FakeTapd);
    let agentCalls = 0;
    vi.spyOn(OmpAgent.prototype, "run").mockImplementation(async () => {
      agentCalls += 1;
      return agentCalls % 2 === 1
        ? makeInvestigation("project:Source/Foo.cpp")
        : makeResult({ manual_assets: [{ path: "asset", reason: "manual" }], summary: "人工资源" });
    });
    vi.spyOn(P4Client.prototype, "sync").mockResolvedValue("");
    vi.spyOn(P4Client.prototype, "opened").mockResolvedValue([]);
    const preview = vi.spyOn(P4Client.prototype, "reconcilePreview").mockResolvedValue("");

    await w.processBug(first);
    await w.processBug(second);

    // 1 次启动基线 + 每个 Bug 完成后各 1 次改动收集；第二个 Bug 没有重复前置扫描。
    expect(preview).toHaveBeenCalledTimes(3);
    expect(w.store.listEvents(second.id).some((event) =>
      String(event.msg).includes("跳过重复 reconcile 扫描"))).toBe(true);
  });

  it("同一 Bug 可只修改 Git 引擎目录并保留本地分支和 commit", async () => {
    const repo: RepoConfig = {
      name: "game",
      path: "C:\\project",
      verify_cmds: [],
      additional_dirs: [{
        name: "engine",
        path: "C:\\engine",
        vcs: "git",
        base_branch: "branch_0.7.0",
        author: "developer",
        verify_cmds: [],
      }],
    };
    const w = makeWorker([repo]);
    const bug = makeBug();
    stubMyBugs(w, [bug]);
    const comments: string[] = [];
    stubTapd(w, { addComment: async (_id: string, text: string) => { comments.push(text); } } as unknown as FakeTapd);
    const calls: Array<Record<string, unknown>> = [];
    vi.spyOn(OmpAgent.prototype, "run").mockImplementation(async (opts) => {
      calls.push(opts as unknown as Record<string, unknown>);
      return calls.length === 1
        ? makeInvestigation("engine:Engine/Source/Foo.cpp")
        : makeResult({ changed_files: ["engine:Engine/Source/Foo.cpp"], summary: "修复引擎逻辑" });
    });
    const sync = vi.spyOn(P4Client.prototype, "sync").mockResolvedValue("");
    vi.spyOn(P4Client.prototype, "opened").mockResolvedValue([]);
    vi.spyOn(P4Client.prototype, "reconcilePreview").mockResolvedValue("");
    vi.spyOn(GitWorkspace.prototype, "prepareBranch").mockResolvedValue({
      baseBranch: "branch_0.7.0", baseCommit: "base", branch: "branch_0.7.0_developer20260707171730",
    });
    vi.spyOn(GitWorkspace.prototype, "changedFiles").mockResolvedValue(["Engine/Source/Foo.cpp"]);
    vi.spyOn(GitWorkspace.prototype, "diff").mockResolvedValue("--- a/Engine/Source/Foo.cpp\n+++ b/Engine/Source/Foo.cpp\n-old\n+fixed");
    vi.spyOn(GitWorkspace.prototype, "finalize").mockResolvedValue({
      branch: "branch_0.7.0_developer20260707171730",
      commit: "0123456789abcdef",
      files: ["Engine/Source/Foo.cpp"],
    });
    const createPending = vi.spyOn(P4Client.prototype, "createPending");

    await w.processBug(bug);

    expect(calls.every((call) => (call.additionalDirs as string[]).includes("C:\\engine"))).toBe(true);
    expect(sync).not.toHaveBeenCalled();
    expect(createPending).not.toHaveBeenCalled();
    expect(w.store.getJob(bug.id)?.agent_state).toBe("candidate");
    expect(String(w.store.getJob(bug.id)?.files)).toContain("engine:Engine/Source/Foo.cpp");
    expect(comments.join("\n")).toContain("branch_0.7.0_developer20260707171730");
    expect(comments.join("\n")).toContain("0123456789abcdef");
  });

  it("普通 P4 Bug 调查时可读引擎仓库，但不创建 Git 分支且修改阶段不开放 Git 写目录", async () => {
    const repo: RepoConfig = {
      name: "game",
      path: "C:\\project",
      verify_cmds: [],
      additional_dirs: [{
        name: "engine",
        path: "C:\\engine",
        vcs: "git",
        base_branch: "branch_0.7.0",
        author: "developer",
        verify_cmds: [],
      }],
    };
    const w = makeWorker([repo]);
    const bug = makeBug();
    stubMyBugs(w, [bug]);
    stubTapd(w, { addComment: async () => {} } as unknown as FakeTapd);
    const calls: Array<Record<string, unknown>> = [];
    vi.spyOn(OmpAgent.prototype, "run").mockImplementation(async (opts) => {
      calls.push(opts as unknown as Record<string, unknown>);
      return calls.length === 1
        ? makeInvestigation("project:TypeScript/Src/Login.ts")
        : makeResult({ changed_files: ["project:TypeScript/Src/Login.ts"], summary: "修复客户端逻辑" });
    });
    vi.spyOn(P4Client.prototype, "sync").mockResolvedValue("");
    vi.spyOn(P4Client.prototype, "opened")
      .mockResolvedValueOnce([])
      .mockResolvedValue([{ depot: "//depot/TypeScript/Src/Login.ts", action: "edit", changelist: "default", type: "text" }]);
    vi.spyOn(P4Client.prototype, "reconcilePreview").mockResolvedValue("");
    vi.spyOn(P4Client.prototype, "diffUnified").mockResolvedValue(
      "--- a/TypeScript/Src/Login.ts\n+++ b/TypeScript/Src/Login.ts\n-old\n+fixed",
    );
    vi.spyOn(P4Client.prototype, "createPending").mockResolvedValue(4321);
    const prepareBranch = vi.spyOn(GitWorkspace.prototype, "prepareBranch");

    await w.processBug(bug);

    expect(calls[0].additionalDirs).toEqual(["C:\\engine"]);
    expect(calls[1].additionalDirs).toEqual([]);
    expect(prepareBranch).not.toHaveBeenCalled();
    expect(w.store.listEvents(bug.id).some((event) =>
      String(event.msg).includes("不创建 Git 分支"))).toBe(true);
  });

  it("仅把计划修改根的验证命令交给 Agent", () => {
    const repo: RepoConfig = {
      name: "game",
      path: "C:\\project",
      verify_cmds: ["project-test"],
      additional_dirs: [{
        name: "engine",
        path: "C:\\engine",
        vcs: "git",
        base_branch: "main",
        author: "developer",
        verify_cmds: ["engine-test"],
      }],
    };
    const w = makeWorker([repo]);
    const verificationCommands = (w as unknown as {
      verificationCommands: (r: RepoConfig, files?: string[]) => string[];
    }).verificationCommands.bind(w);

    expect(verificationCommands(repo, ["project:TypeScript/Src/Foo.ts"]))
      .toEqual(["[project] project-test"]);
    expect(verificationCommands(repo, ["engine:Engine/Source/Foo.cpp"]))
      .toEqual(["[engine] engine-test"]);
    repo.verify_cmds = [{ command: "npm test -- --run", cwd: "tests", timeout_sec: 90 }];
    expect(verificationCommands(repo, ["project:TypeScript/Src/Foo.ts"])[0])
      .toContain("npm test -- --run (执行目录: tests");
  });

  it("Git 工作区已有改动只进入阻塞，不消耗模型重试", async () => {
    const w = makeWorker([{
      name: "game", path: "C:/project", verify_cmds: [],
      additional_dirs: [{ name: "engine", path: "C:/engine", vcs: "git", base_branch: "main", author: "me", verify_cmds: [] }],
    }]);
    const bug = makeBug();
    vi.spyOn(P4Client.prototype, "opened").mockResolvedValue([]);
    const run = vi.spyOn(OmpAgent.prototype, "run").mockResolvedValue(makeInvestigation("engine:Engine/Foo.cpp"));
    vi.spyOn(GitWorkspace.prototype, "prepareBranch").mockRejectedValue(new GitWorkspaceError("Git 工作区存在未提交改动"));
    await w.processBug(bug);
    expect(run).toHaveBeenCalledOnce();
    expect(w.store.getJob(bug.id)?.agent_state).toBe("blocked_workspace");
    expect(w.store.getJob(bug.id)?.attempts).toBe(0);
  });

  it("验证同时登记预打开文件以外的实际改动，再准确拒绝越界", async () => {
    const w = makeWorker();
    const p4 = new P4Client("C:/project");
    const opened: OpenedFile[] = [{ depot: "//depot/Plan.ts", action: "edit", changelist: "default", type: "text" }];
    const preview = vi.spyOn(p4, "reconcilePreview").mockResolvedValue("//depot/Actual.ts#1 - reconcile to edit");
    const reconcile = vi.spyOn(p4, "reconcile").mockResolvedValue("");
    vi.spyOn(p4, "opened").mockResolvedValue([...opened, { depot: "//depot/Actual.ts", action: "edit", changelist: "default", type: "text" }]);
    const verify = (w as unknown as { verifyCandidate: (...args: unknown[]) => Promise<unknown> }).verifyCandidate.bind(w);
    await expect(verify(p4, { path: "C:/project", verify_cmds: [] }, [], opened,
      ["project:Plan.ts"], ["project:Actual.ts"])).rejects.toThrow("实际修改超出调查阶段计划范围");
    expect(preview).toHaveBeenCalledWith(["./Plan.ts", "./Actual.ts"]);
    expect(reconcile).toHaveBeenCalledOnce();
  });

  it("跨目录修复失败时回滚本次 Git 分支", async () => {
    const repo: RepoConfig = {
      name: "game",
      path: "C:\\project",
      verify_cmds: [],
      additional_dirs: [{
        name: "engine", path: "C:\\engine", vcs: "git",
        base_branch: "main", author: "developer", verify_cmds: [],
      }],
    };
    const w = makeWorker([repo]);
    const bug = makeBug();
    stubMyBugs(w, [bug]);
    stubTapd(w, { addComment: async () => {} } as unknown as FakeTapd);
    vi.spyOn(P4Client.prototype, "sync").mockResolvedValue("");
    vi.spyOn(P4Client.prototype, "opened").mockResolvedValue([]);
    vi.spyOn(P4Client.prototype, "reconcilePreview").mockResolvedValue("");
    vi.spyOn(GitWorkspace.prototype, "prepareBranch").mockResolvedValue({
      baseBranch: "main", baseCommit: "base", branch: "main_developer20260707171730",
    });
    const rollback = vi.spyOn(GitWorkspace.prototype, "rollback").mockResolvedValue();
    vi.spyOn(OmpAgent.prototype, "run")
      .mockResolvedValueOnce(makeInvestigation("engine:Engine/Source/Foo.cpp"))
      .mockResolvedValueOnce(makeResult({ ok: false, log: "agent failed" }));

    await w.processBug(bug);

    expect(rollback).toHaveBeenCalledOnce();
    expect(w.store.getJob(bug.id)?.agent_state).toBe("failed");
  });

  it("启用 MCP 后资源 Bug 可准入，所有 Agent 阶段自动获得 MCP", async () => {
    const w = makeWorker([{ name: "r", path: FAKE_REPO_ROOT, verify_cmds: [] }]);
    w.config.mcp_servers = parseMcpServers({
      prefab_mcp2: {
        command: "python",
        cwd: "C:\\tmp",
        read_only_tools: ["lgui_ping"],
        automates_manual_keywords: ["prefab"],
      },
    });
    const bug = makeBug({
      title: "LGUI prefab 节点显示异常",
      description: "复现步骤：打开界面。预期结果：节点可见。实际结果：节点消失。",
    });
    stubMyBugs(w, [bug]);
    stubTapd(w, { addComment: async () => {}, updateBug: async () => {} } as unknown as FakeTapd);
    const calls: Array<Record<string, unknown>> = [];
    vi.spyOn(OmpAgent.prototype, "run").mockImplementation(async (opts) => {
      calls.push(opts as unknown as Record<string, unknown>);
      return calls.length === 1
        ? makeInvestigation("Content/UI/Test.prefab")
        : makeResult({ changed_files: ["Content/UI/Test.prefab"], summary: "MCP 已修改并回读验证" });
    });
    vi.spyOn(P4Client.prototype, "sync").mockResolvedValue("");
    vi.spyOn(P4Client.prototype, "opened")
      .mockResolvedValueOnce([])
      .mockResolvedValue([{ depot: "//depot/Content/UI/Test.prefab", action: "edit", changelist: "default", type: "binary" }]);
    vi.spyOn(P4Client.prototype, "reconcilePreview").mockResolvedValue("");
    vi.spyOn(P4Client.prototype, "diffUnified").mockResolvedValue("Binary files old and new differ");
    vi.spyOn(P4Client.prototype, "createPending").mockResolvedValue(4321);

    await w.processBug(bug);

    expect(calls.every((call) => !("unrealMcpMode" in call))).toBe(true);
    expect(calls[0].sandboxMode).toBe("read-only");
    expect(calls[1].sandboxMode).toBe("workspace-write");
    expect(calls[0].requiredMcpServers).toEqual(["prefab_mcp2"]);
    expect(calls[1].requiredMcpServers).toEqual(["prefab_mcp2"]);
    expect(w.store.getJob(bug.id)?.agent_state).toBe("candidate");
  });

  it("default changelist 存在无法归属的遗留文件时停止，绝不混入当前 Bug", async () => {
    const w = makeWorker([{ name: "r", path: FAKE_REPO_ROOT, verify_cmds: [] }]);
    const bug = makeBug();
    stubMyBugs(w, [bug]);
    stubTapd(w, { addComment: async () => {}, updateBug: async () => {} } as unknown as FakeTapd);
    const run = vi.spyOn(OmpAgent.prototype, "run");
    vi.spyOn(P4Client.prototype, "opened").mockResolvedValue([
      { depot: "//depot/OtherBug.ts", action: "edit", changelist: "default", type: "text" },
    ]);

    await w.processBug(bug);

    expect(run).not.toHaveBeenCalled();
    expect(w.store.getJob(bug.id)?.agent_state).toBe("blocked_workspace");
    expect(Number(w.store.getJob(bug.id)?.attempts ?? 0)).toBe(0);
    expect(String(w.store.getJob(bug.id)?.failure_reason)).toContain("default changelist 不干净");
  });

  it("存在未 p4 edit 的本地改动时停止，避免 reconcile 后混入当前 Bug", async () => {
    const w = makeWorker([{
      name: "r", path: FAKE_REPO_ROOT, verify_cmds: [], preflight_reconcile: "always",
    }]);
    const bug = makeBug();
    stubMyBugs(w, [bug]);
    stubTapd(w, { addComment: async () => {}, updateBug: async () => {} } as unknown as FakeTapd);
    const run = vi.spyOn(OmpAgent.prototype, "run");
    vi.spyOn(P4Client.prototype, "opened").mockResolvedValue([]);
    vi.spyOn(P4Client.prototype, "reconcilePreview").mockResolvedValue(
      "//depot/OtherBug.ts - edit C:\\tmp\\OtherBug.ts",
    );

    await w.processBug(bug);

    expect(run).not.toHaveBeenCalled();
    expect(w.store.getJob(bug.id)?.agent_state).toBe("blocked_workspace");
    expect(String(w.store.getJob(bug.id)?.failure_reason)).toContain("未登记的本地改动");
  });

  it("先以只读工具调查，再把根因证据交给写入阶段", async () => {
    const w = makeWorker([{ name: "r", path: FAKE_REPO_ROOT, verify_cmds: [] }]);
    const bug = makeBug();
    stubMyBugs(w, [bug]);
    stubTapd(w, { addComment: async () => {}, updateBug: async () => {} } as unknown as FakeTapd);
    const calls: Array<Record<string, unknown>> = [];
    vi.spyOn(OmpAgent.prototype, "run").mockImplementation(async (opts) => {
      calls.push(opts as unknown as Record<string, unknown>);
      if (calls.length === 1) {
        return makeResult({
          raw_output: 'FINAL_RESULT: {"repair_contract":{"acceptance_cases":[{"given":"已进入目标功能","when":"触发工单操作","then":"返回预期结果且不再出现目标异常","source_refs":["evidence:0"]}],"preserved_behaviors":["正常输入继续完成原业务操作"],"domain_facts":[{"concept":"操作状态","meaning":"本次操作的业务结果","source_refs":["evidence:0"]}],"reuse_options":[{"symbol":"目标操作入口","action":"reuse","reason":"沿用原入口及错误处理路径"}],"open_questions":[]},"root_cause":"空引用来自缓存失效","evidence":["[观察] Login.ts:42","[推断] 根因由该观察事实支持"],"reproduction":{"command":"npm test -- login","before":"FAIL"},"planned_files":["Login.ts"],"confidence":0.9,"blocked_reasons":[]}',
        });
      }
      return makeResult({ changed_files: ["Login.ts"], summary: "修复缓存失效" });
    });
    const sync = vi.spyOn(P4Client.prototype, "sync").mockResolvedValue("");
    vi.spyOn(P4Client.prototype, "opened")
      .mockResolvedValueOnce([])
      .mockResolvedValue([
        { depot: "//depot/Login.ts", action: "edit", changelist: "default", type: "text" },
      ]);
    vi.spyOn(P4Client.prototype, "reconcilePreview").mockResolvedValue("");
    vi.spyOn(P4Client.prototype, "diffUnified").mockResolvedValue(
      "--- a/Login.ts\n+++ b/Login.ts\n-old\n+fixed",
    );
    vi.spyOn(P4Client.prototype, "createPending").mockResolvedValue(4321);

    await w.processBug(bug);

    expect(calls).toHaveLength(2);
    expect(calls[0].tools).toEqual(["read", "grep", "find", "lsp"]);
    expect(calls[0].sandboxMode).toBe("read-only");
    expect(sync).toHaveBeenCalledOnce();
    expect(sync).toHaveBeenCalledWith(["./Login.ts"]);
    expect(calls[1].sandboxMode).toBe("workspace-write");
    expect(String(calls[1].prompt)).toContain("空引用来自缓存失效");
    expect(w.store.getJob(bug.id)?.agent_state).toBe("candidate");
  });

  it("调查首轮只有开场白时在同一 Agent 补充一轮并继续修复", async () => {
    const w = makeWorker([{ name: "r", path: FAKE_REPO_ROOT, verify_cmds: [] }]);
    const bug = makeBug();
    stubMyBugs(w, [bug]);
    stubTapd(w, { addComment: async () => {}, updateBug: async () => {} } as unknown as FakeTapd);
    const calls: Array<Record<string, unknown>> = [];
    vi.spyOn(OmpAgent.prototype, "run").mockImplementation(async (opts) => {
      calls.push(opts as unknown as Record<string, unknown>);
      if (calls.length === 1) return makeResult({ raw_output: "我会先阅读相关代码并定位根因。" });
      if (calls.length === 2) return makeInvestigation("Login.ts");
      return makeResult({ changed_files: ["Login.ts"], summary: "修复缓存失效" });
    });
    vi.spyOn(P4Client.prototype, "sync").mockResolvedValue("");
    vi.spyOn(P4Client.prototype, "opened")
      .mockResolvedValueOnce([])
      .mockResolvedValue([{ depot: "//depot/Login.ts", action: "edit", changelist: "default", type: "text" }]);
    vi.spyOn(P4Client.prototype, "reconcilePreview").mockResolvedValue("");
    vi.spyOn(P4Client.prototype, "diffUnified").mockResolvedValue("--- a/Login.ts\n+++ b/Login.ts\n-old\n+fixed");
    vi.spyOn(P4Client.prototype, "createPending").mockResolvedValue(4321);

    await w.processBug(bug);

    expect(calls).toHaveLength(3);
    expect(String(calls[1].prompt)).toContain("上一轮输出未完成");
    expect(String(calls[1].prompt)).toContain("我会先阅读相关代码");
    expect(calls[2].maxCommandExecutions).toBe(Number.POSITIVE_INFINITY);
    expect(w.store.getJob(bug.id)?.agent_state).toBe("candidate");
  });

  it("补查轮使用有限工具预算；补查超时后按已有证据做一次无工具收尾并保留两段轨迹", async () => {
    const w = makeWorker([{ name: "r", path: FAKE_REPO_ROOT, verify_cmds: [] }]);
    w.config.agent_timeout_s = 1800; // fixture 默认 900 会派生 300s；本用例场景是大仓库大 bug 的 1800s 预算
    const bug = makeBug();
    stubTapd(w, { addComment: async () => {} } as unknown as FakeTapd);
    vi.spyOn(P4Client.prototype, "opened").mockResolvedValue([]);
    const run = vi.spyOn(OmpAgent.prototype, "run")
      .mockResolvedValueOnce(makeResult({ raw_output: 'FINAL_RESULT: {"repair_contract":{"acceptance_cases":[{"given":"已进入目标功能","when":"触发工单操作","then":"返回预期结果且不再出现目标异常","source_refs":["evidence:0"]}],"preserved_behaviors":["正常输入继续完成原业务操作"],"domain_facts":[{"concept":"操作状态","meaning":"本次操作的业务结果","source_refs":["evidence:0"]}],"reuse_options":[{"symbol":"目标操作入口","action":"reuse","reason":"沿用原入口及错误处理路径"}],"open_questions":[]},"root_cause":"尚需核对","evidence":["[观察] Map.ts:12"],"planned_files":[],"blocked_reasons":["未读取标记创建调用者"]}' }))
      .mockRejectedValueOnce(new AgentTimeoutError("Agent 调用超时(600s): omp", "MapMarkManager.ts:712 已读取"))
      .mockRejectedValueOnce(new AgentTimeoutError("Agent 调用超时(600s): omp", "收尾也没有产出结论"));
    await w.processBug(bug);
    expect(run.mock.calls[1][0].maxCommandExecutions).toBe(SUPPLEMENTARY_COMMAND_BUDGET);
    expect(run.mock.calls[1][0].timeoutS).toBe(600);
    expect(run.mock.calls[1][0].tools).toContain("grep");
    expect(run.mock.calls[1][0].tools).toContain("find");
    expect(run.mock.calls[2][0].tools).toEqual([]);
    expect(run.mock.calls[2][0].thinkingLevel).toBe("off");
    expect(run.mock.calls[2][0].maxCommandExecutions).toBe(Number.POSITIVE_INFINITY);
    expect(run).toHaveBeenCalledTimes(3);
    const evidence = JSON.parse(String(w.store.getJob(bug.id)?.retry_evidence));
    expect(evidence[0].partial_output).toContain("未读取标记创建调用者");
    expect(evidence[0].partial_output).toContain("MapMarkManager.ts:712 已读取");
    expect(w.store.getJob(bug.id)?.agent_state).toBe("failed");
  });

  it("派生阶段时限契约：按 agent_timeout_s 派生、始终有限且不放大总预算", () => {
    // 表驱动覆盖真实配置边界：900=测试 fixture 默认，1800=config.yaml 生产值，120=总时限很小
    const cases: Array<[number, number]> = [[900, 300], [1800, 600], [120, 120]];
    for (const [agentTimeoutS, expected] of cases) {
      expect(derivedRecoveryTimeoutS(agentTimeoutS), `derived(agent_timeout_s=${agentTimeoutS})`).toBe(expected);
      expect(derivedRecoveryTimeoutS(agentTimeoutS)).toBeLessThanOrEqual(agentTimeoutS); // 派生不放大总预算
      expect(Number.isFinite(derivedRecoveryTimeoutS(agentTimeoutS))).toBe(true);
    }
    expect(mainInvestigationTimeoutS(1800)).toBe(1800); // 主调查直接用总预算，不再硬钳 600
    expect(mainInvestigationTimeoutS(900)).toBe(900);
    // 非法总时长必须在求时限时当场暴露，不能悄悄退化成“无时限”
    for (const invalid of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => derivedRecoveryTimeoutS(invalid), `derived(agent_timeout_s=${String(invalid)})`).toThrow();
    }
  });

  it("调查补充轮仍不完整时自动重试，不误标 needs_info", async () => {
    const w = makeWorker([{ name: "r", path: FAKE_REPO_ROOT, verify_cmds: [] }]);
    w.config.max_attempts = 2;
    const bug = makeBug();
    stubMyBugs(w, [bug]);
    stubTapd(w, { addComment: async () => {}, updateBug: async () => {} } as unknown as FakeTapd);
    const run = vi.spyOn(OmpAgent.prototype, "run")
      .mockResolvedValueOnce(makeResult({ raw_output: "我会先调查。" }))
      .mockResolvedValueOnce(makeResult({ raw_output: "仍在检查代码。" }));
    vi.spyOn(P4Client.prototype, "opened").mockResolvedValue([]);

    await w.processBug(bug);

    expect(run).toHaveBeenCalledTimes(2);
    const job = w.store.getJob(bug.id);
    expect(job?.agent_state).toBe("pending");
    expect(Number(job?.attempts ?? 0)).toBe(1);
    expect(String(job?.failure_reason)).toContain("调查结果缺少 root_cause");
  });

  it("P4 精确同步超时后进入工作区阻塞且不消耗 Bug 重试次数", async () => {
    const w = makeWorker([{ name: "r", path: FAKE_REPO_ROOT, verify_cmds: [] }]);
    w.config.max_attempts = 2;
    const bug = makeBug();
    stubMyBugs(w, [bug]);
    stubTapd(w, { addComment: async () => {}, updateBug: async () => {} } as unknown as FakeTapd);
    const run = vi.spyOn(OmpAgent.prototype, "run").mockResolvedValue(
      makeInvestigation("project:Content/UI/Test.uasset"),
    );
    vi.spyOn(P4Client.prototype, "opened").mockResolvedValue([]);
    const sync = vi.spyOn(P4Client.prototype, "sync").mockRejectedValue(
      new P4SyncTimeoutError("p4 sync ./Content/UI/Test.uasset 超时(600s)"),
    );

    await w.processBug(bug);

    expect(run).toHaveBeenCalledOnce();
    expect(sync).toHaveBeenCalledWith(["./Content/UI/Test.uasset"]);
    expect(w.store.getJob(bug.id)?.agent_state).toBe("blocked_workspace");
    expect(Number(w.store.getJob(bug.id)?.attempts ?? 0)).toBe(0);
    expect(String(w.store.getJob(bug.id)?.failure_reason)).toContain("P4 精确同步超时");
  });

  it("P4 持续断线进入工作区阻塞且不消耗 Bug 重试次数", async () => {
    const w = makeWorker([{ name: "r", path: FAKE_REPO_ROOT, verify_cmds: [] }]);
    w.config.max_attempts = 2;
    const bug = makeBug();
    stubMyBugs(w, [bug]);
    stubTapd(w, { addComment: async () => {}, updateBug: async () => {} } as unknown as FakeTapd);
    const run = vi.spyOn(OmpAgent.prototype, "run");
    vi.spyOn(P4Client.prototype, "opened").mockRejectedValue(
      new P4ConnectionError("p4 opened -c default 失败: Connect to server failed; WSAECONNREFUSED"),
    );

    await w.processBug(bug);

    expect(run).not.toHaveBeenCalled();
    expect(w.store.getJob(bug.id)?.agent_state).toBe("blocked_workspace");
    expect(Number(w.store.getJob(bug.id)?.attempts ?? 0)).toBe(0);
    expect(String(w.store.getJob(bug.id)?.failure_reason)).toContain("P4 服务当前不可用");
  });

  it("OMP 完成调查与修复并记录实际模型", async () => {
    const w = makeWorker([{ name: "r", path: FAKE_REPO_ROOT, verify_cmds: [] }]);
    w.config.omp.provider = { id: "test", model_id: "fix-model" };
    w.config.agent_timeout_s = 1800;
    const bug = makeBug();
    stubMyBugs(w, [bug]);
    stubTapd(w, { addComment: async () => {}, updateBug: async () => {} } as unknown as FakeTapd);
    const calls: Array<Record<string, unknown>> = [];
    vi.spyOn(OmpAgent.prototype, "run").mockImplementation(async (opts) => {
      calls.push(opts as unknown as Record<string, unknown>);
      return calls.length === 1
        ? makeInvestigation("Login.ts")
        : makeResult({ changed_files: ["Login.ts"], summary: "OMP 修复" });
    });
    vi.spyOn(P4Client.prototype, "sync").mockResolvedValue("");
    vi.spyOn(P4Client.prototype, "opened")
      .mockResolvedValueOnce([])
      .mockResolvedValue([{ depot: "//depot/Login.ts", action: "edit", changelist: "default", type: "text" }]);
    vi.spyOn(P4Client.prototype, "reconcilePreview").mockResolvedValue("");
    vi.spyOn(P4Client.prototype, "diffUnified").mockResolvedValue("--- a/Login.ts\n+++ b/Login.ts\n-old\n+fixed");
    vi.spyOn(P4Client.prototype, "createPending").mockResolvedValue(4321);

    await w.processBug(bug);

    expect(calls.map((call) => call.sandboxMode)).toEqual(["read-only", "workspace-write"]);
    expect(calls.map((call) => call.timeoutS)).toEqual([1800, 1800]);
    expect(calls[0].maxCommandExecutions).toBe(Number.POSITIVE_INFINITY);
    expect(calls[0].repeatedCommandLimit).toBe(3);
    expect(calls[0].maxReadOnlyExecutionsBeforeWrite).toBeUndefined();
    expect(calls[0].completionGraceSeconds).toBe(30);
    expect(calls[1].maxCommandExecutions).toBe(Number.POSITIVE_INFINITY);
    expect(calls[1].repeatedCommandLimit).toBe(3);
    expect(calls[1].maxReadOnlyExecutionsBeforeWrite).toBe(Number.POSITIVE_INFINITY);
    expect(calls[1].maxSecondsBeforeWrite).toBe(900);
    expect(w.store.getJob(bug.id)?.agent).toBe("omp");
    expect(w.store.getJob(bug.id)?.model).toBe("test/fix-model");
    expect(w.store.getJob(bug.id)?.agent_state).toBe("candidate");
  });

  it("编码阶段 900 秒未落笔时保留 1800 秒总上限，并只做一次 180 秒定向收尾", async () => {
    const w = makeWorker([{ name: "r", path: FAKE_REPO_ROOT, verify_cmds: [] }]);
    w.config.agent_timeout_s = 1800;
    const bug = makeBug();
    stubTapd(w, { addComment: async () => {}, updateBug: async () => {} } as unknown as FakeTapd);
    const calls: Array<Record<string, unknown>> = [];
    vi.spyOn(OmpAgent.prototype, "run").mockImplementation(async (opts) => {
      calls.push(opts as unknown as Record<string, unknown>);
      if (calls.length === 1) return makeInvestigation("Login.ts");
      if (calls.length === 2) {
        throw new AgentInvestigationLimitError(
          "实施阶段 900s 内仍未产生文件写入，已停止无效停滞",
          "已确认 Login.ts 中空值分支需要修改",
        );
      }
      return makeResult({ changed_files: ["Login.ts"], summary: "定向完成修复" });
    });
    vi.spyOn(P4Client.prototype, "sync").mockResolvedValue("");
    let openedCalls = 0;
    vi.spyOn(P4Client.prototype, "opened").mockImplementation(async () => {
      openedCalls += 1;
      return openedCalls >= 3
        ? [{ depot: "//depot/Login.ts", action: "edit", changelist: "default", type: "text" }]
        : [];
    });
    vi.spyOn(P4Client.prototype, "reconcilePreview").mockResolvedValue("");
    vi.spyOn(P4Client.prototype, "diffUnified").mockResolvedValue("--- a/Login.ts\n+++ b/Login.ts\n-old\n+fixed");
    vi.spyOn(P4Client.prototype, "createPending").mockResolvedValue(4321);

    await w.processBug(bug);

    expect(calls).toHaveLength(3);
    expect(calls[1].timeoutS).toBe(1800);
    expect(calls[1].maxSecondsBeforeWrite).toBe(900);
    expect(calls[2].timeoutS).toBe(180);
    expect(calls[2].maxSecondsBeforeWrite).toBe(90);
    expect(calls[2].maxCommandExecutions).toBe(Number.POSITIVE_INFINITY);
    expect(calls[2].maxReadOnlyExecutionsBeforeWrite).toBe(Number.POSITIVE_INFINITY);
    expect(calls[2].completionGraceSeconds).toBe(30);
    expect(String(calls[2].prompt)).toContain("禁止重新调查整个仓库");
    expect(w.store.getJob(bug.id)?.agent_state).toBe("candidate");
  });

  it.each([false, true])("编码超时保存两段轨迹；工单变化=%s 时检查是否可以沿用调查", async (changed) => {
    const repo = tmpdir();
    fs.writeFileSync(path.join(repo, "Login.ts"), "old");
    const w = makeWorker([{ name: "r", path: repo, verify_cmds: [] }]);
    w.config.max_attempts = 2;
    const bug = makeBug();
    stubTapd(w, { addComment: async () => {}, updateBug: async () => {} } as unknown as FakeTapd);
    vi.spyOn(P4Client.prototype, "opened").mockResolvedValue([]);
    vi.spyOn(P4Client.prototype, "sync").mockResolvedValue("");
    vi.spyOn(P4Client.prototype, "edit").mockResolvedValue("");
    vi.spyOn(P4Client.prototype, "revertUnchanged").mockResolvedValue("");
    vi.spyOn(P4Client.prototype, "reconcilePreview").mockResolvedValue("");
    const calls: Array<{ sandboxMode?: string; prompt: string }> = [];
    const run = vi.spyOn(OmpAgent.prototype, "run").mockImplementation(async (opts) => {
      calls.push(opts);
      if (calls.length === 1) return makeInvestigation("Login.ts");
      if (calls.length === 2) throw new AgentTimeoutError("Agent 调用超时(900s): omp", "读取 Login.ts:42，调用者 Click.ts:20");
      throw new AgentInvestigationLimitError("实施阶段 90s 停滞", "收尾确认空值分支");
    });
    await w.processBug(bug);
    const evidence = JSON.parse(String(w.store.getJob(bug.id)?.retry_evidence));
    expect(evidence[0].partial_output).toContain("Login.ts:42");
    expect(evidence[0].partial_output).toContain("收尾确认空值分支");
    expect(evidence[0].investigation.planned_files).toEqual(["Login.ts"]);
    expect(evidence[0].phase).toBe("implementation");
    calls.length = 0;
    run.mockImplementation(async (opts) => { calls.push(opts); throw new Error("结束测试"); });
    await w.processBug(changed ? { ...bug, description: bug.description + " 新增复现条件" } : bug);
    expect(calls[0].sandboxMode).toBe(changed ? "read-only" : "workspace-write");
    expect(calls[0].prompt).toContain("Login.ts:42");
    expect(calls[0].prompt).toContain("收尾确认空值分支");
  });

  it.each([false, true])("未完成调查保存结构化缺口并只读续查；工单变化=%s", async (changed) => {
    const w = makeWorker([{ name: "r", path: "C:/tmp", verify_cmds: [] }]);
    w.config.max_attempts = 3;
    const bug = makeBug();
    stubTapd(w, { addComment: async () => {} } as unknown as FakeTapd);
    vi.spyOn(P4Client.prototype, "opened").mockResolvedValue([]);
    const incomplete = makeResult({ raw_output: JSON.stringify({
      repair_contract: contractFixture,
      root_cause: "", evidence: ["[观察] Map.ts:40 enterPlacement()"], planned_files: [],
      blocked_reasons: ["未证实边缘点击 OnClick 是否调用 enterPlacement"],
    }) });
    const run = vi.spyOn(OmpAgent.prototype, "run").mockResolvedValue(incomplete);
    await w.processBug(bug);
    const evidence = JSON.parse(String(w.store.getJob(bug.id)?.retry_evidence))[0];
    expect(evidence.investigation_progress.findings).toContain("[观察] Map.ts:40 enterPlacement()");
    // 断点 open_questions 只放业务未决问题/未收敛结论；校验缺项单独留在 investigation.validation_errors，
    // 由继续调查提示的专门小节给出，不混成业务问题。
    expect(evidence.investigation_progress.open_questions.join(" ")).not.toContain("调查证据尚未收敛");
    expect(evidence.investigation.validation_errors.join(" ")).toContain("未证实边缘点击");
    expect(JSON.parse(String(w.store.getJob(bug.id)?.investigation)).ok).toBe(false);
    run.mockClear().mockRejectedValue(new Error("测试结束"));
    await w.processBug(changed ? { ...bug, description: bug.description + " 新入口" } : bug);
    expect(run.mock.calls[0][0].sandboxMode).toBe("read-only");
    expect(run.mock.calls[0][0].tools).toEqual(["read", "grep", "find", "lsp"]);
    expect(run.mock.calls[0][0].prompt.includes("# 继续未完成调查")).toBe(!changed);
    if (!changed) expect(run.mock.calls[0][0].prompt).toContain("未证实边缘点击");
  });

  it("调查和收尾均超时后，重试仍包含原始调查证据", async () => {
    const w = makeWorker([{ name: "r", path: FAKE_REPO_ROOT, verify_cmds: [] }]);
    w.config.max_attempts = 2;
    const bug = makeBug();
    stubTapd(w, { addComment: async () => {} } as unknown as FakeTapd);
    vi.spyOn(P4Client.prototype, "opened").mockResolvedValue([]);
    const run = vi.spyOn(OmpAgent.prototype, "run")
      .mockRejectedValueOnce(new AgentTimeoutError("Agent 调用超时(600s): omp", "Map.ts:12 原始证据"))
      .mockRejectedValueOnce(new AgentTimeoutError("Agent 调用超时(180s): omp", "FINAL_RESULT 未完成"));
    await w.processBug(bug);
    const evidence = JSON.parse(String(w.store.getJob(bug.id)?.retry_evidence));
    expect(evidence[0].failure_reason).toContain("600s");
    expect(evidence[0].failure_reason).toContain("180s");
    expect(evidence[0].partial_output).toContain("Map.ts:12");
    expect(evidence[0].investigation_progress.trace).toContain("Map.ts:12");
    run.mockRejectedValue(new Error("结束测试"));
    await w.processBug(bug);
    expect(run.mock.calls[2][0].prompt).toContain("Map.ts:12 原始证据");
  });

  it("编码达到预算但已有真实 diff 时继续验证并隔离到人工评审，不冒充成功", async () => {
    const w = makeWorker([{ name: "r", path: FAKE_REPO_ROOT, verify_cmds: [] }]);
    w.config.agent_timeout_s = 1800;
    const bug = makeBug();
    stubTapd(w, { addComment: async () => {}, updateBug: async () => {} } as unknown as FakeTapd);
    const calls: Array<Record<string, unknown>> = [];
    vi.spyOn(OmpAgent.prototype, "run").mockImplementation(async (opts) => {
      calls.push(opts as unknown as Record<string, unknown>);
      if (calls.length === 1) return makeInvestigation("Login.ts");
      throw new AgentTimeoutError(
        "Agent 调用超时(1800s): omp",
        'FINAL_RESULT: {"summary":"已修改但未完成收尾","changed_files":["Login.ts"],"manual_assets":[],"blocked_reasons":[]}',
        true,
      );
    });
    vi.spyOn(P4Client.prototype, "sync").mockResolvedValue("");
    vi.spyOn(P4Client.prototype, "revertUnchanged").mockResolvedValue("");
    let openedCalls = 0;
    vi.spyOn(P4Client.prototype, "opened").mockImplementation(async () => {
      openedCalls += 1;
      return openedCalls === 1
        ? []
        : [{ depot: "//depot/Login.ts", action: "edit", changelist: "default", type: "text" }];
    });
    vi.spyOn(P4Client.prototype, "reconcilePreview").mockResolvedValue("");
    vi.spyOn(P4Client.prototype, "diffUnified").mockResolvedValue("--- a/Login.ts\n+++ b/Login.ts\n-old\n+fixed");
    const createPending = vi.spyOn(P4Client.prototype, "createPending").mockResolvedValue(4322);

    await w.processBug(bug);

    expect(calls).toHaveLength(2);
    expect(createPending).toHaveBeenCalledWith(
      expect.stringContaining("未能安全进入自动候选"),
      ["//depot/Login.ts"],
    );
    expect(w.store.getJob(bug.id)?.agent_state).toBe("manual_review");
    expect(String(w.store.getJob(bug.id)?.failure_reason)).toContain("不冒充自动修复成功");
  });

  it.each(["timeout", "limit"])("%s 时 P4 只有预打开文件必须定向恢复，不能当成真实补丁", async (kind) => {
    const repo = tmpdir();
    fs.writeFileSync(path.join(repo, "Login.ts"), "old");
    const w = makeWorker([{ name: "r", path: repo, verify_cmds: [] }]);
    const bug = makeBug();
    stubTapd(w, { addComment: async () => {} } as unknown as FakeTapd);
    const calls: Array<Record<string, unknown>> = [];
    let opened = false;
    let changed = false;
    vi.spyOn(OmpAgent.prototype, "run").mockImplementation(async (opts) => {
      calls.push(opts as unknown as Record<string, unknown>);
      if (calls.length === 1) return makeInvestigation("Login.ts");
      if (calls.length === 2) {
        const ErrorType = kind === "timeout" ? AgentTimeoutError : AgentInvestigationLimitError;
        throw new ErrorType("预算耗尽", "已确认 Login.ts 的空值分支");
      }
      changed = true;
      return makeResult({ changed_files: ["project:Login.ts"], summary: "完成修复" });
    });
    vi.spyOn(P4Client.prototype, "sync").mockResolvedValue("");
    vi.spyOn(P4Client.prototype, "edit").mockImplementation(async () => { opened = true; return ""; });
    const revert = vi.spyOn(P4Client.prototype, "revertUnchanged").mockImplementation(async () => {
      if (!changed) opened = false;
      return "";
    });
    vi.spyOn(P4Client.prototype, "opened").mockImplementation(async () => opened
      ? [{ depot: "//depot/Login.ts", action: "edit", changelist: "default", type: "text" }] : []);
    vi.spyOn(P4Client.prototype, "reconcilePreview").mockImplementation(async () => changed && !opened
      ? "//depot/Login.ts#1 - reconcile to edit" : "");
    vi.spyOn(P4Client.prototype, "reconcile").mockImplementation(async () => { opened = true; return ""; });
    vi.spyOn(P4Client.prototype, "diffUnified").mockImplementation(async () => changed
      ? "--- a/Login.ts\n+++ b/Login.ts\n-old\n+fixed" : "==== //depot/Login.ts#1 - Login.ts ====\n");
    vi.spyOn(P4Client.prototype, "createPending").mockResolvedValue(4321);

    await w.processBug(bug);

    expect(calls).toHaveLength(3);
    expect(String(calls[2].prompt)).toContain("编码阶段已进入强制收尾");
    expect(revert).toHaveBeenCalled();
    expect(w.store.getJob(bug.id)?.agent_state).toBe("candidate");
  });

  it.each([true, false])("超时补丁验证后必须继续独立评审（approved=%s），不因缺失收尾而重做", async (approved) => {
    const repo = tmpdir();
    fs.writeFileSync(path.join(repo, "Login.ts"), "old");
    const w = makeWorker([{ name: "r", path: repo, verify_cmds: ['node -e "process.exit(0)"'] }]);
    w.config.review.enabled = true;
    w.config.max_attempts = 2;
    const bug = makeBug();
    stubTapd(w, { addComment: async () => {} } as unknown as FakeTapd);
    const run = vi.spyOn(OmpAgent.prototype, "run")
      .mockResolvedValueOnce(makeInvestigation("Login.ts"))
      .mockRejectedValueOnce(new AgentTimeoutError("超时", "没有 FINAL_RESULT，但文件已修改", true))
      .mockResolvedValueOnce(makeResult({ raw_output: JSON.stringify({
        approved, requirement_match: approved ? "pass" : "fail", behavioral_evidence: "static_only", reuse_and_lifecycle: "pass", unverified_items: [], note: "已检查", findings: approved ? [] : [{
          severity: "high", title: "仍有回归", file: "Login.ts", line: 1,
          evidence: "空值路径未保护", required_change: "修复空值路径",
        }],
      }) }));
    vi.spyOn(P4Client.prototype, "sync").mockResolvedValue("");
    vi.spyOn(P4Client.prototype, "edit").mockResolvedValue("");
    vi.spyOn(P4Client.prototype, "opened").mockResolvedValueOnce([])
      .mockResolvedValue([{ depot: "//depot/Login.ts", action: "edit", changelist: "default", type: "text" }]);
    vi.spyOn(P4Client.prototype, "revertUnchanged").mockResolvedValue("");
    vi.spyOn(P4Client.prototype, "reconcilePreview").mockResolvedValue("");
    vi.spyOn(P4Client.prototype, "diffUnified").mockResolvedValue("--- a/Login.ts\n+++ b/Login.ts\n-old\n+fixed");
    const createPending = vi.spyOn(P4Client.prototype, "createPending").mockResolvedValue(4321);

    await w.processBug(bug);

    expect(run).toHaveBeenCalledTimes(3);
    expect(w.store.getJob(bug.id)?.agent_state).toBe(approved ? "review_pending" : "pending");
    if (approved) expect(createPending).toHaveBeenCalledOnce();
    else expect(createPending).not.toHaveBeenCalled();
  });

  it("诊断链接只选择 Chrome MCP，但不把它作为强制健康门禁", async () => {
    const repoDir = tmpdir();
    fs.writeFileSync(path.join(repoDir, "Login.ts"), "export const login = true;\n");
    const w = makeWorker([{ name: "r", path: repoDir, verify_cmds: [] }]);
    w.config.max_attempts = 2;
    const bug = makeBug({
      description: "Crash 详情 https://crashsight.qq.com/crash-reporting/crashes/app/issue/report?pid=10",
    });
    stubTapd(w, { addComment: async () => {}, updateBug: async () => {} } as unknown as FakeTapd);
    const calls: Array<Record<string, unknown>> = [];
    vi.spyOn(OmpAgent.prototype, "run").mockImplementation(async (opts) => {
      calls.push(opts as unknown as Record<string, unknown>);
      return calls.length === 1
        ? makeInvestigation("project:Login.ts")
        : makeResult({ manual_assets: [{ path: "Login.ts", reason: "测试结束" }] });
    });
    vi.spyOn(P4Client.prototype, "sync").mockResolvedValue("");
    vi.spyOn(P4Client.prototype, "edit").mockResolvedValue("");
    vi.spyOn(P4Client.prototype, "revertUnchanged").mockResolvedValue("");
    vi.spyOn(P4Client.prototype, "opened").mockResolvedValue([]);
    vi.spyOn(P4Client.prototype, "reconcilePreview").mockResolvedValue("");

    await w.processBug(bug);

    expect(calls).toHaveLength(2);
    expect(calls[0].mcpServers).toEqual(["chrome_devtools"]);
    expect(calls[0].requiredMcpServers).toEqual([]);
    expect(w.store.getJob(bug.id)?.agent_state).toBe("manual_only");
  });

  it("Agent 超时后强制收敛，仍失败则自动重试而不是 needs_info", async () => {
    const w = makeWorker([{ name: "r", path: FAKE_REPO_ROOT, verify_cmds: [] }]);
    w.config.max_attempts = 2;
    const bug = makeBug();
    stubTapd(w, { addComment: async () => {}, updateBug: async () => {} } as unknown as FakeTapd);
    vi.spyOn(OmpAgent.prototype, "run").mockRejectedValue(
      new AgentTimeoutError("Agent 调用超时(600s): omp"),
    );
    vi.spyOn(P4Client.prototype, "opened").mockResolvedValue([]);

    await w.processBug(bug);

    expect(w.store.getJob(bug.id)?.agent_state).toBe("pending");
    expect(Number(w.store.getJob(bug.id)?.attempts ?? 0)).toBe(1);
    expect(String(w.store.getJob(bug.id)?.failure_reason)).toContain("超时");
  });

  it("调查达到工具预算后用已有轨迹强制收敛，不误标 needs_info", async () => {
    const w = makeWorker([{ name: "r", path: FAKE_REPO_ROOT, verify_cmds: [] }]);
    const bug = makeBug();
    stubTapd(w, { addComment: async () => {}, updateBug: async () => {} } as unknown as FakeTapd);
    const calls: Array<Record<string, unknown>> = [];
    vi.spyOn(OmpAgent.prototype, "run").mockImplementation(async (opts) => {
      calls.push(opts as unknown as Record<string, unknown>);
      if (calls.length === 1) {
        throw new AgentInvestigationLimitError(
          "Agent 命令调用超过预算 48 次，已停止继续执行",
          "已定位 MapMarkChooseView.ts 与 UIExtendToggle Hover 配置",
        );
      }
      if (calls.length === 2) return makeInvestigation("project:MapMarkChooseView.ts");
      return makeResult({ changed_files: ["project:MapMarkChooseView.ts"], summary: "修复 Hover 状态" });
    });
    vi.spyOn(P4Client.prototype, "sync").mockResolvedValue("");
    vi.spyOn(P4Client.prototype, "opened")
      .mockResolvedValueOnce([])
      .mockResolvedValue([{ depot: "//depot/MapMarkChooseView.ts", action: "edit", changelist: "default", type: "text" }]);
    vi.spyOn(P4Client.prototype, "reconcilePreview").mockResolvedValue("");
    vi.spyOn(P4Client.prototype, "diffUnified").mockResolvedValue("--- a/MapMarkChooseView.ts\n+++ b/MapMarkChooseView.ts\n-old\n+fixed");
    vi.spyOn(P4Client.prototype, "createPending").mockResolvedValue(4321);

    await w.processBug(bug);

    expect(calls).toHaveLength(3);
    expect(String(calls[1].prompt)).toContain("调查阶段已到收敛点");
    expect(calls[1].tools).toEqual([]);
    expect(calls[1].thinkingLevel).toBe("off");
    expect(String(calls[1].prompt)).toContain("MapMarkChooseView.ts");
    expect(w.store.getJob(bug.id)?.agent_state).toBe("candidate");
  });

  it("混合轨迹里的完整 FINAL_RESULT 不得直接触发实施，必须经无工具收尾重新产出", async () => {
    const w = makeWorker([{ name: "r", path: FAKE_REPO_ROOT, verify_cmds: [] }]);
    w.config.agent_timeout_s = 1800; // fixture 默认 900 会派生 300s；本用例场景是大仓库大 bug 的 1800s 预算
    const bug = makeBug();
    stubMyBugs(w, [bug]);
    stubTapd(w, { addComment: async () => {}, updateBug: async () => {} } as unknown as FakeTapd);
    const calls: Array<Record<string, unknown>> = [];
    vi.spyOn(OmpAgent.prototype, "run").mockImplementation(async (opts) => {
      calls.push(opts as unknown as Record<string, unknown>);
      if (calls.length === 1) {
        // 轨迹里混进了工具回显/工单文本形式的一段“完整合格” FINAL_RESULT，不得被直接采纳。
        throw new AgentTimeoutError(
          "Agent 调用超时(1800s): omp",
          `工具 bash: cat report.md\n${makeInvestigation("project:Leaked.ts").raw_output}`,
        );
      }
      if (calls.length === 2) return makeInvestigation("project:Login.ts");
      return makeResult({ changed_files: ["project:Login.ts"], summary: "按收尾结论完成修复" });
    });
    vi.spyOn(P4Client.prototype, "sync").mockResolvedValue("");
    vi.spyOn(P4Client.prototype, "opened")
      .mockResolvedValueOnce([])
      .mockResolvedValue([{ depot: "//depot/Login.ts", action: "edit", changelist: "default", type: "text" }]);
    vi.spyOn(P4Client.prototype, "reconcilePreview").mockResolvedValue("");
    vi.spyOn(P4Client.prototype, "diffUnified").mockResolvedValue("--- a/Login.ts\n+++ b/Login.ts\n-old\n+fixed");
    vi.spyOn(P4Client.prototype, "createPending").mockResolvedValue(4321);

    await w.processBug(bug);

    expect(calls).toHaveLength(3);
    expect(calls[1].tools).toEqual([]);
    expect(calls[1].thinkingLevel).toBe("off");
    expect(calls[1].timeoutS).toBe(600); // 见本用例首行显式 agent_timeout_s=1800 → 派生 600s
    expect(calls[2].sandboxMode).toBe("workspace-write");
    expect(String(calls[2].prompt)).toContain("Login.ts");
    expect(String(calls[2].prompt)).not.toContain("Leaked.ts");
    expect(w.store.getJob(bug.id)?.agent_state).toBe("candidate");
  });

  it("主超时→收尾不完整→补查超时→第二次收尾有效：四轮预算明确且不落回历史故障", async () => {
    const w = makeWorker([{ name: "r", path: FAKE_REPO_ROOT, verify_cmds: [] }]);
    w.config.agent_timeout_s = 1800;
    const bug = makeBug();
    stubMyBugs(w, [bug]);
    stubTapd(w, { addComment: async () => {}, updateBug: async () => {} } as unknown as FakeTapd);
    const calls: Array<Record<string, unknown>> = [];
    vi.spyOn(OmpAgent.prototype, "run").mockImplementation(async (opts) => {
      calls.push(opts as unknown as Record<string, unknown>);
      if (calls.length === 1) {
        throw new AgentTimeoutError("Agent 调用超时(1800s): omp", '工具 read: {"path":"MapMarkManager.ts"}');
      }
      if (calls.length === 2) {
        return makeResult({ raw_output: 'FINAL_RESULT: {"repair_contract":null,"root_cause":"未确认","evidence":["[观察] MapMarkManager.ts:712"],"planned_files":[],"blocked_reasons":["未读取标记创建调用者"]}' });
      }
      if (calls.length === 3) {
        throw new AgentTimeoutError("Agent 调用超时(600s): omp", "工具 read: MapMarkChooseView.ts:88");
      }
      if (calls.length === 4) return makeInvestigation("project:MapMarkChooseView.ts");
      return makeResult({ changed_files: ["project:MapMarkChooseView.ts"], summary: "修复 Hover 状态" });
    });
    vi.spyOn(P4Client.prototype, "sync").mockResolvedValue("");
    vi.spyOn(P4Client.prototype, "opened")
      .mockResolvedValueOnce([])
      .mockResolvedValue([{ depot: "//depot/MapMarkChooseView.ts", action: "edit", changelist: "default", type: "text" }]);
    vi.spyOn(P4Client.prototype, "reconcilePreview").mockResolvedValue("");
    vi.spyOn(P4Client.prototype, "diffUnified").mockResolvedValue("--- a/MapMarkChooseView.ts\n+++ b/MapMarkChooseView.ts\n-old\n+fixed");
    vi.spyOn(P4Client.prototype, "createPending").mockResolvedValue(4321);

    await w.processBug(bug);

    expect(calls).toHaveLength(5); // 主调查 → 收尾 → 补查 → 收尾 → 实施
    expect(calls[0].timeoutS).toBe(1800);
    expect(calls[0].maxCommandExecutions).toBe(Number.POSITIVE_INFINITY);
    expect(calls[1].timeoutS).toBe(600);
    expect(calls[1].tools).toEqual([]);
    expect(calls[1].thinkingLevel).toBe("off");
    expect(calls[1].mcpServers).toEqual([]);
    expect(calls[1].media).toEqual([]);
    expect(calls[2].timeoutS).toBe(600);
    expect(calls[2].tools).toEqual(["read", "grep", "find", "lsp"]);
    expect(calls[2].maxCommandExecutions).toBe(SUPPLEMENTARY_COMMAND_BUDGET);
    expect(calls[3].timeoutS).toBe(600);
    expect(calls[3].tools).toEqual([]);
    expect(calls[3].thinkingLevel).toBe("off");
    // 第二次收尾必须拿到主搜索轨迹与补查轨迹，不能只剩最后一轮输出
    expect(String(calls[3].prompt)).toContain("主搜索轨迹");
    expect(String(calls[3].prompt)).toContain("MapMarkManager.ts:712");
    expect(String(calls[3].prompt)).toContain("MapMarkChooseView.ts:88");
    expect(String(calls[4].prompt)).toContain("MapMarkChooseView");
    expect(w.store.getJob(bug.id)?.agent_state).toBe("candidate");
  });

  it("收尾输出必须通过具体文件与存在性校验，否则仍进入补查轮", async () => {
    const repo = tmpdir();
    fs.writeFileSync(path.join(repo, "Real.ts"), "export const real = 1;\n");
    const w = makeWorker([{ name: "r", path: repo, verify_cmds: [] }]);
    const bug = makeBug();
    stubMyBugs(w, [bug]);
    stubTapd(w, { addComment: async () => {}, updateBug: async () => {} } as unknown as FakeTapd);
    const calls: Array<Record<string, unknown>> = [];
    vi.spyOn(OmpAgent.prototype, "run").mockImplementation(async (opts) => {
      calls.push(opts as unknown as Record<string, unknown>);
      if (calls.length === 1) {
        throw new AgentTimeoutError("Agent 调用超时(1800s): omp", "工具 read: Foo.ts");
      }
      if (calls.length === 2) return makeInvestigation("project:Missing/Nope.ts"); // 文件不存在且未标注 [新文件]
      if (calls.length === 3) return makeInvestigation("project:Real.ts");
      return makeResult({ changed_files: ["project:Real.ts"], summary: "按补查结论修复" });
    });
    vi.spyOn(P4Client.prototype, "sync").mockResolvedValue("");
    vi.spyOn(P4Client.prototype, "opened")
      .mockResolvedValueOnce([])
      .mockResolvedValue([{ depot: "//depot/Real.ts", action: "edit", changelist: "default", type: "text" }]);
    vi.spyOn(P4Client.prototype, "reconcilePreview").mockResolvedValue("");
    vi.spyOn(P4Client.prototype, "diffUnified").mockResolvedValue("--- a/Real.ts\n+++ b/Real.ts\n-old\n+fixed");
    vi.spyOn(P4Client.prototype, "createPending").mockResolvedValue(4321);
    // repo 里 Real.ts 真实存在 → worker 会走 planned_files 预打开（真实 p4 不可用必须打桩，
    // 否则 edit 抛 P4ConnectionError → 转 blocked_workspace、第 4 次调用不会发生）。
    const edit = vi.spyOn(P4Client.prototype, "edit").mockResolvedValue("");
    // 预打开后 worker 会 revertUnchanged(orchestratorOpenedTargets) 只关闭内容未变的预打开文件；
    // 真实 p4 不可用，未打桩会抛 P4ConnectionError → handleFailure 走 preserve → manual_review。
    const revertUnchanged = vi.spyOn(P4Client.prototype, "revertUnchanged").mockResolvedValue("");

    await w.processBug(bug);

    expect(calls).toHaveLength(4);
    expect(String(calls[2].prompt)).toContain("planned_files 在对应工作区中不存在");
    expect(String(calls[3].prompt)).toContain("Real.ts");
    expect(String(calls[3].prompt)).not.toContain("Nope.ts");
    expect(edit).toHaveBeenCalledTimes(1);
    expect(edit).toHaveBeenCalledWith(["./Real.ts"]); // 只打开已存在且被计划的具体文件
    expect(revertUnchanged).toHaveBeenCalledTimes(1);
    expect(revertUnchanged).toHaveBeenCalledWith(["./Real.ts"]); // 只关闭预打开的目标，不碰其它文件
    const job = w.store.getJob(bug.id);
    expect(job?.agent_state, `failure_reason=${String(job?.failure_reason ?? "")}`).toBe("candidate");
  });

  it("补查被人工取消时不做无工具收尾，保持中断语义", async () => {
    const w = makeWorker([{ name: "r", path: FAKE_REPO_ROOT, verify_cmds: [] }]);
    const bug = makeBug();
    stubMyBugs(w, [bug]);
    stubTapd(w, { addComment: async () => {} } as unknown as FakeTapd);
    vi.spyOn(P4Client.prototype, "opened").mockResolvedValue([]);
    const run = vi.spyOn(OmpAgent.prototype, "run")
      .mockResolvedValueOnce(makeResult({ raw_output: 'FINAL_RESULT: {"repair_contract":null,"root_cause":"未确认","evidence":["[观察] A.ts:1"],"planned_files":[],"blocked_reasons":["未读取调用者"]}' }))
      .mockRejectedValueOnce(new AgentCancelledError("Agent 调用被人工取消: omp"));

    await w.processBug(bug);

    expect(run).toHaveBeenCalledTimes(2);
    expect(w.store.getJob(bug.id)?.agent_state).toBe("pending");
    expect(Number(w.store.getJob(bug.id)?.attempts ?? 0)).toBe(0);
  });

  it("补查遇到基础设施异常时转工作区阻塞且不消耗重试，不额外调用收尾", async () => {
    const w = makeWorker([{ name: "r", path: FAKE_REPO_ROOT, verify_cmds: [] }]);
    w.config.max_attempts = 2;
    const bug = makeBug();
    stubMyBugs(w, [bug]);
    stubTapd(w, { addComment: async () => {} } as unknown as FakeTapd);
    vi.spyOn(P4Client.prototype, "opened").mockResolvedValue([]);
    const run = vi.spyOn(OmpAgent.prototype, "run")
      .mockResolvedValueOnce(makeResult({ raw_output: 'FINAL_RESULT: {"repair_contract":null,"root_cause":"未确认","evidence":["[观察] A.ts:1"],"planned_files":[],"blocked_reasons":["未读取调用者"]}' }))
      .mockRejectedValueOnce(new AgentInfrastructureError("required MCP 预检失败: unreal_mcp: 未启用"));

    await w.processBug(bug);

    expect(run).toHaveBeenCalledTimes(2);
    expect(w.store.getJob(bug.id)?.agent_state).toBe("blocked_workspace");
    expect(Number(w.store.getJob(bug.id)?.attempts ?? 0)).toBe(0);
    expect(String(w.store.getJob(bug.id)?.failure_reason)).toContain("required MCP 预检失败");
  });

  it("只读调查无法定位入口时走定向补查与自动重试，不转 needs_info", async () => {
    const w = makeWorker([{ name: "r", path: FAKE_REPO_ROOT, verify_cmds: [] }]);
    w.config.max_attempts = 2;
    const bug = makeBug();
    stubMyBugs(w, [bug]);
    stubTapd(w, { addComment: async () => {}, updateBug: async () => {} } as unknown as FakeTapd);
    const run = vi.spyOn(OmpAgent.prototype, "run").mockResolvedValue(makeResult({
      raw_output: 'FINAL_RESULT: {"repair_contract":{"acceptance_cases":[{"given":"已进入目标功能","when":"触发工单操作","then":"返回预期结果且不再出现目标异常","source_refs":["evidence:0"]}],"preserved_behaviors":["正常输入继续完成原业务操作"],"domain_facts":[{"concept":"操作状态","meaning":"本次操作的业务结果","source_refs":["evidence:0"]}],"reuse_options":[{"symbol":"目标操作入口","action":"reuse","reason":"沿用原入口及错误处理路径"}],"open_questions":[]},"root_cause":"","evidence":[],"reproduction":{"command":"","before":""},"diagnostic_pages":[],"planned_files":[],"confidence":0,"blocked_reasons":["无法根据标题、描述及现有代码定位问题"]}',
    }));
    vi.spyOn(P4Client.prototype, "opened").mockResolvedValue([]);

    await w.processBug(bug);

    expect(run).toHaveBeenCalledTimes(2); // 主调查 + 一轮定向补查，而不是直接转人工
    expect(run.mock.calls[1][0].tools).toEqual(["read", "grep", "find", "lsp"]);
    const job = w.store.getJob(bug.id);
    expect(job?.agent_state).toBe("pending"); // 普通失败 → 自动重试
    expect(Number(job?.attempts ?? 0)).toBe(1);
    expect(String(job?.failure_reason)).toContain("调查证据尚未收敛");
    expect(String(job?.failure_reason)).toContain("无法根据标题、描述及现有代码定位问题");
  });

  it("只读调查目标不在允许访问的工作目录内时转工作区阻塞，不消耗修复尝试", async () => {
    const w = makeWorker([{ name: "r", path: FAKE_REPO_ROOT, verify_cmds: [] }]);
    const bug = makeBug();
    stubMyBugs(w, [bug]);
    stubTapd(w, { addComment: async () => {}, updateBug: async () => {} } as unknown as FakeTapd);
    const run = vi.spyOn(OmpAgent.prototype, "run").mockResolvedValue(makeResult({
      raw_output: 'FINAL_RESULT: {"repair_contract":null,"root_cause":"","evidence":[],"reproduction":{"command":"","before":""},"planned_files":[],"blocked_reasons":["目标不在允许访问的工作目录中"]}',
    }));
    vi.spyOn(P4Client.prototype, "opened").mockResolvedValue([]);

    await w.processBug(bug);

    expect(run).toHaveBeenCalledOnce(); // 工作区/权限阻塞不做补查，也不转 needs_info
    const job = w.store.getJob(bug.id);
    expect(job?.agent_state).toBe("blocked_workspace");
    expect(Number(job?.attempts ?? 0)).toBe(0);
    expect(String(job?.failure_reason)).toContain("目标不在允许访问的工作目录中");
  });

  it("安全阻塞与普通缺口混合时：照旧转工作区阻塞，但缺口不得被静默丢掉", async () => {
    const w = makeWorker([{ name: "r", path: FAKE_REPO_ROOT, verify_cmds: [] }]);
    const bug = makeBug();
    stubMyBugs(w, [bug]);
    stubTapd(w, { addComment: async () => {}, updateBug: async () => {} } as unknown as FakeTapd);
    const run = vi.spyOn(OmpAgent.prototype, "run").mockResolvedValue(makeResult({
      raw_output: 'FINAL_RESULT: {"repair_contract":null,"root_cause":"","evidence":[],"reproduction":{"command":"","before":""},"planned_files":[],"blocked_reasons":["目标修改路径不在允许访问的工作目录内","该符号定义在 project 工作区之外的同名模块中，未能核对"]}',
    }));
    vi.spyOn(P4Client.prototype, "opened").mockResolvedValue([]);

    await w.processBug(bug);

    expect(run).toHaveBeenCalledOnce(); // 有安全阻塞就不做补查（交人工处理）
    const job = w.store.getJob(bug.id);
    expect(job?.agent_state).toBe("blocked_workspace");
    expect(Number(job?.attempts ?? 0)).toBe(0);
    const reason = String(job?.failure_reason ?? "");
    expect(reason).toContain("目标修改路径不在允许访问的工作目录内");
    // 混合原因里的普通缺口必须保留供展示，不能被 blocked_reasons 覆盖掉
    expect(reason).toContain("调查证据尚未收敛");
    expect(reason).toContain("该符号定义在 project 工作区之外的同名模块中");
    expect(String(job?.investigation)).toContain("该符号定义在 project 工作区之外的同名模块中");
  });

  it("业务未决问题先走补充调查；补查收敛后进入实施，而不是 needs_info", async () => {
    const repo = tmpdir();
    fs.writeFileSync(path.join(repo, "Map.ts"), "export const compare = (a: string, b: string) => a === b;\n");
    const w = makeWorker([{ name: "r", path: repo, verify_cmds: [] }]);
    const bug = makeBug();
    stubMyBugs(w, [bug]);
    stubTapd(w, { addComment: async () => {}, updateBug: async () => {} } as unknown as FakeTapd);
    const calls: Array<Record<string, unknown>> = [];
    vi.spyOn(OmpAgent.prototype, "run").mockImplementation(async (opts) => {
      calls.push(opts as unknown as Record<string, unknown>);
      if (calls.length === 1) {
        return makeResult({
          raw_output: `FINAL_RESULT: ${JSON.stringify({
            repair_contract: { ...contractFixture, open_questions: ["标记地图ID与玩家地图ID分别来自哪个字段？"] },
            root_cause: "传送校验用资源路径比较",
            evidence: ["[观察] Map.ts:1 资源路径比较", "[推断] 路径相同但地图ID不同时误放行"],
            reproduction: { command: "", before: "跨地图仍发送请求" },
            planned_files: ["project:Map.ts"],
            confidence: 0.8,
            blocked_reasons: [],
          })}`,
        });
      }
      if (calls.length === 2) return makeInvestigation("project:Map.ts");
      return makeResult({ changed_files: ["project:Map.ts"], summary: "改用地图ID比较" });
    });
    vi.spyOn(P4Client.prototype, "sync").mockResolvedValue("");
    vi.spyOn(P4Client.prototype, "opened")
      .mockResolvedValueOnce([])
      .mockResolvedValue([{ depot: "//depot/Map.ts", action: "edit", changelist: "default", type: "text" }]);
    vi.spyOn(P4Client.prototype, "reconcilePreview").mockResolvedValue("");
    vi.spyOn(P4Client.prototype, "diffUnified").mockResolvedValue("--- a/Map.ts\n+++ b/Map.ts\n-old\n+fixed");
    vi.spyOn(P4Client.prototype, "createPending").mockResolvedValue(4324);
    vi.spyOn(P4Client.prototype, "edit").mockResolvedValue("");
    vi.spyOn(P4Client.prototype, "revertUnchanged").mockResolvedValue("");

    await w.processBug(bug);

    expect(calls).toHaveLength(3); // 调查 → 定向补查 → 实施（未被 needs_info 中断）
    expect(calls[1].tools).toEqual(["read", "grep", "find", "lsp"]);
    expect(String(calls[1].prompt)).toContain("调查证据尚未收敛");
    const job = w.store.getJob(bug.id);
    expect(job?.agent_state, `failure_reason=${String(job?.failure_reason ?? "")}`).toBe("candidate");
  });

  it("open_questions 补查后仍不收敛时按普通失败自动重试，耗尽后 failed", async () => {
    const w = makeWorker([{ name: "r", path: FAKE_REPO_ROOT, verify_cmds: [] }]);
    w.config.max_attempts = 2;
    const bug = makeBug();
    stubMyBugs(w, [bug]);
    stubTapd(w, { addComment: async () => {}, updateBug: async () => {} } as unknown as FakeTapd);
    vi.spyOn(P4Client.prototype, "opened").mockResolvedValue([]);
    const run = vi.spyOn(OmpAgent.prototype, "run").mockImplementation(async () => makeResult({
      raw_output: `FINAL_RESULT: ${JSON.stringify({
        repair_contract: { ...contractFixture, open_questions: ["标记地图ID与玩家地图ID分别来自哪个字段？"] },
        root_cause: "传送校验用资源路径比较",
        evidence: ["[观察] Map.ts:1 资源路径比较", "[推断] 路径相同但地图ID不同时误放行"],
        reproduction: { command: "", before: "跨地图仍发送请求" },
        planned_files: ["project:Map.ts"],
        confidence: 0.8,
        blocked_reasons: [],
      })}`,
    }));

    await w.processBug(bug);

    expect(run).toHaveBeenCalledTimes(2); // 主调查 + 一轮补查，不进入人工出口
    const retrying = w.store.getJob(bug.id);
    expect(retrying?.agent_state).toBe("pending");
    expect(Number(retrying?.attempts ?? 0)).toBe(1);
    expect(String(retrying?.failure_reason)).toContain("调查证据尚未收敛");

    await w.processBug(bug); // 第二次尝试同样不收敛 → 重试耗尽

    const failed = w.store.getJob(bug.id);
    expect(failed?.agent_state).toBe("failed");
    expect(Number(failed?.attempts ?? 0)).toBe(2);
    expect(String(failed?.failure_reason)).toContain("调查证据尚未收敛");
  });

  it("基线不可确认按普通失败自动重试，不转人工确认", async () => {
    const w = makeWorker([{ name: "r", path: FAKE_REPO_ROOT, verify_cmds: [] }]);
    w.config.max_attempts = 3;
    const bug = makeBug();
    stubMyBugs(w, [bug]);
    stubTapd(w, { addComment: async () => {}, updateBug: async () => {} } as unknown as FakeTapd);
    const calls: Array<Record<string, unknown>> = [];
    vi.spyOn(OmpAgent.prototype, "run").mockImplementation(async (opts) => {
      calls.push(opts as unknown as Record<string, unknown>);
      return makeResult({
        raw_output: `FINAL_RESULT: ${JSON.stringify({
          repair_contract: contractFixture,
          root_cause: "现有代码疑似已包含该修复",
          evidence: ["[观察] Map.ts:1 已按地图ID比较", "[推断] 现有实现已覆盖该场景"],
          reproduction: { command: "", before: "" },
          planned_files: ["Map.ts"],
          confidence: 0.5,
          blocked_reasons: ["基线不可确认：当前代码疑似已包含地图ID比较，无法复现修复前失败"],
        })}`,
      });
    });
    vi.spyOn(P4Client.prototype, "opened").mockResolvedValue([]);

    await w.processBug(bug);

    expect(calls).toHaveLength(2); // 主调查 + 一轮补查，不做人工确认
    const job = w.store.getJob(bug.id);
    expect(job?.agent_state).toBe("pending");
    expect(Number(job?.attempts ?? 0)).toBe(1);
    expect(String(job?.failure_reason)).toContain("基线不可确认");
    expect(String(job?.failure_reason)).toContain("调查证据尚未收敛");
  });

  it("reproduction.before 写成「基线不可确认」时保持未收敛自动重试，绝不喂给实施当失败现象", async () => {
    const w = makeWorker([{ name: "r", path: FAKE_REPO_ROOT, verify_cmds: [] }]);
    w.config.max_attempts = 3;
    const bug = makeBug();
    stubMyBugs(w, [bug]);
    stubTapd(w, { addComment: async () => {}, updateBug: async () => {} } as unknown as FakeTapd);
    const calls: Array<Record<string, unknown>> = [];
    vi.spyOn(OmpAgent.prototype, "run").mockImplementation(async (opts) => {
      calls.push(opts as unknown as Record<string, unknown>);
      return makeResult({
        raw_output: `FINAL_RESULT: ${JSON.stringify({
          repair_contract: contractFixture,
          root_cause: "现有代码疑似已包含该修复",
          evidence: ["[观察] Map.ts:1 已按地图ID比较", "[推断] 现有实现已覆盖该场景"],
          reproduction: { command: "npm test -- map", before: "基线不可确认：当前代码疑似已包含修复，无法复现修复前失败" },
          planned_files: ["Map.ts"],
          confidence: 0.5,
          blocked_reasons: [],
        })}`,
      });
    });
    vi.spyOn(P4Client.prototype, "opened").mockResolvedValue([]);

    await w.processBug(bug);

    expect(calls).toHaveLength(2); // 主调查 + 一轮定向补查：不得直接进入实施阶段
    const job = w.store.getJob(bug.id);
    expect(job?.agent_state).toBe("pending");
    expect(Number(job?.attempts ?? 0)).toBe(1);
    expect(String(job?.failure_reason)).toContain("调查证据尚未收敛");
    expect(String(job?.failure_reason)).toContain("不能当作真实失败基线");
    // 实施 Agent（若被调用）不得收到这段原文作为修复前失败现象
    for (const call of calls) expect(String(call.prompt)).not.toContain("修复前失败现象: 基线不可确认");
  });

  it("实施 Agent 的纯验证限制登记为验证限制，不判失败也不重试", async () => {
    const repo = tmpdir();
    fs.writeFileSync(path.join(repo, "Map.ts"), "export const compare = (a: string, b: string) => a === b;\n");
    const w = makeWorker([{ name: "r", path: repo, verify_cmds: [] }]);
    const bug = makeBug();
    stubMyBugs(w, [bug]);
    stubTapd(w, { addComment: async () => {}, updateBug: async () => {} } as unknown as FakeTapd);
    vi.spyOn(OmpAgent.prototype, "run")
      .mockResolvedValueOnce(makeInvestigation("project:Map.ts"))
      .mockResolvedValueOnce(makeResult({
        changed_files: ["project:Map.ts"],
        blocked_reasons: ["无法运行游戏内验证传送提示"],
        summary: "改用地图ID比较；剩余限制：无法运行游戏内验证",
      }));
    vi.spyOn(P4Client.prototype, "sync").mockResolvedValue("");
    vi.spyOn(P4Client.prototype, "opened")
      .mockResolvedValueOnce([])
      .mockResolvedValue([{ depot: "//depot/Map.ts", action: "edit", changelist: "default", type: "text" }]);
    vi.spyOn(P4Client.prototype, "reconcilePreview").mockResolvedValue("");
    vi.spyOn(P4Client.prototype, "diffUnified").mockResolvedValue("--- a/Map.ts\n+++ b/Map.ts\n-old\n+fixed");
    vi.spyOn(P4Client.prototype, "createPending").mockResolvedValue(4323);
    vi.spyOn(P4Client.prototype, "edit").mockResolvedValue("");
    vi.spyOn(P4Client.prototype, "revertUnchanged").mockResolvedValue("");

    await w.processBug(bug);

    const job = w.store.getJob(bug.id);
    expect(job?.agent_state, `failure_reason=${String(job?.failure_reason ?? "")}`).toBe("candidate");
    const stored = JSON.parse(String(job?.investigation));
    expect(stored.verification_limitations).toContain("无法运行游戏内验证传送提示");
    expect(String(job?.generated_description)).toContain("验证限制（未执行/无法执行，不得视为已通过）");
    expect(String(job?.generated_description)).toContain("无法运行游戏内验证传送提示");
  });

  it("空白验证命令作为配置错误转人工评审，不调用 Reviewer", async () => {
    const w = makeWorker([{ name: "r", path: FAKE_REPO_ROOT, verify_cmds: [] }]);
    w.config.review.enabled = true;
    w.config.workspaces[0].repos[0].verify_cmds = ["   "];
    const bug = makeBug();
    stubMyBugs(w, [bug]);
    stubTapd(w, { addComment: async () => {}, updateBug: async () => {} } as unknown as FakeTapd);
    const calls: Array<Record<string, unknown>> = [];
    vi.spyOn(OmpAgent.prototype, "run").mockImplementation(async (opts) => {
      calls.push(opts as unknown as Record<string, unknown>);
      if (calls.length === 1) {
        return makeResult({
          raw_output: 'FINAL_RESULT: {"repair_contract":{"acceptance_cases":[{"given":"已进入目标功能","when":"触发工单操作","then":"返回预期结果且不再出现目标异常","source_refs":["evidence:0"]}],"preserved_behaviors":["正常输入继续完成原业务操作"],"domain_facts":[{"concept":"操作状态","meaning":"本次操作的业务结果","source_refs":["evidence:0"]}],"reuse_options":[{"symbol":"目标操作入口","action":"reuse","reason":"沿用原入口及错误处理路径"}],"open_questions":[]},"root_cause":"空引用","evidence":["[观察] Login.ts:42","[推断] 根因由该观察事实支持"],"reproduction":{"command":"npm test -- login","before":"FAIL"},"planned_files":["Login.ts"],"confidence":0.9,"blocked_reasons":[]}',
        });
      }
      return makeResult({ changed_files: ["Login.ts"], summary: "修复空引用" });
    });
    vi.spyOn(P4Client.prototype, "sync").mockResolvedValue("");
    vi.spyOn(P4Client.prototype, "opened")
      .mockResolvedValueOnce([])
      .mockResolvedValue([
        { depot: "//depot/Login.ts", action: "edit", changelist: "default", type: "text" },
      ]);
    vi.spyOn(P4Client.prototype, "reconcilePreview").mockResolvedValue("");
    vi.spyOn(P4Client.prototype, "diffUnified").mockResolvedValue(
      "--- a/Login.ts\n+++ b/Login.ts\n-old\n+fixed",
    );
    vi.spyOn(P4Client.prototype, "createPending").mockResolvedValue(4321);

    await w.processBug(bug);

    expect(calls).toHaveLength(2);
    expect(w.store.getJob(bug.id)?.agent_state).toBe("manual_review");
    expect(String(w.store.getJob(bug.id)?.failure_reason)).toContain("命令不能为空");
  });

  it("Agent 修改 planned_files 之外的文件时拒绝自动候选，但保留到人工评审 changelist", async () => {
    const w = makeWorker([{ name: "r", path: FAKE_REPO_ROOT, verify_cmds: [] }]);
    const bug = makeBug();
    stubMyBugs(w, [bug]);
    stubTapd(w, { addComment: async () => {}, updateBug: async () => {} } as unknown as FakeTapd);
    vi.spyOn(OmpAgent.prototype, "run")
      .mockResolvedValueOnce(makeResult({
        raw_output: 'FINAL_RESULT: {"repair_contract":{"acceptance_cases":[{"given":"已进入目标功能","when":"触发工单操作","then":"返回预期结果且不再出现目标异常","source_refs":["evidence:0"]}],"preserved_behaviors":["正常输入继续完成原业务操作"],"domain_facts":[{"concept":"操作状态","meaning":"本次操作的业务结果","source_refs":["evidence:0"]}],"reuse_options":[{"symbol":"目标操作入口","action":"reuse","reason":"沿用原入口及错误处理路径"}],"open_questions":[]},"root_cause":"空引用","evidence":["[观察] Login.ts:42","[推断] 根因由该观察事实支持"],"reproduction":{"command":"npm test -- login","before":"FAIL"},"planned_files":["Login.ts"],"confidence":0.9,"blocked_reasons":[]}',
      }))
      .mockResolvedValueOnce(makeResult({ changed_files: ["Login.ts"], summary: "修复空引用" }));
    vi.spyOn(P4Client.prototype, "sync").mockResolvedValue("");
    vi.spyOn(P4Client.prototype, "opened")
      .mockResolvedValueOnce([])
      .mockResolvedValue([
        { depot: "//depot/Unrelated.ts", action: "edit", changelist: "default", type: "text" },
      ]);
    vi.spyOn(P4Client.prototype, "reconcilePreview").mockResolvedValue("");
    const createPending = vi.spyOn(P4Client.prototype, "createPending").mockResolvedValue(4322);

    await w.processBug(bug);

    expect(createPending).toHaveBeenCalledWith(
      expect.stringContaining("未能安全进入自动候选"),
      ["//depot/Unrelated.ts"],
    );
    expect(w.store.getJob(bug.id)?.agent_state).toBe("manual_review");
    expect(w.store.getJob(bug.id)?.changelist).toBe(4322);
    expect(w.store.getJob(bug.id)?.last_attempt_files).toBeNull();
    expect(String(w.store.getJob(bug.id)?.failure_reason)).toContain("超出调查阶段计划范围");
  });

  it("修复 Agent 同时报告改动和阻塞时拒绝生成候选", async () => {
    const w = makeWorker([{ name: "r", path: FAKE_REPO_ROOT, verify_cmds: [] }]);
    const bug = makeBug();
    stubMyBugs(w, [bug]);
    stubTapd(w, { addComment: async () => {}, updateBug: async () => {} } as unknown as FakeTapd);
    vi.spyOn(OmpAgent.prototype, "run")
      .mockResolvedValueOnce(makeInvestigation("Login.ts"))
      .mockResolvedValueOnce(makeResult({
        changed_files: ["Login.ts"],
        blocked_reasons: ["无法运行专项复现"],
        summary: "只完成了部分修改",
      }));
    vi.spyOn(P4Client.prototype, "sync").mockResolvedValue("");
    vi.spyOn(P4Client.prototype, "opened").mockResolvedValue([]);
    vi.spyOn(P4Client.prototype, "reconcilePreview").mockResolvedValue("");
    const createPending = vi.spyOn(P4Client.prototype, "createPending");

    await w.processBug(bug);

    expect(createPending).not.toHaveBeenCalled();
    expect(w.store.getJob(bug.id)?.agent_state).toBe("failed");
    expect(String(w.store.getJob(bug.id)?.failure_reason)).toContain("仍有阻塞项");
  });

  it("Reviewer 拒绝后把结构化 finding 交回 Fixer，修正并复审通过", async () => {
    const repoDir = tmpdir();
    fs.writeFileSync(path.join(repoDir, "Settings.ts"), "export const setting = true;\n");
    const w = makeWorker([{
      name: "r",
      path: repoDir,
      verify_cmds: ['node -e "process.exit(0)"'],
    }]);
    w.config.review.enabled = true;
    w.config.review.max_fix_rounds = 1;
    const bug = makeBug();
    stubMyBugs(w, [bug]);
    stubTapd(w, { addComment: async () => {}, updateBug: async () => {} } as unknown as FakeTapd);
    const calls: Array<Record<string, unknown>> = [];
    vi.spyOn(OmpAgent.prototype, "run").mockImplementation(async (opts) => {
      calls.push(opts as unknown as Record<string, unknown>);
      if (calls.length === 1) {
        return makeResult({
          raw_output: 'FINAL_RESULT: {"repair_contract":{"acceptance_cases":[{"given":"已进入目标功能","when":"触发工单操作","then":"返回预期结果且不再出现目标异常","source_refs":["evidence:0"]}],"preserved_behaviors":["正常输入继续完成原业务操作"],"domain_facts":[{"concept":"操作状态","meaning":"本次操作的业务结果","source_refs":["evidence:0"]}],"reuse_options":[{"symbol":"目标操作入口","action":"reuse","reason":"沿用原入口及错误处理路径"}],"open_questions":[]},"root_cause":"保存请求未 await","evidence":["[观察] Settings.ts:42","[推断] 根因由该观察事实支持"],"reproduction":{"command":"npm test -- settings","before":"FAIL"},"planned_files":["Settings.ts"],"confidence":0.9,"blocked_reasons":[]}',
        });
      }
      if (calls.length === 2) {
        return makeResult({
          changed_files: ["Settings.ts"],
          manual_assets: [{ path: "Assets/Settings.prefab", reason: "需在 Unity 中调整绑定" }],
          summary: "首次修复",
        });
      }
      if (calls.length === 3) {
        return makeResult({
          raw_output: 'FINAL_RESULT: {"approved":false,"requirement_match":"fail","behavioral_evidence":"static_only","reuse_and_lifecycle":"pass","unverified_items":[],"note":"错误路径遗漏","findings":[{"severity":"high","title":"失败时仍显示成功","file":"Settings.ts","line":50,"evidence":"catch 分支仍调用 showSuccess","required_action":"失败分支必须显示错误并返回"}]}',
        });
      }
      if (calls.length === 4) return makeResult({ changed_files: ["Settings.ts"], summary: "补齐失败路径" });
      return makeResult({ raw_output: 'FINAL_RESULT: {"approved":true,"requirement_match":"pass","behavioral_evidence":"static_only","reuse_and_lifecycle":"pass","unverified_items":[],"note":"问题已修复","findings":[]}' });
    });
    vi.spyOn(P4Client.prototype, "sync").mockResolvedValue("");
    vi.spyOn(P4Client.prototype, "edit").mockResolvedValue("");
    vi.spyOn(P4Client.prototype, "revertUnchanged").mockResolvedValue("");
    vi.spyOn(P4Client.prototype, "opened")
      .mockResolvedValueOnce([])
      .mockResolvedValue([
        { depot: "//depot/Settings.ts", action: "edit", changelist: "default", type: "text" },
      ]);
    vi.spyOn(P4Client.prototype, "reconcilePreview").mockResolvedValue("");
    vi.spyOn(P4Client.prototype, "diffUnified").mockResolvedValue(
      "--- a/Settings.ts\n+++ b/Settings.ts\n-old\n+fixed",
    );
    vi.spyOn(P4Client.prototype, "createPending").mockResolvedValue(4321);

    await w.processBug(bug);

    expect(calls).toHaveLength(5);
    expect(String(calls[1].prompt)).toContain("编排器已在 default changelist 中打开");
    expect(String(calls[1].prompt)).toContain("禁止执行任何 p4 命令");
    expect(String(calls[1].prompt)).toContain("编排器会在 Agent 完成后统一执行 p4 add");
    expect(String(calls[1].prompt)).not.toContain("只使用 default changelist");
    expect(calls[2].tools).toEqual(["read", "grep", "find", "lsp"]);
    expect(calls[2].maxCommandExecutions).toBe(Number.POSITIVE_INFINITY);
    expect(String(calls[3].prompt)).toContain("失败分支必须显示错误并返回");
    expect(calls[4].tools).toEqual(["read", "grep", "find", "lsp"]);
    const job = w.store.getJob(bug.id);
    expect(job?.agent_state).toBe("candidate_partial");
    expect(String(job?.manual_assets)).toContain("Assets/Settings.prefab");
  }, 10000);

  it("Reviewer 驳回要求计划外文件时受控扩围，修正两个文件后复验与复审通过", async () => {
    const repoDir = tmpdir();
    fs.mkdirSync(path.join(repoDir, "View"), { recursive: true });
    fs.writeFileSync(path.join(repoDir, "RecruitBoardController.ts"), "export const a = 1;\n");
    fs.writeFileSync(path.join(repoDir, "View", "RecruitDetailItem.ts"), "export const b = 1;\n");
    const w = makeWorker([{ name: "r", path: repoDir, verify_cmds: ['node -e "process.exit(0)"'] }]);
    w.config.review.enabled = true;
    w.config.review.max_fix_rounds = 1;
    w.config.max_attempts = 2;
    const bug = makeBug();
    stubMyBugs(w, [bug]);
    stubTapd(w, { addComment: async () => {}, updateBug: async () => {} } as unknown as FakeTapd);
    const calls: Array<Record<string, unknown>> = [];
    let corrected = false;
    vi.spyOn(OmpAgent.prototype, "run").mockImplementation(async (opts) => {
      calls.push(opts as unknown as Record<string, unknown>);
      if (calls.length === 1) return makeInvestigation("RecruitBoardController.ts");
      if (calls.length === 2) {
        return makeResult({
          changed_files: ["project:RecruitBoardController.ts"],
          summary: "首轮修复",
        });
      }
      if (calls.length === 3) {
        return makeResult({
          raw_output: 'FINAL_RESULT: {"approved":false,"requirement_match":"fail","behavioral_evidence":"static_only","reuse_and_lifecycle":"fail","unverified_items":[],"note":"根因未覆盖","findings":[{"severity":"high","title":"已申请状态未由模型驱动","file":"RecruitBoardController.ts","line":5,"evidence":"条目渲染只在申请回调里设置已申请（View/RecruitDetailItem.ts:320-331）","required_action":"在 View/RecruitDetailItem.ts 中让模型记录驱动已申请状态"}]}',
        });
      }
      if (calls.length === 4) {
        corrected = true;
        return makeResult({
          changed_files: ["project:RecruitBoardController.ts", "project:View/RecruitDetailItem.ts"],
          summary: "按评审要求修正两个文件",
        });
      }
      return makeResult({
        raw_output: 'FINAL_RESULT: {"approved":true,"requirement_match":"pass","behavioral_evidence":"static_only","reuse_and_lifecycle":"pass","unverified_items":[],"note":"问题已修复","findings":[]}',
      });
    });
    vi.spyOn(P4Client.prototype, "sync").mockResolvedValue("");
    vi.spyOn(P4Client.prototype, "edit").mockResolvedValue("");
    vi.spyOn(P4Client.prototype, "revertUnchanged").mockResolvedValue("");
    vi.spyOn(P4Client.prototype, "opened")
      .mockResolvedValueOnce([])
      .mockImplementation(async () => corrected
        ? [
          { depot: "//depot/RecruitBoardController.ts", action: "edit", changelist: "default", type: "text" },
          { depot: "//depot/View/RecruitDetailItem.ts", action: "edit", changelist: "default", type: "text" },
        ]
        : [
          { depot: "//depot/RecruitBoardController.ts", action: "edit", changelist: "default", type: "text" },
        ]);
    vi.spyOn(P4Client.prototype, "reconcilePreview").mockResolvedValue("");
    vi.spyOn(P4Client.prototype, "diffUnified").mockResolvedValue(
      "--- a/RecruitBoardController.ts\n+++ b/RecruitBoardController.ts\n-old\n+fixed",
    );
    const createPending = vi.spyOn(P4Client.prototype, "createPending").mockResolvedValue(4321);

    await w.processBug(bug);

    // 调查 → 实施 → 评审 → 修正 → 复审：修正轮必须拿到扩围后的有效范围
    expect(calls).toHaveLength(5);
    expect(String(calls[3].prompt)).toContain("本轮受控范围补充");
    expect(String(calls[3].prompt)).toContain("project:View/RecruitDetailItem.ts");
    expect(String(calls[3].prompt)).toContain("已通过编排器校验");
    expect(String(calls[3].prompt)).toContain("不得因它们报告范围阻塞");
    const attempt = w.store.audit.attempts(bug.id)[0];
    const approved = attempt.events.find((event) => event.kind === "scope_amendment_approved");
    expect(approved?.payload.source).toBe("review");
    expect(approved?.payload.stage).toBe("correction");
    expect(approved?.payload.approved).toEqual(["project:View/RecruitDetailItem.ts"]);
    expect(createPending).toHaveBeenCalledOnce();
    expect(w.store.getJob(bug.id)?.agent_state).toBe("review_pending");
  }, 10000);

  it("Reviewer 要求的计划外文件无法安全批准时转人工阻塞，不进入注定失败的修正轮", async () => {
    const repoDir = tmpdir();
    fs.writeFileSync(path.join(repoDir, "RecruitBoardController.ts"), "export const a = 1;\n");
    const w = makeWorker([{ name: "r", path: repoDir, verify_cmds: ['node -e "process.exit(0)"'] }]);
    w.config.review.enabled = true;
    w.config.review.max_fix_rounds = 1;
    w.config.max_attempts = 2;
    const bug = makeBug();
    stubMyBugs(w, [bug]);
    stubTapd(w, { addComment: async () => {}, updateBug: async () => {} } as unknown as FakeTapd);
    const calls: Array<Record<string, unknown>> = [];
    vi.spyOn(OmpAgent.prototype, "run").mockImplementation(async (opts) => {
      calls.push(opts as unknown as Record<string, unknown>);
      if (calls.length === 1) return makeInvestigation("RecruitBoardController.ts");
      if (calls.length === 2) {
        return makeResult({ changed_files: ["project:RecruitBoardController.ts"], summary: "首轮修复" });
      }
      return makeResult({
        raw_output: 'FINAL_RESULT: {"approved":false,"requirement_match":"fail","behavioral_evidence":"static_only","reuse_and_lifecycle":"fail","unverified_items":[],"note":"需要修改计划外文件","findings":[{"severity":"high","title":"必须改动未纳入范围的文件","file":"project:View/MissingItem.ts","line":12,"evidence":"该文件当前仍是旧逻辑","required_action":"修改 project:View/MissingItem.ts 中的状态判定"}]}',
      });
    });
    vi.spyOn(P4Client.prototype, "sync").mockResolvedValue("");
    vi.spyOn(P4Client.prototype, "edit").mockResolvedValue("");
    vi.spyOn(P4Client.prototype, "revertUnchanged").mockResolvedValue("");
    vi.spyOn(P4Client.prototype, "opened")
      .mockResolvedValueOnce([])
      .mockResolvedValue([
        { depot: "//depot/RecruitBoardController.ts", action: "edit", changelist: "default", type: "text" },
      ]);
    vi.spyOn(P4Client.prototype, "reconcilePreview").mockResolvedValue("");
    vi.spyOn(P4Client.prototype, "diffUnified").mockResolvedValue(
      "--- a/RecruitBoardController.ts\n+++ b/RecruitBoardController.ts\n-old\n+fixed",
    );
    vi.spyOn(P4Client.prototype, "createPending").mockResolvedValue(4321);

    await w.processBug(bug);

    expect(calls).toHaveLength(3); // 不进入 correction：先转人工确认范围
    expect(w.store.getJob(bug.id)?.agent_state).toBe("blocked_workspace");
    expect(String(w.store.getJob(bug.id)?.failure_reason)).toContain("无法安全纳入");
    expect(Number(w.store.getJob(bug.id)?.attempts ?? 0)).toBe(0); // 操作阻塞不消耗修复重试
    expect(w.store.audit.attempts(bug.id)[0].events.map((event) => event.kind))
      .toContain("scope_amendment_rejected");
  }, 10000);

  it("Reviewer 要求的扩围超过 quality.max_changed_files 时同样转人工阻塞", async () => {
    const repoDir = tmpdir();
    fs.writeFileSync(path.join(repoDir, "RecruitBoardController.ts"), "export const a = 1;\n");
    fs.writeFileSync(path.join(repoDir, "RecruitBoardModel.ts"), "export const b = 1;\n");
    const w = makeWorker([{ name: "r", path: repoDir, verify_cmds: ['node -e "process.exit(0)"'] }]);
    w.config.review.enabled = true;
    w.config.review.max_fix_rounds = 1;
    w.config.quality.max_changed_files = 1;
    const bug = makeBug();
    stubMyBugs(w, [bug]);
    stubTapd(w, { addComment: async () => {}, updateBug: async () => {} } as unknown as FakeTapd);
    const calls: Array<Record<string, unknown>> = [];
    vi.spyOn(OmpAgent.prototype, "run").mockImplementation(async (opts) => {
      calls.push(opts as unknown as Record<string, unknown>);
      if (calls.length === 1) return makeInvestigation("RecruitBoardController.ts");
      if (calls.length === 2) {
        return makeResult({ changed_files: ["project:RecruitBoardController.ts"], summary: "首轮修复" });
      }
      return makeResult({
        raw_output: 'FINAL_RESULT: {"approved":false,"requirement_match":"fail","behavioral_evidence":"static_only","reuse_and_lifecycle":"fail","unverified_items":[],"note":"需要改模型文件","findings":[{"severity":"high","title":"模型记录未驱动渲染","file":"RecruitBoardModel.ts","line":62,"evidence":"模型没有提供已申请记录","required_action":"在 RecruitBoardModel.ts 中补充已申请记录查询"}]}',
      });
    });
    vi.spyOn(P4Client.prototype, "sync").mockResolvedValue("");
    vi.spyOn(P4Client.prototype, "edit").mockResolvedValue("");
    vi.spyOn(P4Client.prototype, "revertUnchanged").mockResolvedValue("");
    vi.spyOn(P4Client.prototype, "opened")
      .mockResolvedValueOnce([])
      .mockResolvedValue([
        { depot: "//depot/RecruitBoardController.ts", action: "edit", changelist: "default", type: "text" },
      ]);
    vi.spyOn(P4Client.prototype, "reconcilePreview").mockResolvedValue("");
    vi.spyOn(P4Client.prototype, "diffUnified").mockResolvedValue(
      "--- a/RecruitBoardController.ts\n+++ b/RecruitBoardController.ts\n-old\n+fixed",
    );
    vi.spyOn(P4Client.prototype, "createPending").mockResolvedValue(4321);

    await w.processBug(bug);

    expect(calls).toHaveLength(3);
    expect(w.store.getJob(bug.id)?.agent_state).toBe("blocked_workspace");
    expect(String(w.store.getJob(bug.id)?.failure_reason)).toContain("计划文件上限 1");
  }, 10000);

  it("Reviewer 未指名的越界改动仍然被范围门拒绝（受控扩围不放宽门禁）", async () => {
    const repoDir = tmpdir();
    fs.writeFileSync(path.join(repoDir, "RecruitBoardController.ts"), "export const a = 1;\n");
    fs.writeFileSync(path.join(repoDir, "Unrelated.ts"), "export const c = 1;\n");
    const w = makeWorker([{ name: "r", path: repoDir, verify_cmds: ['node -e "process.exit(0)"'] }]);
    w.config.review.enabled = true;
    w.config.review.max_fix_rounds = 1;
    w.config.max_attempts = 1;
    const bug = makeBug();
    stubMyBugs(w, [bug]);
    stubTapd(w, { addComment: async () => {}, updateBug: async () => {} } as unknown as FakeTapd);
    const calls: Array<Record<string, unknown>> = [];
    let overreached = false;
    vi.spyOn(OmpAgent.prototype, "run").mockImplementation(async (opts) => {
      calls.push(opts as unknown as Record<string, unknown>);
      if (calls.length === 1) return makeInvestigation("RecruitBoardController.ts");
      if (calls.length === 2) {
        return makeResult({ changed_files: ["project:RecruitBoardController.ts"], summary: "首轮修复" });
      }
      if (calls.length === 3) {
        return makeResult({
          raw_output: 'FINAL_RESULT: {"approved":false,"requirement_match":"fail","behavioral_evidence":"static_only","reuse_and_lifecycle":"fail","unverified_items":[],"note":"逻辑仍有遗漏","findings":[{"severity":"high","title":"状态判定仍不完整","file":"RecruitBoardController.ts","line":5,"evidence":"分支未覆盖","required_action":"补齐 RecruitBoardController.ts 的分支"}]}',
        });
      }
      overreached = true;
      return makeResult({
        changed_files: ["project:RecruitBoardController.ts", "project:Unrelated.ts"],
        summary: "顺手改了无关文件",
      });
    });
    vi.spyOn(P4Client.prototype, "sync").mockResolvedValue("");
    vi.spyOn(P4Client.prototype, "edit").mockResolvedValue("");
    vi.spyOn(P4Client.prototype, "revertUnchanged").mockResolvedValue("");
    vi.spyOn(P4Client.prototype, "opened")
      .mockResolvedValueOnce([])
      .mockImplementation(async () => overreached
        ? [
          { depot: "//depot/RecruitBoardController.ts", action: "edit", changelist: "default", type: "text" },
          { depot: "//depot/Unrelated.ts", action: "edit", changelist: "default", type: "text" },
        ]
        : [
          { depot: "//depot/RecruitBoardController.ts", action: "edit", changelist: "default", type: "text" },
        ]);
    vi.spyOn(P4Client.prototype, "reconcilePreview").mockResolvedValue("");
    vi.spyOn(P4Client.prototype, "diffUnified").mockResolvedValue(
      "--- a/RecruitBoardController.ts\n+++ b/RecruitBoardController.ts\n-old\n+fixed",
    );
    const createPending = vi.spyOn(P4Client.prototype, "createPending").mockResolvedValue(4322);

    await w.processBug(bug);

    expect(w.store.audit.attempts(bug.id)[0].events.map((event) => event.kind))
      .not.toContain("scope_amendment_approved");
    expect(String(w.store.getJob(bug.id)?.failure_reason)).toContain("超出调查阶段计划范围");
    expect(createPending).toHaveBeenCalledWith(
      expect.stringContaining("未能安全进入自动候选"),
      expect.arrayContaining(["//depot/Unrelated.ts"]),
    );
  }, 10000);

  it("准入不通过时不调用 Agent，并记录需要补充的信息", async () => {
    const w = makeWorker([{ name: "r", path: FAKE_REPO_ROOT, verify_cmds: [] }]);
    w.config.quality.admission.min_score = 55;
    w.config.quality.admission.require_reproduction_signal = true;
    const bug = makeBug({ name: "功能异常", description: "", module: "" });
    stubMyBugs(w, [bug]);
    stubTapd(w, { addComment: async () => {}, updateBug: async () => {} } as unknown as FakeTapd);
    const run = vi.spyOn(OmpAgent.prototype, "run");

    await w.processBug(bug);

    expect(run).not.toHaveBeenCalled();
    expect(w.store.getJob(bug.id)?.agent_state).toBe("needs_info");
    expect(String(w.store.getJob(bug.id)?.failure_reason)).toContain("复现");
  });
});

describe("worker 自动重试", () => {
  it("写入意图在进程退出前持久化，并可用相对路径匹配 P4 depot 文件", async () => {
    const w = makeWorker([{ name: "r", path: "C:\\repo", verify_cmds: [] }]);
    const bug = makeBug();
    w.store.upsertJob(bug, { agent_state: "in_progress" });
    const p4 = new P4Client("C:\\repo", {});
    const workerPrivate = w as unknown as {
      recordWriteIntent: (id: string, client: P4Client, planned: string[], file?: string) => void;
      cleanupStaleAttempt: (id: string, client: P4Client) => Promise<string[]>;
    };
    workerPrivate.recordWriteIntent(
      bug.id,
      p4,
      ["project:TypeScript/Src/Foo.ts"],
      "C:\\repo\\TypeScript\\Src\\Bar.ts",
    );
    expect(JSON.parse(String(w.store.getJob(bug.id)?.last_attempt_files))).toEqual([
      "TypeScript/Src/Foo.ts",
      "TypeScript/Src/Bar.ts",
    ]);
    vi.spyOn(P4Client.prototype, "opened").mockResolvedValue([
      { depot: "//depot/main/TypeScript/Src/Foo.ts", action: "edit", changelist: "default", type: "text" },
      { depot: "//depot/main/TypeScript/Src/Bar.ts", action: "edit", changelist: "default", type: "text" },
    ]);
    const revert = vi.spyOn(P4Client.prototype, "revert").mockResolvedValue("");

    await workerPrivate.cleanupStaleAttempt(bug.id, p4);

    expect(revert).toHaveBeenCalledWith([
      "//depot/main/TypeScript/Src/Foo.ts",
      "//depot/main/TypeScript/Src/Bar.ts",
    ]);
  });

  it("default 遗留文件可由写入事件唯一归属时自动隔离为人工评审", async () => {
    const w = makeWorker([{ name: "r", path: "C:\\repo", verify_cmds: [] }]);
    const owner = makeBug({ id: "1123456780001234991", name: "旧任务" });
    const current = makeBug({ id: "1123456780001234992", name: "当前任务" });
    w.store.upsertJob(owner, { agent_state: "pending" });
    w.store.upsertJob(current, { agent_state: "in_progress" });
    w.store.addEvent("Agent: edit C:\\repo\\TypeScript\\Src\\Foo.ts", "debug", owner.id);
    const p4 = new P4Client("C:\\repo", {});
    vi.spyOn(P4Client.prototype, "diffUnified").mockResolvedValue("--- old\n+++ new\n-old\n+new");
    const createPending = vi.spyOn(P4Client.prototype, "createPending").mockResolvedValue(9001);
    const preserve = (w as unknown as {
      preserveCrashOrphans: (client: P4Client, files: string[], currentId: string) => Promise<boolean>;
    }).preserveCrashOrphans;

    const handled = await preserve.call(
      w,
      p4,
      ["//depot/main/TypeScript/Src/Foo.ts"],
      current.id,
    );

    expect(handled).toBe(true);
    expect(createPending).toHaveBeenCalledWith(
      expect.stringContaining("进程在写入后异常中断"),
      ["//depot/main/TypeScript/Src/Foo.ts"],
    );
    expect(w.store.getJob(owner.id)?.agent_state).toBe("manual_review");
    expect(w.store.getJob(owner.id)?.changelist).toBe(9001);
  });

  it("人工取消后仍登记本次 default 文件，下一次只精确撤销该文件", async () => {
    const w = makeWorker([{ name: "r", path: FAKE_REPO_ROOT, verify_cmds: [] }]);
    const bug = makeBug({ id: "1123456780001260396" });
    w.store.upsertJob(bug, { agent_state: "in_progress" });
    const p4 = new P4Client("C:\\tmp", {}, undefined, w.cancelEvent);
    w.cancelEvent.set();
    const current = [
      { depot: "//depot/RecruitMinePanel.ts", action: "edit", changelist: "default", type: "text" },
      { depot: "//depot/OtherBug.ts", action: "edit", changelist: "737700", type: "text" },
    ];
    vi.spyOn(P4Client.prototype, "opened").mockImplementation(async function (cl?: string) {
      const signal = (this as unknown as { cancelSignal?: { cancelled: boolean } }).cancelSignal;
      if (signal?.cancelled) throw new P4CancelledError("人工取消 P4");
      return current.filter((o) => !cl || o.changelist === cl);
    });
    const revertCalls: Array<{ files: string[]; changelist?: string }> = [];
    vi.spyOn(P4Client.prototype, "revert").mockImplementation(async (files, changelist) => {
      revertCalls.push({ files, changelist });
      return "";
    });

    await (w as unknown as {
      recordAttemptEnd: (bugId: string, client: P4Client) => Promise<string[]>;
    }).recordAttemptEnd(bug.id, p4);
    expect(JSON.parse(String(w.store.getJob(bug.id)?.last_attempt_files))).toEqual([
      "//depot/RecruitMinePanel.ts",
    ]);

    const nextAttempt = p4.forkForCleanup();
    await (w as unknown as {
      cleanupStaleAttempt: (bugId: string, client: P4Client) => Promise<string[]>;
    }).cleanupStaleAttempt(bug.id, nextAttempt);
    expect(revertCalls).toEqual([{
      files: ["//depot/RecruitMinePanel.ts"],
      changelist: undefined,
    }]);
    expect(w.store.getJob(bug.id)?.last_attempt_files).toBeNull();
  });

  it("结束清点失败时不把已有遗留记录覆盖为空", async () => {
    const w = makeWorker([{ name: "r", path: FAKE_REPO_ROOT, verify_cmds: [] }]);
    const bug = makeBug();
    w.store.upsertJob(bug, {
      last_attempt_files: dumps(["//depot/known.ts"]),
    });
    const p4 = new P4Client("C:\\tmp");
    vi.spyOn(P4Client.prototype, "opened").mockRejectedValue(new P4ConnectionError("P4 offline"));

    await (w as unknown as {
      recordAttemptEnd: (bugId: string, client: P4Client) => Promise<string[]>;
    }).recordAttemptEnd(bug.id, p4);

    expect(JSON.parse(String(w.store.getJob(bug.id)?.last_attempt_files))).toEqual(["//depot/known.ts"]);
  });

  it("最终验证失败但已有代码改动时保留到 pending changelist", async () => {
    const w = makeWorker([{ name: "r", path: FAKE_REPO_ROOT, verify_cmds: [] }]);
    const bug = makeBug();
    w.store.upsertJob(bug);
    w.store.updateJob(bug.id, { agent_state: "in_progress" });
    stubTapd(w, { addComment: async () => {} } as unknown as FakeTapd);
    const p4 = new P4Client("C:\\tmp", {});
    vi.spyOn(P4Client.prototype, "opened").mockResolvedValue([
      { depot: "//depot/a.cpp", action: "edit", changelist: "default", type: "text" },
    ]);
    vi.spyOn(P4Client.prototype, "createPending").mockResolvedValue(4567);

    await (w as unknown as {
      handleFailure: (b: Bug, e: unknown, p: P4Client, r: AgentResult) => Promise<void>;
    }).handleFailure(
      bug,
      new Error("测试未通过: 机器验证失败"),
      p4,
      makeResult({ changed_files: ["project:a.cpp"], summary: "已修复" }),
    );

    const job = w.store.getJob(bug.id);
    expect(job?.agent_state).toBe("manual_review");
    expect(job?.changelist).toBe(4567);
    expect(job?.last_attempt_files).toBeNull();
  });

  it("Reviewer 基础设施异常时立即保留已验证候选，不遗留在 default", async () => {
    const w = makeWorker([{ name: "r", path: FAKE_REPO_ROOT, verify_cmds: [] }]);
    w.config.max_attempts = 2;
    const bug = makeBug();
    w.store.upsertJob(bug);
    w.store.updateJob(bug.id, { agent_state: "in_progress" });
    stubTapd(w, { addComment: async () => {} } as unknown as FakeTapd);
    const p4 = new P4Client("C:\\tmp", {});
    vi.spyOn(P4Client.prototype, "opened").mockResolvedValue([
      { depot: "//depot/a.ts", action: "edit", changelist: "default", type: "text" },
    ]);
    vi.spyOn(P4Client.prototype, "createPending").mockResolvedValue(4568);

    await (w as unknown as {
      handleFailure: (b: Bug, e: unknown, p: P4Client, r: AgentResult) => Promise<void>;
    }).handleFailure(
      bug,
      new Error("Reviewer 异常退出(1): No API key found"),
      p4,
      makeResult({ changed_files: ["project:a.ts"], summary: "已通过机器验证" }),
    );

    const job = w.store.getJob(bug.id);
    expect(job?.agent_state).toBe("manual_review");
    expect(job?.changelist).toBe(4568);
    expect(job?.attempts).toBe(1);
    expect(job?.last_attempt_files).toBeNull();
  });

  it("未耗尽重试次数回 pending，耗尽才 failed；重试前撤销遗留 default 文件", async () => {
    const w = makeWorker([{ name: "r", path: FAKE_REPO_ROOT, verify_cmds: [] }]);
    w.config.max_attempts = 2;
    const bug = makeBug({ id: "1123456780001254287" });
    stubMyBugs(w, [bug]);
    stubTapd(w, { addComment: async () => {}, updateBug: async () => {} } as unknown as FakeTapd);

    vi.spyOn(OmpAgent.prototype, "run").mockRejectedValue(new Error("测试未通过"));
    vi.spyOn(P4Client.prototype, "sync").mockResolvedValue("");
    const openedA = [{ depot: "//depot/a.cpp", action: "edit", changelist: "default", type: "text" }];
    vi.spyOn(P4Client.prototype, "opened")
      .mockResolvedValueOnce([]) // 首次开始前工作区干净
      .mockResolvedValueOnce(openedA) // 首次 Agent 失败后留下 default 文件
      .mockResolvedValueOnce(openedA) // 第二次开始时定位并撤销遗留文件
      .mockResolvedValueOnce([]) // 撤销后工作区恢复干净
      .mockResolvedValueOnce([]); // 第二次失败未留下新文件
    const revertCalls: string[][] = [];
    vi.spyOn(P4Client.prototype, "revert").mockImplementation(async function (
      this: unknown,
      files: string[],
    ) {
      revertCalls.push(files);
      return "";
    });

    // 第 1 次：失败，还有重试次数 → pending
    await w.processBug(bug);
    let job = w.store.getJob(bug.id);
    expect(job?.agent_state).toBe("pending");
    expect(job?.attempts).toBe(1);
    expect(revertCalls).toEqual([]); // 首次无遗留文件
    const ev1 = JSON.parse(String(job?.retry_evidence)) as Array<Record<string, unknown>>;
    expect(ev1.length).toBe(1);
    expect(ev1[0].opened_files).toEqual(["//depot/a.cpp"]); // 只记 default
    expect(ev1[0].failure_reason).toContain("测试未通过");

    // 第 2 次：先撤销遗留文件，再失败 → 重试耗尽 → failed
    await w.processBug(bug);
    job = w.store.getJob(bug.id);
    expect(revertCalls).toEqual([["//depot/a.cpp"]]);
    expect(job?.agent_state).toBe("failed");
    expect(job?.attempts).toBe(2);
    const ev2 = JSON.parse(String(job?.retry_evidence)) as Array<Record<string, unknown>>;
    expect(ev2.length).toBe(2);
  });

  it("max_attempts=1（默认）首次失败即 failed，不重试", async () => {
    const w = makeWorker([{ name: "r", path: FAKE_REPO_ROOT, verify_cmds: [] }]);
    const bug = makeBug();
    stubMyBugs(w, [bug]);
    stubTapd(w, { addComment: async () => {}, updateBug: async () => {} } as unknown as FakeTapd);
    vi.spyOn(OmpAgent.prototype, "run").mockRejectedValue(new Error("Agent 超时"));
    vi.spyOn(P4Client.prototype, "sync").mockResolvedValue("");
    vi.spyOn(P4Client.prototype, "opened").mockResolvedValue([]);

    await w.processBug(bug);
    const job = w.store.getJob(bug.id);
    expect(job?.agent_state).toBe("failed");
    expect(job?.attempts).toBe(1);
  });

  it("Tapd 失败评论只在最后一次失败回写，含总尝试次数", async () => {
    const w = makeWorker([{ name: "r", path: FAKE_REPO_ROOT, verify_cmds: [] }]);
    w.config.max_attempts = 3;
    const bug = makeBug();
    stubMyBugs(w, [bug]);
    const comments: string[] = [];
    stubTapd(w, {
      addComment: async (id: string, text: string) => { comments.push(text); },
      updateBug: async () => {},
    } as unknown as FakeTapd);
    vi.spyOn(OmpAgent.prototype, "run").mockRejectedValue(new Error("Agent 超时"));
    vi.spyOn(P4Client.prototype, "sync").mockResolvedValue("");
    vi.spyOn(P4Client.prototype, "opened").mockResolvedValue([]);
    vi.spyOn(P4Client.prototype, "revert").mockResolvedValue("");

    await w.processBug(bug); // 第 1 次 → pending
    await w.processBug(bug); // 第 2 次 → pending
    await w.processBug(bug); // 第 3 次 → failed
    expect(comments.length).toBe(1);
    expect(comments[0]).toContain("已尝试 3 次");
    const job = w.store.getJob(bug.id);
    expect(job?.agent_state).toBe("failed");
    expect(job?.attempts).toBe(3);
    expect(JSON.parse(String(job?.retry_evidence)).length).toBe(3);
  });

  it("回归：修复成功只发 Tapd 评论，绝不自动修改单子状态（状态由人工 review/submit 后自行处理）", async () => {
    const w = makeWorker([{ name: "r", path: FAKE_REPO_ROOT, verify_cmds: [] }]);
    const bug = makeBug();
    stubMyBugs(w, [bug]);
    const comments: string[] = [];
    const statusUpdates: Array<Record<string, unknown>> = [];
    stubTapd(w, {
      addComment: async (_id: string, text: string) => { comments.push(text); },
      updateBug: async (_id: string, fields: Record<string, unknown>) => { statusUpdates.push(fields); },
    } as unknown as FakeTapd);

    vi.spyOn(OmpAgent.prototype, "run")
      .mockResolvedValueOnce(makeInvestigation("a.cpp"))
      .mockResolvedValueOnce(makeResult({ changed_files: ["a.cpp"], summary: "修好了" }));
    vi.spyOn(P4Client.prototype, "sync").mockResolvedValue("");
    vi.spyOn(P4Client.prototype, "opened")
      .mockResolvedValueOnce([])
      .mockResolvedValue([
        { depot: "//depot/a.cpp", action: "edit", changelist: "default", type: "text" },
      ]);
    vi.spyOn(P4Client.prototype, "reconcilePreview").mockResolvedValue("");
    vi.spyOn(P4Client.prototype, "createPending").mockResolvedValue(4321);

    vi.spyOn(P4Client.prototype, "diffUnified").mockResolvedValue("--- old\n+++ new\n-old\n+fixed");
    await w.processBug(bug);
    expect(w.store.getJob(bug.id)?.agent_state).toBe("candidate");
    expect(comments).toHaveLength(1);
    expect(comments[0]).toContain("pending changelist: 4321");
    expect(comments[0]).toContain("状态未修改"); // 评文明示状态留给人工
    expect(statusUpdates).toEqual([]); // 一次 updateBug 都不许有
  });

  it("成功后清空重试证据与遗留文件记录", async () => {    const w = makeWorker([{ name: "r", path: FAKE_REPO_ROOT, verify_cmds: [] }]);
    const bug = makeBug();
    stubMyBugs(w, [bug]);
    stubTapd(w, { addComment: async () => {}, updateBug: async () => {} } as unknown as FakeTapd);
    w.store.upsertJob(bug); // 先建行，再预置历史证据（updateJob 对不存在的行是 no-op）
    w.store.updateJob(bug.id, {
      attempts: 1,
      retry_evidence: dumps([{
        attempt: 1, at: "2026-08-11 09:00:00", failure_reason: "上次失败",
        opened_files: ["//depot/a.cpp"], agent_summary: "", manual_assets: [],
      }]),
      last_attempt_files: dumps(["//depot/a.cpp"]),
    });

    const revertCalls: string[][] = [];
    const createPendingCalls: Array<{ desc: string; files?: string[] }> = [];
    vi.spyOn(OmpAgent.prototype, "run")
      .mockResolvedValueOnce(makeInvestigation("a.cpp"))
      .mockResolvedValueOnce(makeResult({ changed_files: ["a.cpp"], summary: "修好了" }));
    vi.spyOn(P4Client.prototype, "sync").mockResolvedValue("");
    vi.spyOn(P4Client.prototype, "opened").mockResolvedValue([
      { depot: "//depot/a.cpp", action: "edit", changelist: "default", type: "text" },
    ]);
    vi.spyOn(P4Client.prototype, "reconcilePreview").mockResolvedValue("");
    vi.spyOn(P4Client.prototype, "revert").mockImplementation(async function (
      this: unknown,
      files: string[],
    ) {
      revertCalls.push(files);
      return "";
    });
    vi.spyOn(P4Client.prototype, "createPending").mockImplementation(
      async (desc: string, files?: string[]) => {
        createPendingCalls.push({ desc, files });
        return 1234;
      },
    );

    vi.spyOn(P4Client.prototype, "diffUnified").mockResolvedValue("--- old\n+++ new\n-old\n+fixed");
    await w.processBug(bug);
    const job = w.store.getJob(bug.id);
    expect(job?.agent_state).toBe("candidate");
    expect(job?.retry_evidence).toBeNull();
    expect(job?.last_attempt_files).toBeNull();
    expect(job?.attempts).toBe(1);
    expect(revertCalls).toEqual([["//depot/a.cpp"]]); // 重试开始时清理了遗留文件
    // 成功路径：createPending 收到 Bug 单描述 + 只含当前 bug 的文件列表
    expect(createPendingCalls).toHaveLength(1);
    expect(createPendingCalls[0].desc).toContain("【b1234007】登录页偶现崩溃");
    expect(createPendingCalls[0].desc).toContain("登录页偶现崩溃");
    expect(createPendingCalls[0].files).toEqual(["//depot/a.cpp"]);
  });

  it("回归：FINAL_RESULT 解析失败但 p4 有打开文件时按事实采纳，不再误判失败（bug 1256834 实例）", async () => {
    const w = makeWorker([{ name: "r", path: FAKE_REPO_ROOT, verify_cmds: [] }]);
    const bug = makeBug();
    stubMyBugs(w, [bug]);
    stubTapd(w, { addComment: async () => {}, updateBug: async () => {} } as unknown as FakeTapd);

    // Agent 实际改了文件（p4 已打开），但最终输出没有可解析的 FINAL_RESULT
    vi.spyOn(OmpAgent.prototype, "run")
      .mockResolvedValueOnce(makeInvestigation("fixed.ts"))
      .mockResolvedValueOnce(
        makeResult({ ok: true, summary: "", raw_output: "一堆没有结构化结果的文本" }),
      );
    vi.spyOn(P4Client.prototype, "sync").mockResolvedValue("");
    let openedCalls = 0;
    vi.spyOn(P4Client.prototype, "opened").mockImplementation(async (cl?: string) => {
      openedCalls += 1;
      if (openedCalls === 1 && cl === "default") return [];
      return [
        { depot: "//depot/fixed.ts", action: "edit", changelist: "default", type: "text" },
        // 编号 changelist 里是别的 bug 的文件，不能混进本次结果
        { depot: "//depot/other.ts", action: "edit", changelist: "737633", type: "text" },
      ].filter((o) => !cl || o.changelist === cl);
    });
    vi.spyOn(P4Client.prototype, "reconcilePreview").mockResolvedValue("");
    const createPendingCalls: Array<{ desc: string; files?: string[] }> = [];
    vi.spyOn(P4Client.prototype, "createPending").mockImplementation(
      async (desc: string, files?: string[]) => {
        createPendingCalls.push({ desc, files });
        return 737999;
      },
    );

    vi.spyOn(P4Client.prototype, "diffUnified").mockResolvedValue("--- old\n+++ new\n-old\n+fixed");
    await w.processBug(bug);
    const job = w.store.getJob(bug.id);
    expect(job?.agent_state).toBe("candidate");
    expect(job?.changelist).toBe(737999);
    expect(createPendingCalls).toHaveLength(1);
    expect(createPendingCalls[0].files).toEqual(["//depot/fixed.ts"]); // 只含 default 文件
    const events = w.store.listEvents(bug.id);
    expect(events.some((e) => String(e.msg).includes("FINAL_RESULT"))).toBe(true);
  });

  it("回归：遗留文件已被并入编号 changelist 时不盲撤（避免误杀其它 bug 的 pending 改动）", async () => {
    const w = makeWorker([{ name: "r", path: FAKE_REPO_ROOT, verify_cmds: [] }]);
    w.config.max_attempts = 2;
    const bug = makeBug();
    stubMyBugs(w, [bug]);
    stubTapd(w, { addComment: async () => {}, updateBug: async () => {} } as unknown as FakeTapd);
    w.store.upsertJob(bug);
    // 上次失败遗留记录里的文件，如今只剩编号 changelist 里的一份（default 已空）
    w.store.updateJob(bug.id, {
      attempts: 1,
      last_attempt_files: dumps(["//depot/gone.ts"]),
      agent_state: "pending",
    });

    const revertCalls: string[][] = [];
    vi.spyOn(OmpAgent.prototype, "run").mockRejectedValue(new Error("模拟失败"));
    vi.spyOn(P4Client.prototype, "sync").mockResolvedValue("");
    vi.spyOn(P4Client.prototype, "opened").mockImplementation(async (cl?: string) => [
      { depot: "//depot/gone.ts", action: "edit", changelist: "737700", type: "text" },
    ].filter((o) => !cl || o.changelist === cl));
    vi.spyOn(P4Client.prototype, "revert").mockImplementation(async (files: string[]) => {
      revertCalls.push(files);
      return "";
    });

    await w.processBug(bug);
    expect(revertCalls).toEqual([]); // default 里没有它 → 不撤
    const job = w.store.getJob(bug.id);
    expect(JSON.parse(String(job?.last_attempt_files))).toEqual([]); // 记录已按 default 实况清空
  });
});

// ---------------------------------------------------------------------------
// ensureOmpModels / effectiveOmpModel：config.yaml omp.provider → ~/.omp/agent/models.yml 注入
// ---------------------------------------------------------------------------
describe("ensureOmpModels", () => {
  it("provider 段完整时写入 models.yml（apiKey 使用 OMP 环境变量名，不含 $，且带 auth: apiKey）", () => {
    const dir = tmpdir();
    const file = path.join(dir, "models.yml");
    const omp: Config["omp"] = {
      provider: {
        id: "custom",
        base_url: "https://gateway.example.com",
        api_key_env: "ANTHROPIC_AUTH_TOKEN",
        auth_header: true,
        model_id: "claude-opus-4-8",
      },
    };
    ensureOmpModels(omp, file);

    const root = yaml.load(fs.readFileSync(file, "utf-8")) as Record<string, any>;
    const p = root.providers.custom;
    expect(p.baseUrl).toBe("https://gateway.example.com");
    expect(p.api).toBe("anthropic-messages");
    expect(p.auth).toBe("apiKey");
    expect(p.apiKey).toBe("ANTHROPIC_AUTH_TOKEN"); // OMP models.yml 环境变量名，不含 $ 前缀
    expect(p.authHeader).toBe(true);
    expect(p.models).toHaveLength(1);
    expect(p.models[0]).toMatchObject({
      id: "claude-opus-4-8",
      reasoning: true,
      input: ["text", "image"],
      contextWindow: 200000,
      maxTokens: 32000,
    });
  });

  it("model_id 带 '/' 时 models.yml 条目取最后一段；自定义参数生效", () => {
    const dir = tmpdir();
    const file = path.join(dir, "models.yml");
    const omp: Config["omp"] = {
      provider: {
        id: "proxy",
        base_url: "https://proxy.example.com",
        api_key: "sk-literal",
        model_id: "proxy/sub-model", // 全限定名写法
        reasoning: false,
        context_window: 100000,
        max_tokens: 8000,
      },
    };
    ensureOmpModels(omp, file);

    const p = (yaml.load(fs.readFileSync(file, "utf-8")) as Record<string, any>).providers.proxy;
    expect(p.apiKey).toBe("sk-literal");
    expect(p.models[0]).toMatchObject({
      id: "sub-model", // 只写裸模型 id，--model 前缀由 effectiveOmpModel 拼
      reasoning: false,
      contextWindow: 100000,
      maxTokens: 8000,
    });
  });

  it("未显式配置 key 时默认引用 OMP_API_KEY（旧环境仅设 PI_API_KEY 时兼容回退）", () => {
    const dir = tmpdir();
    const file = path.join(dir, "models.yml");
    vi.stubEnv("OMP_API_KEY", "");
    vi.stubEnv("PI_API_KEY", "");
    ensureOmpModels({
      provider: {
        id: "proxy",
        base_url: "https://proxy.example.com",
        model_id: "proxy-model",
      },
    }, file);
    expect((yaml.load(fs.readFileSync(file, "utf-8")) as Record<string, any>).providers.proxy.apiKey).toBe("OMP_API_KEY");

    vi.stubEnv("PI_API_KEY", "legacy-env-key");
    ensureOmpModels({
      provider: {
        id: "proxy",
        base_url: "https://proxy.example.com",
        model_id: "proxy-model",
      },
    }, file);
    expect((yaml.load(fs.readFileSync(file, "utf-8")) as Record<string, any>).providers.proxy.apiKey).toBe("PI_API_KEY");
  });

  it("max_tokens 超过 OMP 网关上限时自动钳制为 131072", () => {
    const dir = tmpdir();
    const file = path.join(dir, "models.yml");
    ensureOmpModels({
      provider: {
        id: "custom",
        base_url: "https://gateway.example.com",
        model_id: "glm-5.3",
        max_tokens: 384000,
      },
    }, file);

    const model = (yaml.load(fs.readFileSync(file, "utf-8")) as Record<string, any>).providers.custom.models[0];
    expect(model.maxTokens).toBe(131072);
  });

  it("合并写入时保留已有其它 provider", () => {
    const dir = tmpdir();
    const file = path.join(dir, "models.yml");
    fs.writeFileSync(
      file,
      yaml.dump({ providers: { other: { baseUrl: "https://x" } } }),
    );
    const omp: Config["omp"] = {
      provider: { id: "custom", base_url: "https://gateway", model_id: "m" },
    };
    ensureOmpModels(omp, file);

    const root = yaml.load(fs.readFileSync(file, "utf-8")) as Record<string, any>;
    expect(root.providers.other.baseUrl).toBe("https://x");
    expect(root.providers.custom.baseUrl).toBe("https://gateway");
  });

  it("未配置 provider / 缺 base_url 时不写文件；无 model_id 时仍注册 provider，models 为空", () => {
    const dir = tmpdir();
    const file = path.join(dir, "models.yml");

    ensureOmpModels({}, file); // 无 provider
    expect(fs.existsSync(file)).toBe(false);

    ensureOmpModels(
      { provider: { id: "custom", model_id: "m" } }, // 缺 base_url
      file,
    );
    expect(fs.existsSync(file)).toBe(false);

    ensureOmpModels(
      { provider: { id: "custom", base_url: "https://g" } },
      file,
    );
    const root = yaml.load(fs.readFileSync(file, "utf-8")) as Record<string, any>;
    expect(root.providers.custom.baseUrl).toBe("https://g");
    expect(root.providers.custom.models).toEqual([]);
  });

  it("损坏的原文件不炸：从空结构重建", () => {
    const dir = tmpdir();
    const file = path.join(dir, "models.yml");
    fs.writeFileSync(file, ":\n  - [不是合法 yaml");
    ensureOmpModels(
      { provider: { id: "custom", base_url: "https://g", model_id: "m" } },
      file,
    );
    const root = yaml.load(fs.readFileSync(file, "utf-8")) as Record<string, any>;
    expect(root.providers.custom.baseUrl).toBe("https://g");
  });
});

describe("effectiveOmpModel", () => {
  it("无 provider / 缺 model_id 返回空串", () => {
    expect(effectiveOmpModel({})).toBe("");
    expect(effectiveOmpModel({ provider: { id: "custom" } })).toBe("");
    expect(effectiveOmpModel({ provider: { model_id: "m" } })).toBe("gateway/m");
  });

  it("拼成 <provider>/<model_id>", () => {
    expect(effectiveOmpModel({ provider: { id: "custom", model_id: "claude-opus-4-8" } }))
      .toBe("custom/claude-opus-4-8");
  });

  it("model_id 已带 '/' 时原样返回", () => {
    expect(effectiveOmpModel({ provider: { id: "custom", model_id: "custom/claude-opus-4-8" } }))
      .toBe("custom/claude-opus-4-8");
  });
});

// 回归：MCP 客户端必须先在业务方法里 connect()（listTools 填充 this.tools），
// 之后才能 toolFor() 匹配工具名。旧代码顺序颠倒导致 web 页拉不到 bug。
describe("TapdMcpClient 首次调用可发现工具", () => {
  beforeEach(() => {
    mcpMockState.tools = [
      { name: "tapd_get_bugs", description: "查询缺陷列表", inputSchema: { type: "object", properties: { workspace_id: { type: "number" }, current_owner: { type: "string" }, limit: { type: "number" }, page: { type: "number" } } } },
      { name: "tapd_update_bug", description: "更新缺陷", inputSchema: { type: "object", properties: { workspace_id: { type: "number" }, id: { type: "string" } } } },
    ];
    mcpMockState.callResult = {
      content: [{ type: "text", text: JSON.stringify([{ id: "1001", title: "测试缺陷", workspace_id: "12345678", status: "new" }]) }],
    };
  });

  it("listBugs 首次调用（无前置 connect）就能匹配工具并解析列表", async () => {
    const client = new TapdMcpClient("12345678", { transport: "stdio" });
    const bugs = await client.listBugs("me");
    expect(bugs).toHaveLength(1);
    expect(bugs[0].id).toBe("1001");
    expect(bugs[0].title).toBe("测试缺陷");
  });

  it("getBug 首次调用也能工作", async () => {
    const client = new TapdMcpClient("12345678", { transport: "stdio" });
    const bug = await client.getBug("1001");
    expect(bug.id).toBe("1001");
  });

  it("工具不可用时给出含可用清单的报错", async () => {
    mcpMockState.tools = [];
    const client = new TapdMcpClient("12345678", { transport: "stdio" });
    await expect(client.listBugs("me")).rejects.toThrow(/未找到适配 list_bugs/);
  });

  it("通过 TAPD MCP 把描述图片路径解析为 300 秒临时 URL", async () => {
    mcpMockState.tools = [{
      name: "tapd_get_image_url",
      description: "获取图片 URL",
      inputSchema: {
        type: "object",
        properties: { workspace_id: { type: "number" }, image_path: { type: "string" } },
      },
    }];
    mcpMockState.callResult = {
      structuredContent: { result: { data: { download_url: "https://tapd.example/temp.png?expires=300" } } },
      content: [],
    } as never;
    const client = new TapdMcpClient("12345678", { transport: "stdio" });
    const bug = makeBug({ description: '<p>现象</p><img src="/tfl/captures/a.png">' });

    const media = await client.resolveMediaInputs(bug);

    expect(mcpMockState.calledTools).toContain("tapd_get_image_url");
    expect(media).toEqual([{ kind: "image", url: "https://tapd.example/temp.png?expires=300" }]);
  });

  it("getComments 与 getAttachments 拉取全量评论及非媒体日志附件，并解析 preview_attachments 预览地址", async () => {
    mcpMockState.tools = [
      {
        name: "tapd_get_comments",
        description: "获取评论",
        inputSchema: { type: "object", properties: { workspace_id: { type: "number" }, entry_id: { type: "string" }, entry_type: { type: "string" } } },
      },
      {
        name: "tapd_get_attachments",
        description: "获取附件",
        inputSchema: { type: "object", properties: { workspace_id: { type: "number" }, entity_id: { type: "string" }, entity_type: { type: "string" } } },
      },
      {
        name: "tapd_get_attachment_download_url",
        description: "获取附件下载链接",
        inputSchema: { type: "object", properties: { workspace_id: { type: "number" }, id: { type: "string" }, filename: { type: "string" } } },
      },
    ];
    const client = new TapdMcpClient("12345678", { transport: "stdio" });

    mcpMockState.callResult = {
      structuredContent: {
        result: {
          data: [
            { Comment: { id: "c1", author: "QA", description: "<p>补充日志线索</p>" } },
            { Comment: { id: "c2", author: "jenkins.nami", description: "CI build #1" } },
          ],
        },
      },
      content: [],
    } as never;
    const comments = await client.getComments("1001");
    expect(comments).toHaveLength(2);
    expect(comments[0]).toMatchObject({ author: "QA" });

    mcpMockState.callResult = {
      structuredContent: {
        result: {
          data: [
            { Attachment: { id: "a1", filename: "crash.log", content_type: "text/plain" } },
            { Attachment: { id: "a2", filename: "shot.png", content_type: "image/png" } },
          ],
        },
      },
      content: [],
    } as never;
    const attachments = await client.getAttachments("1001");
    expect(attachments.map((a) => a.name)).toEqual(["crash.log", "shot.png"]);

    mcpMockState.callResult = {
      structuredContent: {
        result: { data: { download_url: "https://file.tapd.cn/tmp/video.mp4?salt=ok" } },
      },
      content: [],
    } as never;
    const bug = makeBug({
      description: '<video src="https://file.tapd.cn/12345678/attachments/preview_attachments/998877/bug_description"></video>',
      raw: {
        description: '<video src="https://file.tapd.cn/12345678/attachments/preview_attachments/998877/bug_description"></video>',
        attachments: [{ id: "a1", name: "crash.log", url: "" }],
      },
    });
    const media = await client.resolveMediaInputs(bug);
    expect(mcpMockState.calledTools).toContain("tapd_get_attachment_download_url");
    expect(media).toEqual([{ kind: "video", url: "https://file.tapd.cn/tmp/video.mp4?salt=ok" }]);
  });

  it("优先调用 tapd_mini_get_attachments(entry_id) 与 tapd_mini_get_attachment_download_url，并严格过滤跨单附件", async () => {
    mcpMockState.tools = [
      {
        name: "tapd_get_attachments",
        description: "标准附件（传 entity_id）",
        inputSchema: { type: "object", properties: { workspace_id: { type: "number" }, entity_id: { type: "string" } } },
      },
      {
        name: "tapd_mini_get_attachments",
        description: "按 entry_id 筛选附件",
        inputSchema: { type: "object", properties: { workspace_id: { type: "number" }, entry_id: { type: "string" } } },
      },
      {
        name: "tapd_mini_get_attachment_download_url",
        description: "走 /attachments/down",
        inputSchema: { type: "object", properties: { workspace_id: { type: "number" }, id: { type: "string" } } },
      },
    ];
    mcpMockState.calledTools = [];
    const client = new TapdMcpClient("12345678", { transport: "stdio" });
    mcpMockState.callResult = {
      structuredContent: {
        result: {
          data: [
            { Attachment: { id: "a1", entry_id: "1001", filename: "mine.log", content_type: "text/plain" } },
            { Attachment: { id: "a2", entry_id: "9999", filename: "other_bug.log", content_type: "text/plain" } },
          ],
        },
      },
      content: [],
    } as never;
    const attachments = await client.getAttachments("1001");
    expect(mcpMockState.calledTools).toContain("tapd_mini_get_attachments");
    expect(mcpMockState.calledTools).not.toContain("tapd_get_attachments");
    expect(attachments.map((a) => a.name)).toEqual(["mine.log"]);

    mcpMockState.callResult = {
      structuredContent: {
        result: { Attachment: { download_url: "https://file.tapd.cn/attachments/tmp_download/mine" } },
      },
      content: [],
    } as never;
    const url = await client.resolveAttachmentDownloadUrl({ id: "a1", name: "mine.log", url: "" });
    expect(mcpMockState.calledTools).toContain("tapd_mini_get_attachment_download_url");
    expect(url).toBe("https://file.tapd.cn/attachments/tmp_download/mine");
  });
});

describe("TapdMcpClient 超时/断连后不复用卡死的连接", () => {
  beforeEach(() => {
    mcpMockState.tools = [
      { name: "tapd_get_bugs", description: "查询缺陷列表", inputSchema: { type: "object", properties: { workspace_id: { type: "number" } } } },
      { name: "tapd_get_image_url", description: "获取图片 URL", inputSchema: { type: "object", properties: { workspace_id: { type: "number" }, image_path: { type: "string" } } } },
    ];
    mcpMockState.callResult = { content: [{ type: "text", text: JSON.stringify([{ id: "1001", title: "测试缺陷" }]) }] };
    mcpMockState.callErrors = [];
    mcpMockState.closed = 0;
    mcpMockState.connects = 0;
  });

  it.each([
    ["超时", new McpError(ErrorCode.RequestTimeout, "Request timed out")],
    ["断连", new McpError(ErrorCode.ConnectionClosed, "Connection closed")],
  ])("普通调用%s：关闭旧连接（结束子进程），下一次调用自动重连", async (_label, error) => {
    const client = new TapdMcpClient("12345678", { transport: "stdio" });
    mcpMockState.callErrors = [error];
    await expect(client.listBugs("me")).rejects.toThrow();
    expect(mcpMockState.closed).toBe(1);

    const bugs = await client.listBugs("me");
    expect(bugs.map((bug) => bug.id)).toEqual(["1001"]);
    expect(mcpMockState.connects).toBe(2);
  });

  it("媒体等短时限调用超时不掐断连接（并行解析允许个别超时）", async () => {
    const client = new TapdMcpClient("12345678", { transport: "stdio" });
    mcpMockState.callErrors = [new McpError(ErrorCode.RequestTimeout, "Request timed out")];
    const bug = makeBug({ description: '<p>现象</p><img src="/tfl/captures/a.png">' });

    await client.resolveMediaInputs(bug);
    await client.listBugs("me");

    expect(mcpMockState.closed).toBe(0);
    expect(mcpMockState.connects).toBe(1);
  });

  it("工具自身报错（非连接问题）不重连", async () => {
    const client = new TapdMcpClient("12345678", { transport: "stdio" });
    mcpMockState.callErrors = [new McpError(ErrorCode.InvalidParams, "bad params")];
    await expect(client.listBugs("me")).rejects.toThrow(/bad params/);
    await client.listBugs("me");
    expect(mcpMockState.closed).toBe(0);
    expect(mcpMockState.connects).toBe(1);
  });

  it("重新同步时 resetTapdClients 会关闭旧连接，而不是只丢引用（否则遗留 MCP 子进程）", async () => {
    const w = makeWorker();
    w.config.tapd = { backend: "mcp", mcp: { transport: "stdio" } };
    const client = (w as unknown as { tapd: (ws: unknown) => TapdMcpClient }).tapd(w.config.workspaces[0]);
    await client.listBugs("me");

    w.resetTapdClients();
    await vi.waitFor(() => expect(mcpMockState.closed).toBe(1));
  });
});

describe("web 前端 bug_id 内插引号", () => {
  const html = fs.readFileSync(
    path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src", "web", "static", "index.html"),
    "utf-8",
  );

  it("actRetry/actSkip/actRestore 的 onclick 用引号包裹 bug_id（防 >2^53 被舍入成别的 bug）", () => {
    expect(html).toContain("actRetry('${job.bug_id}')");
    expect(html).toContain("actSkip('${job.bug_id}')");
    expect(html).toContain("actRestore('${job.bug_id}')");
    expect(html).not.toMatch(/act(Retry|Skip|Restore)\(\$\{job\.bug_id\}\)/);
  });

  it("跳过状态显示恢复入口，并在操作成功后等待刷新完成", () => {
    expect(html).toContain("job.agent_state === 'skipped'");
    expect(html).toContain("↻ 恢复为待处理");
    expect(html).toContain("async function actRestore(id)");
    expect(html).toMatch(/async function actSkip[\s\S]*?await refresh\(\)/);
    expect(html).toMatch(/async function actRestore[\s\S]*?await refresh\(\)/);
  });

  it("files/manual_assets/retry_evidence 用 parseArr 容错解析（防字面 'null' 导致 .length 崩溃）", () => {
    expect(html).toMatch(/parseArr\(job\.files\)/);
    expect(html).toMatch(/parseArr\(job\.manual_assets\)/);
    expect(html).toMatch(/parseArr\(job\.retry_evidence\)/);
    // 旧的裸 JSON.parse 必须移除
    expect(html).not.toContain("JSON.parse(job.files");
    expect(html).not.toContain("JSON.parse(job.manual_assets");
  });

  it("顶部有「重试全部失败」按钮并调 retry-failed 接口", () => {
    expect(html).toContain('id="btnRetryFailed"');
    expect(html).toContain("/api/retry-failed");
  });

  it("展示候选/验证/评审状态、质量指标，并可提交人工反馈", () => {
    expect(html).toContain("review_pending");
    expect(html).toContain("candidate_partial");
    expect(html).toContain("blocked_workspace");
    expect(html).toContain("stCandidatePrecision");
    // 旧人工接受口径（历史原样接受率/历史接受率）已随旧架构移除
    expect(html).not.toContain("stAcceptance");
    expect(html).not.toContain("stPrecision");
    expect(html).not.toContain("历史原样接受率");
    expect(html).not.toContain("历史接受率");
    expect(html).toContain("/api/bugs/${id}/feedback");
    expect(html).toContain("accepted_unchanged");
    expect(html).toContain("rejected_wrong_root_cause");
    expect(html).toContain("reopened");
  });

  it("SSE 刷新不替换正在编辑的人工结论控件，并保留表单草稿", () => {
    expect(html).toContain("function feedbackEditorActive()");
    expect(html).toContain("let FEEDBACK_EDITING = false");
    expect(html).toMatch(/detailBody['"]\)\.addEventListener\(['"]pointerdown['"]/);
    expect(html).toMatch(/FEEDBACK_EDITING \|\| isFeedbackEditor\(document\.activeElement\)/);
    expect(html).toMatch(/sameJob && feedbackEditorActive\(\)/);
    expect(html).toContain("function feedbackDraft()");
    expect(html).toContain("restoreFeedbackDraft(draft)");
    expect(html).toMatch(/const selectedId = SELECTED_ID;[\s\S]*SELECTED_ID === selectedId/);
  });

  it("顶部有「清除并重新同步」按钮并调 resync 接口（含确认弹窗与进行中状态）", () => {
    expect(html).toContain('id="btnResync"');
    expect(html).toContain("/api/resync");
    expect(html).toMatch(/btnResync[\s\S]{0,600}confirm\(/); // 破坏性操作必须有确认
    expect(html).toContain("同步中"); // 防重复点击的禁用态文案
  });

  it("清除并重新同步仅非运行状态可用（运行中禁用 + 点击防线）", () => {
    // renderStatus 按控制态禁用
    expect(html).toMatch(/rs\.disabled = running/);
    // 点击处理器里再守一道（防 SSE 快照延迟竞态）
    expect(html).toMatch(/st0\.control === 'running'/);
    expect(html).toContain("请先「⏹ 关闭」停止自动处理");
  });

  it("api() 捕获网络错误并给出可见提示（回归：服务器重启窗口期点击毫无反馈）", () => {
    expect(html).toMatch(/catch \(e\) \{[\s\S]{0,600}\/\/ 服务器不可达[\s\S]{0,200}toast\('无法连接服务器/);
    expect(html).toContain("function toast(");
  });

  it("api() 有超时并明确提示（回归：服务端冻结时「同步中…」永远不结束且无任何报错）", () => {
    expect(html).toMatch(/async function api\(path, method='GET', body, timeoutMs=API_TIMEOUT_MS\)/);
    expect(html).toMatch(/setTimeout\(\(\) => ctrl\.abort\(\), timeoutMs\)/);
    expect(html).toMatch(/if \(ctrl\.signal\.aborted\) \{\s*toast\(`服务器/);
    // 重新同步要逐个 workspace 真实重拉 Tapd，单独给更长时限
    expect(html).toMatch(/api\('\/api\/resync', 'POST', \{\}, 600000\)/);
  });

  it("401 有补救入口：提示输入 token、记住并带参重载（回归：token 不匹配时 alert 死胡同）", () => {
    expect(html).not.toContain("alert('未授权");
    expect(html).toMatch(/401[\s\S]{0,400}prompt\('Web 管理台 token/);
    expect(html).toMatch(/localStorage\.setItem\('tapd_token'/);
  });

  it("成功请求后持久化 token，页面标题显示运行版本", () => {
    expect(html).toContain("// 请求成功 = 当前 token 有效，记住它");
    expect(html).toContain('id="verBadge"');
  });

  // 回归：顶部栏曾用 overflow-x 横向滚动来「保持单行」，长指标/窄窗口下需要拖动才能看到操作按钮。
  // 现改为按可用宽度自适应压缩（间距/标签/图标/折叠），恒为一行且不裁切内容。
  it("顶部栏单行自适应：不用横向滚动也不裁切，按宽度分档压缩", () => {
    expect(html).toMatch(/header \{[^}]*flex-wrap: nowrap/);
    expect(html).not.toMatch(/header \{[^}]*overflow/);   // 不靠滚动/裁切伪装适配
    expect(html).toContain("header .stats { display: contents; }");            // 宽档：两组统计都是 header 的直接 flex 项
    expect(html).toContain("header .stat .lb-short { display: none; }");       // 宽档用完整标签
    expect(html).toContain("header .actions > button .tx { display: none; }"); // 窄档按钮退化为图标
    expect(html).toContain("header.stats-open #statsQuality { display: flex; }");
    expect(html).toContain("header.stats-open .stats { display: flex; }");     // 更窄：统计折进可展开面板
    // 旧的多排假设：h1 独占整行 / stats 变 2 列网格 / actions 换行并拉满宽度
    expect(html).not.toMatch(/header\s+h1\s*\{[^}]*width:\s*100%/);
    expect(html).not.toMatch(/header \{[^}]*flex-wrap:\s*wrap/);
    // 所有断点里唯一允许换行的只有弹出面板内的统计分组（面板是下拉层，不是顶部栏那一排）
    for (const block of html.match(/@media[^{]*\{(?:[^{}]|\{[^{}]*\})*\}/g) ?? []) {
      for (const rule of block.match(/[^{}]+\{[^{}]*flex-wrap:\s*wrap[^{}]*\}/g) ?? []) {
        expect(rule).toMatch(/(#statsQuality|\.stat-group)\s*\{/);
      }
    }
  });

  it("顶部栏文字与按钮不被压缩折行，主区改由 flex 填满（不再按顶部栏像素高度硬算）", () => {
    expect(html).toMatch(/header \{[^}]*flex: 0 0 auto/);
    expect(html).toContain("header > *, header .stat-group { flex: 0 0 auto; }");
    expect(html).toMatch(/header[^{]*\.stat[^{]*\{[^}]*white-space: nowrap/);
    expect(html).toMatch(/header[^{]*\.actions > button[^{]*\{[^}]*white-space: nowrap/);
    expect(html).toMatch(/body \{[^}]*height: 100vh[^}]*flex-direction: column/);
    expect(html).toMatch(/main\.layout \{[^}]*flex: 1[^}]*min-height: 0/);
    expect(html).not.toMatch(/main\.layout \{[^}]*height:\s*calc\(100vh/);
  });

  it("紧凑表示的语义兜底：统计有完整 title，按钮有图标 + title/aria-label，动态文案只改 .tx", () => {
    const headerHtml = html.slice(html.indexOf("<header>"), html.indexOf("</header>"));
    const stats = headerHtml.match(/<span class="stat" title="[^"]+">/g) ?? [];
    expect(stats.length).toBe(10);                       // 10 个统计全部带完整含义 tooltip
    // 回归：简写档隐藏 .lb-full，每个统计都必须有 .lb-short，否则「待处理/失败」会丢标签
    expect(headerHtml.match(/class="lb-short"/g)?.length).toBe(10);
    expect(headerHtml).toContain('class="lb-full">待处理</span><span class="lb-short">待处理');
    expect(headerHtml).toContain('class="lb-full">失败</span><span class="lb-short">失败');
    const acts = headerHtml.match(/<button id="btn(?:Settings|Start|Pause|Resume|Stop|RetryFailed|Resync)"[\s\S]*?<\/button>/g) ?? [];
    expect(acts.length).toBe(7);                         // 全部操作都在顶部栏
    for (const b of acts) {
      expect(b).toMatch(/title="[^"]+"/);
      expect(b).toMatch(/aria-label="[^"]+"/);
      expect(b).toContain('class="ic"');
      expect(b).toContain('class="tx"');
    }
    expect(headerHtml).toMatch(/id="btnStatsToggle"[^>]*aria-label="统计指标"[^>]*aria-controls="headerStats"[^>]*aria-expanded="false"/);
    expect(headerHtml).toContain('id="headerStats"');
    // 动态文案（重试全部失败 (N) / 同步中）只替换 .tx，不能整块 textContent 抹掉图标 span；
    // 图标态下 aria-label 是读屏唯一文案来源，必须同步更新
    expect(html).toContain("function setBtnText(btn, text)");
    expect(html).toMatch(/const tx = btn\.querySelector\('\.tx'\)/);
    expect(html).toMatch(/btn\.setAttribute\('aria-label', text\)/);
    expect(html).toMatch(/setBtnText\(bf, failedN/);
    expect(html).toMatch(/setBtnText\(btn, '同步中…'\)/);
    expect(html).not.toMatch(/bf\.textContent =|btn\.textContent = '⟳/);
  });
});

// ---------------------------------------------------------------------------
// provider 不可用：分类 / 全局持久冷却 / 历史误阻塞恢复
// ---------------------------------------------------------------------------
describe("provider 不可用分类、全局冷却与历史误阻塞恢复", () => {
  it("classifyProviderFailure：额度优先于 429，鉴权次之，其余归 transient", () => {
    // 真实报文形态：先命中的必须是 quota，否则 429 会被当成短期限流反复重试
    expect(classifyProviderFailure(
      'Pi provider error: 429 {"error":{"message":"API Key 额度已用完，请使用还有额度的Key"}}',
    )).toBe("quota");
    // 泛词回归：rate limit exceeded 不能被 quota 的泛词吃掉（否则会错误长冷却）
    expect(classifyProviderFailure("Pi provider error: 429 rate limit exceeded")).toBe("transient");
    expect(classifyProviderFailure("Pi provider error: 429 Too Many Requests")).toBe("transient");
    // 泛「不足」回归：403 权限不足必须先被判成 auth，而不是 quota
    expect(classifyProviderFailure("Pi provider error: 403 权限不足")).toBe("auth");
    // 数字词边界回归：request_id/code 里的 4031 不能被当成 401/403
    expect(classifyProviderFailure("Pi provider error: request_id=req_4031af code4031")).toBe("transient");
    expect(classifyProviderFailure("Pi provider error: 401 Unauthorized invalid api key")).toBe("auth");
    // 明确的额度措辞仍要判 quota
    expect(classifyProviderFailure("Pi provider error: insufficient_quota")).toBe("quota");
    expect(classifyProviderFailure('Pi provider error: {"error":{"type":"insufficient_quota"}}')).toBe("quota");
    expect(classifyProviderFailure("Pi provider error: 402 payment required")).toBe("quota");
    // 无明确信号的按瞬时处理
    expect(classifyProviderFailure("Pi provider error: 503 Service Unavailable")).toBe("transient");
    expect(classifyProviderFailure("Pi provider error: socket hang up")).toBe("transient");
  });

  it("providerCooldownMs：有界指数退避；quota/auth 长冷却且都封顶", () => {
    expect(providerCooldownMs("transient", 1)).toBe(30_000);
    expect(providerCooldownMs("transient", 2)).toBe(60_000);
    expect(providerCooldownMs("transient", 99)).toBe(10 * 60_000); // 上限：不会无限增长
    expect(providerCooldownMs("quota", 1)).toBe(15 * 60_000);
    expect(providerCooldownMs("auth", 1)).toBe(15 * 60_000);
    expect(providerCooldownMs("quota", 99)).toBe(2 * 60 * 60_000);
    // 非法 failures 也要退化成最短退避，而不是 NaN 冷却
    expect(providerCooldownMs("transient", Number.NaN)).toBe(30_000);
    expect(providerCooldownMs("transient", 0)).toBe(30_000);
  });

  it("isRecoverableProviderBlock：只认显式 provider 错误，并排除任何工作区/P4/Git 证据", () => {
    const providerReason = 'OMP provider error: 429 {"error":{"message":"API Key 额度已用完"}}';
    expect(isRecoverableProviderBlock(providerReason)).toBe(true);
    expect(isRecoverableProviderBlock('Pi provider error: 429 {"error":{"message":"历史记录"}}')).toBe(true);
    // 含 cleanup / P4 / Git 二次证据的一律不许恢复（可能混入真实遗留改动）
    expect(isRecoverableProviderBlock(`${providerReason}；Git 自动分支清理失败`)).toBe(false);
    expect(isRecoverableProviderBlock(`${providerReason}；P4 服务当前不可用`)).toBe(false);
    expect(isRecoverableProviderBlock("default changelist 不干净: //depot/OtherBug.ts")).toBe(false);
    expect(isRecoverableProviderBlock("P4 精确同步超时(600s)")).toBe(false);
    expect(isRecoverableProviderBlock("Git 工作区存在未提交改动")).toBe(false);
    expect(isRecoverableProviderBlock("default changelist 存在未登记的本地改动")).toBe(false);
    // 刻意不匹配泛化的 stopReason=error（无法区分 provider 与其它异常）
    expect(isRecoverableProviderBlock("OMP provider returned stopReason=error")).toBe(false);
    expect(isRecoverableProviderBlock("")).toBe(false);
    expect(isRecoverableProviderBlock(undefined)).toBe(false);
    // 词边界：模型文本里的 async 不能被当成 p4 sync 证据而漏恢复
    expect(isRecoverableProviderBlock(`${providerReason} 随后用 async 复核`)).toBe(true);
  });

  it("provider 429 额度耗尽：转 provider_unavailable、不消耗修复尝试、不标工作区阻塞、写持久冷却", async () => {
    const w = makeWorker([{ name: "r", path: FAKE_REPO_ROOT, verify_cmds: [] }]);
    w.config.max_attempts = 2;
    const bug = makeBug();
    stubMyBugs(w, [bug]);
    stubTapd(w, { addComment: async () => {} } as unknown as FakeTapd);
    vi.spyOn(P4Client.prototype, "opened").mockResolvedValue([]);
    vi.spyOn(OmpAgent.prototype, "run").mockRejectedValue(new ProviderUnavailableError(
      'OMP provider error: 429 {"error":{"message":"API Key 额度已用完，请使用还有额度的Key"}}',
      "quota",
    ));

    await w.processBug(bug);

    const job = w.store.getJob(bug.id);
    expect(job?.agent_state).toBe("provider_unavailable");      // 非终态，可自动重试
    expect(job?.agent_state).not.toBe("blocked_workspace");
    expect(Number(job?.attempts ?? -1)).toBe(0);                 // 不消耗普通修复尝试
    expect(String(job?.failure_reason)).toContain("额度已用完");

    const cooldown = w.store.activeProviderCooldown();
    expect(cooldown?.kind).toBe("quota");
    expect(Number(cooldown?.failures)).toBe(1);
    expect(Number(cooldown?.until_ms)).toBeGreaterThan(Date.now());

    // 必须给出明确的人工恢复提示（额度问题不能静默停机）
    const events = w.store.listEvents(bug.id);
    expect(events.some((e) => String(e.msg).includes("Key"))).toBe(true);
    expect(events.some((e) => e.level === "error")).toBe(true);
  });

  it("transient provider 故障：连续失败时退避翻倍且有界；冷却期内入口不再开始尝试", async () => {
    const w = makeWorker([{ name: "r", path: FAKE_REPO_ROOT, verify_cmds: [] }]);
    const bug = makeBug();
    stubMyBugs(w, [bug]);
    stubTapd(w, { addComment: async () => {} } as unknown as FakeTapd);
    vi.spyOn(P4Client.prototype, "opened").mockResolvedValue([]);
    const run = vi.spyOn(OmpAgent.prototype, "run").mockRejectedValue(
      new ProviderUnavailableError("OMP provider error: 429 Too Many Requests", "transient"),
    );

    await w.processBug(bug);
    expect(run).toHaveBeenCalledTimes(1);
    expect(Number(w.store.peekProviderCooldown()?.failures)).toBe(1);
    expect(providerCooldownMs("transient", 1)).toBe(30_000);

    // 模拟冷却到期（记录保留 → 失败计数延续，体现退避翻倍）
    w.store.setProviderCooldown({
      until_ms: Date.now() - 1, kind: "transient", reason: "限流", failures: 1,
    });
    await w.processBug(bug);
    expect(run).toHaveBeenCalledTimes(2);
    expect(Number(w.store.peekProviderCooldown()?.failures)).toBe(2);

    // 冷却生效后连直接调用 processBug 也不能开始新尝试（不绕过 provider 冷却）
    await w.processBug(bug);
    expect(run).toHaveBeenCalledTimes(2);
    expect(Number(w.store.peekProviderCooldown()?.failures)).toBe(2);
    expect(w.store.getJob(bug.id)?.agent_state).toBe("provider_unavailable");
  });

  it("provider 成功响应后清零退避计数（下次偶发故障从最短退避开始）", async () => {
    const w = makeWorker();
    const bug = makeBug({ id: "1123456780001254295" });
    w.store.upsertJob(bug, { agent_state: "pending" });
    // 前一轮留下较长的退避计数
    w.store.setProviderCooldown({
      until_ms: Date.now() - 1, kind: "transient", reason: "限流", failures: 5,
    });

    // provider 正常响应但业务失败 → 说明 provider 可用，计数必须归零
    (w as unknown as { resetProviderBackoffAfterSuccess(): void }).resetProviderBackoffAfterSuccess();

    expect(w.store.peekProviderCooldown()).toBeNull();
    expect(w.store.activeProviderCooldown()).toBeNull();
    expect(w.store.listEvents().some((e) => String(e.msg).includes("退避计数归零"))).toBe(true);
  });

  it("不在 Tapd「我的」列表里的 provider_unavailable 单，冷却结束后仍会被重新领取", async () => {
    const w = makeWorker([{ name: "r", path: FAKE_REPO_ROOT, verify_cmds: [] }]);
    const bug = makeBug();
    stubMyBugs(w, []); // Tapd 列表为空（改派/翻页遗漏）：只能靠本地记录恢复
    stubTapd(w, { addComment: async () => {} } as unknown as FakeTapd);
    w.store.upsertJob(bug, { agent_state: "provider_unavailable", failure_reason: "Pi provider error: 429" });
    w.store.setProviderCooldown({
      until_ms: Date.now() + 60_000, kind: "transient", reason: "限流", failures: 1,
    });

    // 冷却期内不领取（不空撞 provider）
    expect(await w.fetchActionable()).toEqual([]);

    // 冷却到期：非终态的 provider_unavailable 必须被重新纳入队列
    w.store.setProviderCooldown({
      until_ms: Date.now() - 1, kind: "transient", reason: "限流", failures: 1,
    });
    const actionable = await w.fetchActionable();
    expect(actionable.map((b) => b.id)).toContain(bug.id);
  });

  it("现有 v3 库没有 settings 表时仍可打开（CREATE IF NOT EXISTS），历史任务可被恢复", () => {
    const dir = tmpdir();
    const dbPath = path.join(dir, "legacy-v3.db");
    // 复刻真实库形态：v3、有 jobs/control/events、没有 settings 表
    const raw = new Database(dbPath);
    raw.exec(`
      CREATE TABLE control (id INTEGER PRIMARY KEY CHECK (id = 1), state TEXT NOT NULL, updated_at TEXT);
      CREATE TABLE jobs (
        bug_id INTEGER PRIMARY KEY, workspace_id TEXT, title TEXT, priority TEXT,
        priority_label TEXT, tapd_status TEXT, agent_state TEXT, changelist INTEGER,
        generated_description TEXT, files TEXT, manual_assets TEXT, failure_reason TEXT,
        agent TEXT, model TEXT, attempts INTEGER DEFAULT 0, retry_evidence TEXT,
        last_attempt_files TEXT, admission_score INTEGER, investigation TEXT,
        verification TEXT, review_findings TEXT, started_at TEXT, finished_at TEXT
      );
      CREATE TABLE events (id INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT, level TEXT, bug_id INTEGER, msg TEXT);
      INSERT INTO control(id, state) VALUES (1, 'stopped');
      INSERT INTO jobs(bug_id, agent_state, failure_reason, attempts)
        VALUES (1234567890123456789, 'blocked_workspace', 'Pi provider error: 429 额度已用完', 0);
    `);
    raw.pragma("user_version = 3");
    raw.close();

    const store = new StateStore(dbPath); // 未 bump SCHEMA_VERSION：旧库必须继续可打开
    try {
      // 历史 job 仍可读，且能被判定为可恢复的 provider 误阻塞
      const jobs = store.listJobs("blocked_workspace");
      expect(jobs.length).toBe(1);
      expect(isRecoverableProviderBlock(jobs[0].failure_reason)).toBe(true);
      // settings 表由初始化路径的 CREATE TABLE IF NOT EXISTS 建出，冷却可直接持久化
      expect(store.activeProviderCooldown()).toBeNull();
      store.setProviderCooldown({ until_ms: Date.now() + 1_000, kind: "quota", reason: "额度", failures: 1 });
      expect(store.activeProviderCooldown()?.kind).toBe("quota");
    } finally {
      store.close();
    }
  });

  it("全局冷却阻止同批工单级联调用同一个不可用 provider", async () => {
    const w = makeWorker([{ name: "r", path: FAKE_REPO_ROOT, verify_cmds: [] }]);
    const first = makeBug({ id: "1123456780001254287" });
    const second = makeBug({ id: "1123456780001254288" });
    stubMyBugs(w, [first, second]);
    stubTapd(w, { addComment: async () => {} } as unknown as FakeTapd);
    vi.spyOn(P4Client.prototype, "opened").mockResolvedValue([]);
    const run = vi.spyOn(OmpAgent.prototype, "run").mockRejectedValue(
      new ProviderUnavailableError("OMP provider error: 429 Too Many Requests", "transient"),
    );

    expect(await w.processNext()).toBe(true);       // 第一单撞上 provider 故障
    expect(run).toHaveBeenCalledTimes(1);
    // 冷却生效：不再领任务，第二单不会被继续喂给同一个不可用 provider
    expect(await w.fetchActionable()).toEqual([]);
    expect(await w.processNext()).toBe(false);
    expect(run).toHaveBeenCalledTimes(1);
    expect(w.store.getJob(second.id)?.agent_state ?? "pending").toBe("pending");
  });

  it("provider 冷却跨进程持久，到期不再拦截但保留退避计数", () => {
    const dir = tmpdir();
    const dbPath = path.join(dir, "state.db");
    const opened = new StateStore(dbPath);
    opened.setProviderCooldown({
      until_ms: Date.now() + 60_000, kind: "quota", reason: "额度已用完", failures: 3,
    });
    opened.close();

    const reopened = new StateStore(dbPath);
    try {
      const cooldown = reopened.activeProviderCooldown();
      expect(cooldown?.kind).toBe("quota");
      expect(Number(cooldown?.failures)).toBe(3);
      // 人工解除后必须立刻失效，否则点了重试也没有任何反应
      expect(reopened.clearProviderCooldown()).toBe(true);
      expect(reopened.activeProviderCooldown()).toBeNull();
      // 冷却到期：不再拦截（自动恢复探测），但记录保留以便计数继续增长
      reopened.setProviderCooldown({
        until_ms: Date.now() - 1_000, kind: "transient", reason: "限流", failures: 2,
      });
      expect(reopened.activeProviderCooldown()).toBeNull();
      expect(Number(reopened.peekProviderCooldown()?.failures)).toBe(2);
    } finally {
      reopened.close();
    }
  });

  it("人工重试提前解除 provider 冷却并清零退避", async () => {
    const w = makeWorker([{ name: "r", path: FAKE_REPO_ROOT, verify_cmds: [] }]);
    const bug = makeBug();
    stubMyBugs(w, [bug]);
    stubTapd(w, { addComment: async () => {} } as unknown as FakeTapd);
    vi.spyOn(P4Client.prototype, "opened").mockResolvedValue([]);
    vi.spyOn(OmpAgent.prototype, "run").mockRejectedValue(
      new ProviderUnavailableError("OMP provider error: 429 Too Many Requests", "transient"),
    );
    await w.processBug(bug);
    expect(w.store.activeProviderCooldown()).not.toBeNull();

    expect(await w.retryBug(bug.id)).toBe(true);

    expect(w.store.activeProviderCooldown()).toBeNull();
    expect(w.store.getJob(bug.id)?.agent_state).toBe("pending");
    expect(w.store.listEvents(bug.id).some((e) => String(e.msg).includes("提前解除"))).toBe(true);
  });

  it("「重试全部失败」也重置 provider_unavailable 并解除冷却", () => {
    const w = makeWorker();
    const unavailable = makeBug({ id: "1123456780001254287" });
    const failed = makeBug({ id: "1123456780001254288" });
    const untouched = makeBug({ id: "1123456780001254289" });
    w.store.upsertJob(unavailable, { agent_state: "provider_unavailable", failure_reason: "Pi provider error: 429" });
    w.store.upsertJob(failed, { agent_state: "failed", failure_reason: "评审未通过" });
    w.store.upsertJob(untouched, { agent_state: "accepted" });
    w.store.setProviderCooldown({ until_ms: Date.now() + 600_000, kind: "quota", reason: "额度", failures: 2 });

    expect(w.retryAllFailed()).toBe(2);

    expect(w.store.getJob(unavailable.id)?.agent_state).toBe("pending");
    expect(w.store.getJob(failed.id)?.agent_state).toBe("pending");
    expect(w.store.getJob(untouched.id)?.agent_state).toBe("accepted");
    expect(w.store.activeProviderCooldown()).toBeNull();
  });

  it("启动对账：恢复历史误判为 blocked_workspace 的 provider 任务，真实工作区阻塞保持不动", () => {
    const w = makeWorker();
    const providerBlocked = makeBug({ id: "1123456780001254290" });
    const cleanupBlocked = makeBug({ id: "1123456780001254291" });
    const p4Blocked = makeBug({ id: "1123456780001254292" });
    const broadMatch = makeBug({ id: "1123456780001254293" });
    w.store.upsertJob(providerBlocked, {
      agent_state: "blocked_workspace", attempts: 0,
      failure_reason: 'OMP provider error: 429 {"error":{"message":"API Key 额度已用完，请使用还有额度的Key"}}',
    });
    w.store.upsertJob(cleanupBlocked, {
      agent_state: "blocked_workspace", attempts: 0,
      failure_reason: "OMP provider error: 429 额度已用完；Git 自动分支清理失败",
    });
    w.store.upsertJob(p4Blocked, {
      agent_state: "blocked_workspace", attempts: 0,
      failure_reason: "default changelist 不干净: //depot/OtherBug.ts",
    });
    w.store.upsertJob(broadMatch, {
      agent_state: "blocked_workspace", attempts: 0,
      failure_reason: "OMP provider returned stopReason=error",
    });

    const reconcile = () => (w as unknown as { reconcileStaleInProgress(): void }).reconcileStaleInProgress();
    reconcile();

    expect(w.store.getJob(providerBlocked.id)?.agent_state).toBe("pending");
    expect(w.store.getJob(providerBlocked.id)?.failure_reason).toBeNull();
    expect(Number(w.store.getJob(providerBlocked.id)?.attempts ?? -1)).toBe(0); // 不额外消耗尝试
    expect(w.store.getJob(cleanupBlocked.id)?.agent_state).toBe("blocked_workspace");
    expect(w.store.getJob(p4Blocked.id)?.agent_state).toBe("blocked_workspace");
    expect(w.store.getJob(broadMatch.id)?.agent_state).toBe("blocked_workspace");

    // 幂等：重复对账不重复恢复、不重复记事件
    reconcile();
    expect(w.store.getJob(providerBlocked.id)?.agent_state).toBe("pending");
    expect(w.store.listEvents(providerBlocked.id)
      .filter((e) => String(e.msg).includes("已恢复为待处理")).length).toBe(1);
  });

  it("required MCP 预检等编排基础设施错误仍按工作区阻塞处理，不被误当成 provider 故障", async () => {
    const w = makeWorker([{ name: "r", path: FAKE_REPO_ROOT, verify_cmds: [] }]);
    w.config.max_attempts = 2;
    const bug = makeBug();
    stubMyBugs(w, [bug]);
    stubTapd(w, { addComment: async () => {} } as unknown as FakeTapd);
    vi.spyOn(P4Client.prototype, "opened").mockResolvedValue([]);
    vi.spyOn(OmpAgent.prototype, "run").mockRejectedValue(
      new AgentInfrastructureError("required MCP 预检失败: unreal_mcp: 未启用"),
    );

    await w.processBug(bug);

    expect(w.store.getJob(bug.id)?.agent_state).toBe("blocked_workspace");
    expect(w.store.activeProviderCooldown()).toBeNull();          // 不写 provider 冷却
    expect(Number(w.store.getJob(bug.id)?.attempts ?? 0)).toBe(0); // 与原有语义一致
  });

  it("provider 故障叠加 cleanup 失败：任务归工作区阻塞（优先级更高），但 provider 冷却仍必须开启", async () => {
    // 这条专门锁住「provider 健康状态必须取自原始异常」：cleanup 失败会把 failure 替换成
    // WorkspaceBlockedError，若冷却判定跟着 failure 走就会漏开冷却，下一单继续撞死 provider。
    const repo = tmpdir();
    fs.writeFileSync(path.join(repo, "Real.ts"), "export const real = 1;\n");
    const w = makeWorker([{ name: "r", path: repo, verify_cmds: [] }]);
    const bug = makeBug();
    stubMyBugs(w, [bug]);
    stubTapd(w, { addComment: async () => {} } as unknown as FakeTapd);
    vi.spyOn(P4Client.prototype, "sync").mockResolvedValue("");
    // 预检读 default 是空的；编排器预打开后能看到 Real.ts
    vi.spyOn(P4Client.prototype, "opened")
      .mockResolvedValueOnce([])
      .mockResolvedValue([{ depot: "//depot/Real.ts", action: "edit", changelist: "default", type: "text" }]);
    vi.spyOn(P4Client.prototype, "reconcilePreview").mockResolvedValue("");
    vi.spyOn(P4Client.prototype, "edit").mockResolvedValue("");
    // cleanup 撤销失败 → p4CleanupError → 升级为工作区阻塞
    vi.spyOn(P4Client.prototype, "revertUnchanged").mockRejectedValue(new Error("p4 revert 失败"));
    vi.spyOn(OmpAgent.prototype, "run")
      .mockResolvedValueOnce(makeInvestigation("project:Real.ts")) // 调查成功
      .mockRejectedValue(new ProviderUnavailableError("OMP provider error: 429 Too Many Requests", "transient"));

    await w.processBug(bug);

    const job = w.store.getJob(bug.id);
    // 1) 工作区优先级更高：cleanup 没做完，必须人工确认
    expect(job?.agent_state).toBe("blocked_workspace");
    expect(String(job?.failure_reason)).toContain("清理未完成");
    // 2) 但 provider 冷却照样要开（取自原始异常），否则后续工单继续级联撞同一个 provider
    const cooldown = w.store.activeProviderCooldown();
    expect(cooldown).not.toBeNull();
    expect(cooldown?.kind).toBe("transient");
    expect(Number(cooldown?.failures)).toBe(1);
  });

  it("人工重试（明确解除冷却）后，迟到的 provider 错误不得重开冷却（generation 防迟到）", async () => {
    const w = makeWorker([{ name: "r", path: FAKE_REPO_ROOT, verify_cmds: [] }]);
    const bug = makeBug();
    stubMyBugs(w, [bug]);
    stubTapd(w, { addComment: async () => {} } as unknown as FakeTapd);
    vi.spyOn(P4Client.prototype, "opened").mockResolvedValue([]);
    // 真实时序：人工在**模型调用期间**点「重试」（解除冷却、推进 generation），
    // 之后模型调用才带着 provider 错误迟到返回。若在 recordAttemptEnd 里才 retry，
    // 那时冷却已经开过、generation 比对也已结束，就测不到防迟到逻辑。
    vi.spyOn(OmpAgent.prototype, "run").mockImplementation(async () => {
      await w.retryBug(bug.id);
      throw new ProviderUnavailableError("OMP provider error: 429 Too Many Requests", "transient");
    });

    await w.processBug(bug);

    // 人工已明确解除 → 迟到的错误不得把冷却重新打开，否则用户点了重试仍然没有反应
    expect(w.store.activeProviderCooldown()).toBeNull();
    expect(w.store.getJob(bug.id)?.agent_state).toBe("pending"); // 尊重人工重试
    expect(w.store.listEvents(bug.id)
      .some((e) => String(e.msg).includes("不再重开冷却"))).toBe(true);
  });

  it("「重试全部失败」在零目标时也能解除 provider 冷却（重新同步后全是 pending 的场景）", () => {
    const w = makeWorker();
    w.store.upsertJob(makeBug({ id: "1123456780001254301" }), { agent_state: "pending" });
    w.store.setProviderCooldown({
      until_ms: Date.now() + 600_000, kind: "quota", reason: "额度已用完", failures: 2,
    });

    // 没有 failed / provider_unavailable 目标，但用户明确要求重试 → 冷却必须被解除
    expect(w.retryAllFailed()).toBe(0);

    expect(w.store.activeProviderCooldown()).toBeNull();
    expect(w.store.listEvents().some((e) => String(e.msg).includes("已提前解除 provider 全局冷却"))).toBe(true);
  });

  it("provider 故障且 P4 清点真实失败（严格清点）：归工作区阻塞，provider 冷却照常开启", async () => {
    const w = makeWorker([{ name: "r", path: FAKE_REPO_ROOT, verify_cmds: [] }]);
    const bug = makeBug();
    stubMyBugs(w, [bug]);
    stubTapd(w, { addComment: async () => {} } as unknown as FakeTapd);
    vi.spyOn(P4Client.prototype, "opened").mockResolvedValue([]);
    // 只让 cleanup 用的 fork 清点真实失败（P4 offline），而不是把 recordAttemptEnd 整个换掉。
    // forkForCleanup 只被 cleanup 路径使用，因此这里能确定性触发 provider 分支的严格清点。
    vi.spyOn(P4Client.prototype, "forkForCleanup").mockReturnValue({
      opened: async () => { throw new P4ConnectionError("P4 offline"); },
    } as unknown as P4Client);
    vi.spyOn(OmpAgent.prototype, "run").mockRejectedValue(
      new ProviderUnavailableError("OMP provider error: 429 Too Many Requests", "transient"),
    );

    await w.processBug(bug);

    const job = w.store.getJob(bug.id);
    expect(job?.agent_state).toBe("blocked_workspace");           // 不默认可安全重试
    expect(String(job?.failure_reason)).toContain("P4 清点失败");
    expect(w.store.listEvents(bug.id).some((e) => String(e.msg).includes("严格模式"))).toBe(true);
    // 解耦关键：任务虽是工作区阻塞，provider 冷却仍必须开启
    expect(w.store.activeProviderCooldown()).not.toBeNull();
    // 这条记录也不能被历史恢复误放行（原因含 P4/清点证据）
    expect(isRecoverableProviderBlock(job?.failure_reason)).toBe(false);
  });

  it("recordAttemptEnd 严格模式向上抛出；默认模式仍保留旧语义（不清空已有记录）", async () => {
    const w = makeWorker();
    const bug = makeBug();
    w.store.upsertJob(bug, { last_attempt_files: dumps(["//depot/known.ts"]) });
    const p4 = new P4Client("C:\\tmp");
    vi.spyOn(P4Client.prototype, "opened").mockRejectedValue(new P4ConnectionError("P4 offline"));
    const record = (strict?: boolean) => (w as unknown as {
      recordAttemptEnd: (id: string, client: P4Client, s?: boolean) => Promise<string[]>;
    }).recordAttemptEnd(bug.id, p4, strict);

    await expect(record(true)).rejects.toThrow();  // 严格：调用方能知道「无法确认」

    await record();                                // 默认：吞掉失败但不得覆盖已有记录
    expect(JSON.parse(String(w.store.getJob(bug.id)?.last_attempt_files))).toEqual(["//depot/known.ts"]);
  });

  it("迟到的 provider 错误不覆盖人工跳过设置的状态（skip 仍保留全局健康冷却）", async () => {
    const w = makeWorker([{ name: "r", path: FAKE_REPO_ROOT, verify_cmds: [] }]);
    const bug = makeBug();
    stubMyBugs(w, [bug]);
    stubTapd(w, { addComment: async () => {} } as unknown as FakeTapd);
    vi.spyOn(P4Client.prototype, "opened").mockResolvedValue([]);
    // 模拟尝试期间人工点了「跳过」
    (w as unknown as { recordAttemptEnd: (id: string) => Promise<string[]> }).recordAttemptEnd =
      async (id: string) => { w.store.updateJob(id, { agent_state: "skipped" }); return []; };
    vi.spyOn(OmpAgent.prototype, "run").mockRejectedValue(
      new ProviderUnavailableError("OMP provider error: 429 Too Many Requests", "transient"),
    );

    await w.processBug(bug);

    expect(w.store.getJob(bug.id)?.agent_state).toBe("skipped");   // 尊重人工决定
    expect(w.store.activeProviderCooldown()).not.toBeNull();       // 冷却仍记录（全局事实）
    expect(w.store.listEvents(bug.id).some((e) => String(e.msg).includes("保留人工设置"))).toBe(true);
  });

  it("故障类型变化时重置连续失败计数（quota 与 transient 不互相污染）", () => {
    const w = makeWorker();
    const bug = makeBug();
    w.store.upsertJob(bug, { agent_state: "pending" });
    // 先有 4 次 transient 退避计数
    w.store.setProviderCooldown({ until_ms: Date.now() - 1, kind: "transient", reason: "限流", failures: 4 });

    (w as unknown as { openProviderCooldown: (f: unknown, id: string) => number }).openProviderCooldown(
      new ProviderUnavailableError("Pi provider error: insufficient_quota", "quota"), bug.id,
    );

    const cooldown = w.store.peekProviderCooldown();
    expect(cooldown?.kind).toBe("quota");
    expect(Number(cooldown?.failures)).toBe(1);   // 换 kind 后从 1 重新计数
  });

  it("模型调用前的失败（仓库映射缺失）不清零 provider 退避计数", async () => {
    const w = makeWorker([]); // 无 repo 映射：预检阶段就失败，不会发生任何模型调用
    const bug = makeBug();
    stubMyBugs(w, [bug]);
    stubTapd(w, { addComment: async () => {} } as unknown as FakeTapd);
    const run = vi.spyOn(OmpAgent.prototype, "run");
    w.store.setProviderCooldown({ until_ms: Date.now() - 1, kind: "transient", reason: "限流", failures: 3 });

    await w.processBug(bug);

    expect(run).not.toHaveBeenCalled();
    expect(Number(w.store.peekProviderCooldown()?.failures)).toBe(3); // 未被误判成「provider 可用」
  });

  it("历史恢复不碰已产出 changelist 的 provider 阻塞记录，并把原失败原因写进事件", () => {
    const w = makeWorker();
    const withChangelist = makeBug({ id: "1123456780001254296" });
    const withoutChangelist = makeBug({ id: "1123456780001254297" });
    const reason = 'Pi provider error: 429 {"error":{"message":"API Key 额度已用完"}}';
    w.store.upsertJob(withChangelist, {
      agent_state: "blocked_workspace", attempts: 0, changelist: 830469, failure_reason: reason,
    });
    w.store.upsertJob(withoutChangelist, {
      agent_state: "blocked_workspace", attempts: 0, failure_reason: reason,
    });

    expect(w.recoverMisclassifiedProviderBlocks()).toBe(1);

    expect(w.store.getJob(withChangelist.id)?.agent_state).toBe("blocked_workspace");
    expect(w.store.getJob(withChangelist.id)?.changelist).toBe(830469);
    expect(w.store.getJob(withoutChangelist.id)?.agent_state).toBe("pending");
    // 审计留痕：原 failure_reason 必须记进事件（failure_reason 字段会被清空）
    const events = w.store.listEvents(withoutChangelist.id);
    expect(events.some((e) => String(e.msg).includes("原失败原因"))).toBe(true);
    expect(events.some((e) => String(e.msg).includes("额度已用完"))).toBe(true);
  });

  it("CLI runBatch 也会自愈历史误判的 provider 阻塞，但不抢 in_progress 任务", async () => {
    const w = makeWorker();
    const blockedJob = makeBug({ id: "1123456780001254298" });
    const running = makeBug({ id: "1123456780001254299" });
    w.store.upsertJob(blockedJob, {
      agent_state: "blocked_workspace", attempts: 0,
      failure_reason: 'Pi provider error: 429 {"error":{"message":"API Key 额度已用完"}}',
    });
    w.store.upsertJob(running, { agent_state: "in_progress", started_at: "2026-09-20 20:00:00" });

    expect(await w.runBatch(0)).toBe(0); // 0 条：只验证对账副作用，不真正跑队列

    expect(w.store.getJob(blockedJob.id)?.agent_state).toBe("pending");
    // 不重置 in_progress：CLI 不能抢正在 serve 的任务
    expect(w.store.getJob(running.id)?.agent_state).toBe("in_progress");
  });
});
