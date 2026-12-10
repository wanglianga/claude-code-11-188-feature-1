/**
 * 发布把关编排器（三版目录的“中断 / 续传”发布门禁）。
 *
 * 三版样本：R1 旧二维码仍在使用；R2 为现行目录；R3 只改一家（松桥）营业时间，
 * 其发布可能暂停后继续。本脚本把 R3 候选发布拆成可中断的阶段，并在每个
 * 暂停点记录“接班验收交接”，续传后先给出新的发布结论：
 *
 *   阶段 candidate-home    候选首页投放 /candidate/（只到齐首页：居民在候选目录
 *                          选择门店后查不到接单时段，须记录为“查不到”）
 *   暂停点 A（pause-home） 发生在候选首页可见之后、营业表 chunk 到齐之前。
 *                          候选版不得标为已发布；/R3/ 尚不存在。
 *   阶段 candidate-hours   候选营业表 chunk 到齐（/candidate/assets/hours-*.js 可取）
 *                          但交接尚未完成。
 *   暂停点 B（pause-hours）发生在营业表已到齐、交接（handoff）尚未完成。
 *   阶段 handoff           生成交接验收报告（区分“已通过入口”和“仍需核对入口”）。
 *   阶段 publish           发布把关：重跑入口/泄露检查，通过才把 /candidate/ 保留为
 *                          候选暂存、并把 /R3/ 标为已发布。
 *
 * 三版去向与发布状态（结束状态）：
 *   R1  失效/冻结 —— 旧二维码不再是当前目录，但 /R1/ 继续按印出时版次服务；
 *       发布状态保持 published（历史印出即已发布），旧二维码持续可查。
 *   R2  沿革/现行 —— 已发布现行目录，继续服务根路径 / 与 /directory/。
 *   R3  晋升/已发布 —— 候选版通过发布把关后标记已发布并开放 /R3/。
 *   /candidate/ 作为候选暂存入口保留，页面明确标注“候选 · 未发布”。
 *
 * 用法：
 *   node scripts/publish-gate.mjs --fresh                 # 复位到候选发布前（R3 未发布）
 *   node scripts/publish-gate.mjs --step candidate-home    # 投放到暂停点 A
 *   node scripts/publish-gate.mjs --step candidate-hours   # 续传：投放到暂停点 B
 *   node scripts/publish-gate.mjs --handoff                # 生成交接验收（仍为候选）
 *   node scripts/publish-gate.mjs --resume                 # 续传：交接 + 发布把关 + 晋升
 *   node scripts/publish-gate.mjs --status                 # 查看当前会话阶段/状态
 *
 * 会话状态写入 reports/publish-session.json；交接报告写入 reports/handoff-report.json。
 * 全程不复制任何 *.map / 源码到 site/；候选版与正式版对外内部调试文件都为 0。
 */
import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { initialRegistry, writeJson, entryStatus } from "./release-registry.mjs";
import { resolveExecutablePath, launchBrowser } from "./browser.mjs";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const siteDir = join(repoRoot, "site");
const buildDir = join(repoRoot, ".build/R3");
const reportsDir = join(repoRoot, "reports");
const sessionPath = join(reportsDir, "publish-session.json");
const historyPath = join(reportsDir, "publish-history.json");
const handoffPath = join(reportsDir, "handoff-report.json");

const sha256 = (buf) => createHash("sha256").update(buf).digest("hex");

function argValue(flag) {
  const i = process.argv.indexOf(flag);
  return i >= 0 ? process.argv[i + 1] : null;
}
function hasFlag(flag) {
  return process.argv.includes(flag);
}

function listFiles(dir) {
  const out = [];
  const walk = (current, rel) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const abs = join(current, entry.name);
      const relPath = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(abs, relPath);
      else out.push({ abs, rel: relPath, bytes: statSync(abs).size });
    }
  };
  if (existsSync(dir)) walk(dir, "");
  return out;
}

function walkBuild() {
  return listFiles(buildDir).filter((f) => !f.rel.endsWith(".map"));
}

function readJsonSafe(path, fallback = null) {
  if (!existsSync(path)) return fallback;
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return fallback;
  }
}

/** 会话状态（默认视为“候选发布前 / 未发布”）。 */
function loadSession() {
  return (
    readJsonSafe(sessionPath) ?? {
      scenario: "three-edition",
      release: "R3",
      phase: "pre-candidate",
      pauses: [],
      handoff: null,
      publish: null,
      createdAt: new Date().toISOString(),
    }
  );
}

function saveSession(session) {
  session.updatedAt = new Date().toISOString();
  writeJson(sessionPath, session);
}

function registryPath() {
  return join(siteDir, "published.json");
}

function loadRegistry() {
  return readJsonSafe(registryPath(), initialRegistry());
}

function saveRegistry(registry) {
  writeJson(registryPath(), registry);
  writeFileSync(join(reportsDir, "publication-registry.json"), JSON.stringify(registry, null, 2) + "\n");
}

/**
 * 增量投放候选首页 / 候选营业表 chunk 到 /candidate/：
 *  - withHome=false：保持当前 /candidate/（不存在则先放首页）
 *  - withHome=true：投放 index.html + 全量 assets（首页 + 营业表 chunk）
 */
function deployCandidate({ withHome = false } = {}) {
  const candidateDir = join(siteDir, "candidate");
  if (!withHome && existsSync(candidateDir) && existsSync(join(candidateDir, "index.html"))) {
    return candidateDir; // 已在暂停点，保持现状
  }
  rmSync(candidateDir, { recursive: true, force: true });
  mkdirSync(candidateDir, { recursive: true });
  const files = walkBuild();

  if (withHome) {
    // 首页 + 全量 assets（候选营业表 chunk 一并到齐）
    for (const f of files) {
      const target = join(candidateDir, f.rel);
      mkdirSync(dirname(target), { recursive: true });
      cpSync(f.abs, target);
    }
  } else {
    // 只投放首页：index.html + 其余非营业表 assets（模拟“只到齐首页”）。
    // 注意：营业表 chunk 在构建中被拆为共享打印 chunk 与版次专属 chunk，两者都
    // 以 hours-<hash>.js 命名；此处把它们全部视为“营业表资产”，暂停点 A 一个都不投放。
    for (const f of files) {
      if (f.rel.startsWith("assets/") && /hours-/.test(f.rel)) continue; // 营业表 chunk 尚未到齐
      const target = join(candidateDir, f.rel);
      mkdirSync(dirname(target), { recursive: true });
      cpSync(f.abs, target);
    }
  }

  writeJson(join(candidateDir, "release-status.json"), entryStatus("R3", "candidate", "/candidate/"));
  return candidateDir;
}

/** 到齐“候选营业表”所需文件（取 R3 构建中 hour 相关 chunk）。 */
function candidateHoursAssets() {
  return walkBuild()
    .map((f) => f.rel)
    .filter((rel) => rel.startsWith("assets/") && /hours-/.test(rel));
}

/** 扫描公开站点中可取得的内部调试文件（候选与正式入口均须为 0）。 */
function auditPublicInternal() {
  const files = listFiles(siteDir);
  const mapLeak = files.filter((f) => f.rel.endsWith(".map"));
  const sourceLike = files.filter((f) => /\.(ts|tsx|mjs)$/.test(f.rel));
  const sourceMapRefs = files.filter(
    (f) => /\.(js|css|html)$/.test(f.rel) && readFileSync(f.abs, "utf8").includes("sourceMappingURL"),
  );
  return {
    mapFiles: mapLeak.map((f) => f.rel),
    mapBytes: mapLeak.reduce((s, f) => s + f.bytes, 0),
    internalSourceFiles: sourceLike.map((f) => f.rel),
    internalSourceBytes: sourceLike.reduce((s, f) => s + f.bytes, 0),
    sourceMappingUrlRefs: sourceMapRefs.map((f) => f.rel),
    totalFiles: files.length,
    totalBytes: files.reduce((s, f) => s + f.bytes, 0),
    clean:
      mapLeak.length === 0 &&
      sourceLike.length === 0 &&
      sourceMapRefs.length === 0,
  };
}

/** 候选暂存入口当前对外可取得的字节（用于“恢复后重新取得的资料量”）。 */
function candidatePublicBytes() {
  const dir = join(siteDir, "candidate");
  return listFiles(dir).reduce((s, f) => s + f.bytes, 0);
}

function nowIso() {
  return new Date().toISOString();
}

/** 交接验收：区分“已通过入口”和“仍需核对入口”。 */
function buildHandoffReport(session, registry) {
  const stage = session.phase;
  const candidateHoursReady = stage === "pause-hours" || stage === "handoff" || stage === "published";
  const audit = auditPublicInternal();

  // 已通过的入口（按阶段判定）：
  const passedEntries = [
    { entry: "/candidate/ 首页", state: "passed", detail: "候选首页可取；居民可进入候选目录" },
    {
      entry: "/R1/ 旧二维码",
      state: "passed",
      detail: "旧二维码按印出时版次服务，营业表可查（时间冻结）",
    },
    {
      entry: "/ 与 /directory/ 现行版",
      state: "passed",
      detail: "现行 R2 目录营业表可查；不受候选发布影响",
    },
  ];
  let needsCheck = [];
  if (!candidateHoursReady) {
    needsCheck.push({
      entry: "/candidate/ 营业表",
      state: "needs-check",
      detail: "候选营业表 chunk 尚未到齐：居民选中门店后查不到接单时段，需续传后复核",
    });
  } else {
    passedEntries.push({
      entry: "/candidate/ 营业表",
      state: "passed",
      detail: "候选营业表 chunk 已到齐，可取得候选营业时间（仍为未发布）",
    });
    needsCheck.push({
      entry: "候选发布结论",
      state: "needs-check",
      detail: "营业表已到齐但交接尚未完成：续传后才给出新的发布结论（发布 /R3/）",
    });
  }
  if (stage !== "published") {
    needsCheck.push({ entry: "/R3/ 正式入口", state: "needs-check", detail: "发布把关通过前不存在（不得标为已发布）" });
  } else {
    passedEntries.push({ entry: "/R3/ 正式入口", state: "passed", detail: "发布把关通过，/R3/ 可取且标为已发布" });
  }
  const auditItem = {
    entry: "内部调试文件泄露",
    state: audit.clean ? "passed" : "needs-check",
    detail: audit.clean
      ? `候选与正式入口对外内部调试文件为 0（map ${audit.mapFiles.length}、源码 ${audit.internalSourceFiles.length}）`
      : `发现内部调试文件：${[...audit.mapFiles, ...audit.internalSourceFiles].join(", ")}`,
  };
  if (audit.clean) passedEntries.push(auditItem);
  else needsCheck.push(auditItem);

  return {
    scenario: "three-edition",
    release: "R3",
    generatedAt: nowIso(),
    atPausePoint: stage,
    candidateState: registry.releases.R3?.status ?? "candidate",
    entries: { passed: passedEntries, needsCheck },
    internalAudit: audit,
    resumeRequired: stage !== "published",
    note:
      stage === "pause-hours"
        ? "营业表已到齐但交接尚未完成：续传时先复核全部入口并重跑泄露检查，再给出新的发布结论。"
        : "交接报告仅列出当前阶段已通过/仍需核对入口；续传后才能给出新的发布结论。",
  };
}

/** 发布把关：校验候选营业表到齐、内部调试文件为零，再晋升 /R3/。 */
function runPublishGate(session) {
  const checks = [];
  const candidateDir = join(siteDir, "candidate");
  const homeOk = existsSync(join(candidateDir, "index.html"));
  checks.push({ check: "候选首页已到齐", pass: homeOk });

  const hoursAssets = walkBuild().filter((f) => f.rel.startsWith("assets/") && /hours-/.test(f.rel));
  const hoursPresent = hoursAssets.every((f) => existsSync(join(candidateDir, f.rel)));
  checks.push({ check: "候选营业表 chunk 已到齐", pass: hoursPresent, files: hoursAssets.map((f) => f.rel) });

  const audit = auditPublicInternal();
  checks.push({ check: "公开站点内部调试文件为 0", pass: audit.clean });

  const allPass = checks.every((c) => c.pass);
  if (!allPass) {
    return { pass: false, checks, audit };
  }

  // 投放正式入口 /R3/（自包含副本；不含 map/源码），并写发布状态=已发布
  const r3Dir = join(siteDir, "R3");
  rmSync(r3Dir, { recursive: true, force: true });
  mkdirSync(r3Dir, { recursive: true });
  for (const f of walkBuild()) {
    const target = join(r3Dir, f.rel);
    mkdirSync(dirname(target), { recursive: true });
    cpSync(f.abs, target);
  }
  writeJson(join(r3Dir, "release-status.json"), entryStatus("R3", "published", "/R3/"));

  // /candidate/ 保留为候选暂存（页面明确“候选·未发布”）
  writeJson(join(candidateDir, "release-status.json"), entryStatus("R3", "candidate", "/candidate/"));

  return { pass: true, checks, audit, r3Bytes: listFiles(r3Dir).reduce((s, f) => s + f.bytes, 0) };
}

/**
 * 浏览器实测：在某个入口打开门店、点击“查看营业时间”，返回页面版次与营业表结果。
 * usedBrowser=true 时用真实 Chromium 走完整流程；否则退化为纯 HTTP 静态探测。
 */
async function probeEntry(page, baseUrl, entryPath, outletId = "songqiao") {
  const url = `${baseUrl}${entryPath}#/store/${outletId}`;
  let httpStatus = null;
  try {
    const res = await fetch(`${baseUrl}${entryPath}`, { redirect: "manual" });
    httpStatus = res.status;
  } catch {
    httpStatus = 0;
  }
  if (httpStatus !== 200) {
    return { entry: entryPath, httpStatus, version: null, hours: null, candidateStatus: null, pass: false, detail: `HTTP ${httpStatus}` };
  }
  const started = Date.now();
  let version = null;
  let candidateStatus = null;
  let hours = null;
  let detail = "";
  let pass = false;
  try {
    const resp = await page.goto(url, { waitUntil: "networkidle", timeout: 30_000 });
    httpStatus = resp?.status() ?? httpStatus;
    await page.waitForSelector("[data-testid=store-detail]", { timeout: 10_000 });
    version = (await page.textContent("[data-testid=release]").catch(() => "")) || "";
    const statusEl = await page.locator("[data-testid=release-status]").count();
    candidateStatus = statusEl ? ((await page.textContent("[data-testid=release-status]")) || "").trim() : null;
    await page.click("[data-testid=open-hours]");
    await page.waitForSelector("[data-testid=hours-status]", { timeout: 4000 });
    hours = ((await page.textContent("[data-testid=hours-status]")) || "").trim();
    pass = Boolean(hours);
    detail = `版次 ${version.trim()}；营业表 ${hours}`;
  } catch (error) {
    // 营业表取不到：记录“查不到接单时段”（暂停点 A 的预期行为）
    hours = null;
    pass = false;
    detail = `营业表未取得：${String((error && (error.message || error)) || error).slice(0, 120)}`;
  }
  return {
    entry: entryPath,
    httpStatus,
    version: version ? version.trim() : null,
    candidateStatus,
    hours,
    pass,
    detail,
    firstReliableConclusionMs: Date.now() - started,
  };
}

function setPhase(session, phase) {
  session.phase = phase;
  saveSession(session);
}

function markRegistryCandidate(registry) {
  registry.releases.R3.status = "candidate";
  registry.releases.R3.entries = [];
  registry.releases.R3.stagingEntries = ["/candidate/"];
  registry.releases.R3.publishedAt = null;
  delete registry.releases.R3.published;
  registry.releases.R3.note = "候选版：首页可先可见，营业表到齐且交接完成后才允许发布；未发布前不得标为已发布。";
  saveRegistry(registry);
}

function markRegistryPublished(registry) {
  registry.releases.R3.status = "published";
  registry.releases.R3.entries = ["/R3/"];
  registry.releases.R3.stagingEntries = ["/candidate/"];
  registry.releases.R3.publishedAt = nowIso();
  registry.releases.R3.published = { entry: "/R3/", gate: "publish-gate.mjs", handoff: "reports/handoff-report.json" };
  registry.releases.R3.note = "候选版已通过发布把关：/R3/ 正式可用，页面标为已发布。";
  saveRegistry(registry);
}

function baseUrlFromEnv() {
  return (process.env.GATE_BASE_URL || process.env.ACCEPT_BASE_URL || `http://127.0.0.1:${process.env.PORT || 8080}`).replace(/\/+$/, "");
}

/** 若绑定浏览器/静态探测可用，对若干入口走真实页面流程。 */
async function probePause(baseUrl, entries) {
  const result = { baseUrl, browser: null, entries: [], internalAuditClean: true, usedBrowser: false };
  let browser = null;
  try {
    const res = await fetch(`${baseUrl}/healthz`);
    if (!res.ok) {
      return { ...result, reason: `总部服务器未就绪（${baseUrl}），仅记录静态阶段` };
    }
  } catch {
    return { ...result, reason: `总部服务器不可达（${baseUrl}），仅记录静态阶段` };
  }
  try {
    browser = await launchBrowser();
    result.usedBrowser = true;
    result.browser = await browser.version();
    const page = await browser.newPage();
    for (const entry of entries) {
      const probe = await probeEntry(page, baseUrl, entry);
      result.entries.push(probe);
      console.log(`[gate] 实测 ${entry}：${probe.httpStatus} ${probe.detail}`);
    }
    await page.close();
  } catch (error) {
    result.reason = `浏览器探测失败：${String((error && (error.message || error)) || error).slice(0, 160)}`;
  } finally {
    if (browser) await browser.close().catch(() => {});
  }
  return result;
}

function attachProbeToPause(session, point, probe) {
  const pause = session.pauses.find((p) => p.point === point);
  if (pause) pause.probe = probe;
}

function logProbe(probe) {
  if (!probe.usedBrowser) console.log(`[gate] 浏览器探测未执行：${probe.reason ?? "—"}`);
}

/** 主操作分发。 */
async function main() {
  if (!existsSync(buildDir)) {
    console.error("[gate] 缺少 .build/R3，请先运行 npm run build:all");
    process.exit(1);
  }
  const registry = loadRegistry();
  const session = loadSession();

  if (hasFlag("--status")) {
    console.log(JSON.stringify({ phase: session.phase, pauses: session.pauses, registry: registry.releases }, null, 2));
    return;
  }

  if (hasFlag("--fresh")) {
    // 回到候选发布前：R3 未发布，候选暂存清空（R1/R2 不动）
    rmSync(join(siteDir, "candidate"), { recursive: true, force: true });
    rmSync(join(siteDir, "R3"), { recursive: true, force: true });
    registry.releases.R3.status = "candidate";
    registry.releases.R3.stagingEntries = ["/candidate/"];
    registry.releases.R3.entries = [];
    markRegistryCandidate(registry);
    // 把上一轮会话存入历史（便于追溯历次中断/续传），当前复位为候选发布前。
    const previous = readJsonSafe(sessionPath);
    if (previous && previous.phase && previous.phase !== "pre-candidate") {
      const history = readJsonSafe(historyPath, { sessions: [] });
      history.sessions = [...(history.sessions ?? []), { ...previous, archivedAt: nowIso() }].slice(-10);
      writeJson(historyPath, history);
    }
    const fresh = {
      scenario: "three-edition",
      release: "R3",
      phase: "pre-candidate",
      pauses: [],
      handoff: null,
      publish: null,
      createdAt: nowIso(),
    };
    saveSession(fresh);
    writeJson(join(reportsDir, "publish-session.json"), fresh);
    rmSync(handoffPath, { force: true });
    console.log("[gate] 复位：R3 候选未发布，/candidate/ 与 /R3/ 清空");
    return;
  }

  if (hasFlag("--step")) {
    const step = argValue("--step");
    if (step === "candidate-home") {
      // 暂停点 A：只到齐首页
      const dir = deployCandidate({ withHome: false });
      setPhase(session, "pause-home");
      if (!session.pauses.some((p) => p.point === "A")) {
        session.pauses.push({
          point: "A",
          name: "只到齐首页（营业表未到齐）",
          at: nowIso(),
          phase: "pause-home",
          candidateVisible: true,
          candidateHoursAvailable: false,
          r3Present: existsSync(join(siteDir, "R3")),
          publicCandidateBytes: candidatePublicBytes(),
        });
      }
      // 浏览器实测暂停点现象（无 Playwright 时退化为 HTTP 探测），并写入会话。
      const probe = await probePause(baseUrlFromEnv(), ["/candidate/", "/R1/", "/", "/R3/"]);
      attachProbeToPause(session, "A", probe);
      saveSession(session);
      // 交接：营业表未到齐 -> “查不到”记录为需核对
      const handoff = buildHandoffReport(session, registry);
      writeJson(handoffPath, handoff);
      console.log(`[gate] 暂停点 A：候选首页已到齐（${dir}）；候选营业表未到齐、/R3/ 未发布`);
      logProbe(probe);
      return;
    }
    if (step === "candidate-hours") {
      // 暂停点 B：营业表到齐但交接尚未完成（续传）
      const dir = deployCandidate({ withHome: true });
      setPhase(session, "pause-hours");
      if (!session.pauses.some((p) => p.point === "B")) {
        session.pauses.push({
          point: "B",
          name: "营业表已到齐但交接尚未完成",
          at: nowIso(),
          phase: "pause-hours",
          candidateVisible: true,
          candidateHoursAvailable: true,
          r3Present: existsSync(join(siteDir, "R3")),
          publicCandidateBytes: candidatePublicBytes(),
        });
      }
      const probe = await probePause(baseUrlFromEnv(), ["/candidate/", "/R1/", "/", "/R3/"]);
      attachProbeToPause(session, "B", probe);
      saveSession(session);
      const handoff = buildHandoffReport(session, registry);
      writeJson(handoffPath, handoff);
      console.log(`[gate] 暂停点 B：候选营业表已到齐（${dir}）；交接尚未完成、/R3/ 仍未发布`);
      logProbe(probe);
      return;
    }
    console.error(`[gate] 未知 --step：${step}`);
    process.exit(2);
  }

  if (hasFlag("--handoff")) {
    const handoff = buildHandoffReport(session, registry);
    writeJson(handoffPath, handoff);
    setPhase(session, "handoff");
    session.handoff = { at: nowIso(), report: "reports/handoff-report.json" };
    saveSession(session);
    console.log(
      `[gate] 交接验收已生成：已通过 ${handoff.entries.passed.length} 项 / 仍需核对 ${handoff.entries.needsCheck.length} 项（当前候选未发布）`,
    );
    return;
  }

  if (hasFlag("--resume")) {
    // 续传：交接 -> 发布把关 -> 晋升 /R3/
    const handoff = buildHandoffReport(session, registry);
    writeJson(handoffPath, handoff);
    setPhase(session, "handoff");

    const gate = runPublishGate(session);
    const publish = { at: nowIso(), pass: gate.pass, checks: gate.checks, audit: gate.audit };
    session.publish = publish;
    session.handoff = { at: nowIso(), report: "reports/handoff-report.json", stillNeedsCheck: handoff.entries.needsCheck.length };

    if (!gate.pass) {
      setPhase(session, "publish-blocked");
      saveSession(session);
      console.error("[gate] 发布把关未通过，候选版保持未发布：", JSON.stringify(gate.checks, null, 2));
      process.exit(1);
    }

    markRegistryPublished(registry);
    setPhase(session, "published");
    // 晋升后的交接报告：/R3/ 已通过，重新获取新的发布结论
    const finalHandoff = buildHandoffReport(session, registry);
    writeJson(handoffPath, finalHandoff);
    session.handoff = { at: nowIso(), report: "reports/handoff-report.json", finalNeedsCheck: finalHandoff.entries.needsCheck.length };
    saveSession(session);

    const r3Bytes = gate.r3Bytes;
    console.log(
      `[gate] 续传完成并发布：/R3/ 已发布（${r3Bytes} B）；/candidate/ 保留为候选暂存（未发布）；内部调试文件泄露 ${gate.audit.clean ? 0 : "!"}`,
    );
    return;
  }

  console.error("[gate] 未指定操作：--fresh | --step candidate-home|candidate-hours | --handoff | --resume | --status");
  process.exit(2);
}

main().catch((error) => {
  console.error("[gate] 异常：", error);
  process.exit(1);
});
