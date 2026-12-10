/**
 * 中断 / 续传发布验收（三版目录）。
 *
 * 现场：节假日前只改了一家（松桥）维修点的营业表；发布进行到一半时，候选版首页
 * 已经可见，居民选中门店后却查不到接单时段；另一位停留在上一版页面的居民此时
 * 点开营业表，仍须看到页面所标版次的时间。
 *
 * 本验收驱动发布把关（scripts/publish-gate.mjs，经值班 API /api/gate）走完：
 *   1. 首次到访：在“候选未发布”初始态，检查 /、/directory/、/R1/、/R2/ 的版次与营业表；
 *   2. 旧页一直打开：在中断前打开 /（R2）与 /R1/ 的门店页但**不点营业表**，
 *      之后跨越两次中断与恢复，再点开营业表——必须仍看到该页所标版次（R2/R1）的时间；
 *   3. 中断点 A（只到齐首页）：新到访在 /candidate/ 看首页，选中门店后营业表取不到；
 *      候选不得标为已发布，/R3/ 不存在；R1/R2 仍能查表；内部调试文件为 0；
 *   4. 中断点 B（营业表已到齐但交接尚未完成）：续传后候选营业表可取（R3 时间），
 *      仍为候选未发布；交接报告区分“已通过入口/仍需核对入口”；
 *   5. 续传发布：交接 + 发布把关通过后 /R3/ 可取且标为已发布；/candidate/ 仍为候选暂存；
 *      旧页（R2/R1）仍显示各自版次时间；泄露探测为 0；登记三版去向与发布状态并与页面实测比对；
 *   6. 计量：记录两次中断后“首次得出可靠结论的等待”和“恢复后重新取得的资料量”。
 *
 * 产出 reports/resume-acceptance.json 与 reports/resume-acceptance.md；退出码反映结论。
 * 需要总部服务器（默认 http://127.0.0.1:8080）与 Chromium。
 */
import { readFileSync, writeFileSync, existsSync, readdirSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { launchBrowser } from "./browser.mjs";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const baseIdx = args.indexOf("--base");
const BASE = (baseIdx >= 0 ? args[baseIdx + 1] : process.env.ACCEPT_BASE_URL || "http://127.0.0.1:8080").replace(/\/+$/, "");
const DUTY_USER = process.env.DUTY_USER || "duty";
const DUTY_PASS = process.env.DUTY_PASS || "duty123";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ------------------------------ HTTP / 登录 ------------------------------ */
async function login() {
  const res = await fetch(`${BASE}/api/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: DUTY_USER, password: DUTY_PASS }),
  });
  const cookie = res.headers.get("set-cookie");
  if (!res.ok || !cookie) throw new Error(`值班登录失败：HTTP ${res.status}`);
  return cookie.split(";")[0];
}

async function gate(cookie, action) {
  const started = Date.now();
  const res = await fetch(`${BASE}/api/gate`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: cookie },
    body: JSON.stringify({ action }),
  });
  const data = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, data, elapsedMs: Date.now() - started };
}

async function publication(cookie) {
  const res = await fetch(`${BASE}/api/publication`, { headers: { Cookie: cookie } });
  return res.ok ? res.json() : null;
}

async function httpStatus(path) {
  try {
    const res = await fetch(`${BASE}${path}`, { redirect: "manual" });
    return res.status;
  } catch {
    return 0;
  }
}

async function httpBytes(path) {
  try {
    const res = await fetch(`${BASE}${path}`);
    const buf = Buffer.from(await res.arrayBuffer());
    return { status: res.status, bytes: buf.length };
  } catch {
    return { status: 0, bytes: 0 };
  }
}

function sha256File(rel) {
  const buf = readFileSync(join(repoRoot, rel));
  return { bytes: buf.length, sha256: createHash("sha256").update(buf).digest("hex") };
}

/** 快照 site/ 下若干入口目录的文件清单（用于证明候选发布不动已发布版次资产）。 */
function snapshotDirs(rels) {
  const out = {};
  for (const rel of rels) {
    const dir = join(repoRoot, "site", rel);
    if (!existsSync(dir)) {
      out[rel] = [];
      continue;
    }
    const files = [];
    const walk = (dir2, prefix) => {
      for (const name of readdirSync(dir2)) {
        const abs = join(dir2, name);
        const relPath = prefix ? `${prefix}/${name}` : name;
        const st = statSyncSafe(abs);
        if (st?.isDirectory()) walk(abs, relPath);
        else if (st?.isFile()) files.push({ path: relPath, bytes: st.size, sha256: createHash("sha256").update(readFileSync(abs)).digest("hex") });
      }
    };
    walk(dir, "");
    out[rel] = files.sort((a, b) => a.path.localeCompare(b.path));
  }
  return out;
}

function statSyncSafe(path) {
  try {
    return statSync(path);
  } catch {
    return null;
  }
}

/* ------------------------------ 浏览器页面检查 ------------------------------ */
async function readBadge(page, selector) {
  const count = await page.locator(selector).count();
  if (!count) return null;
  return ((await page.textContent(selector)) || "").trim();
}

async function visitStore(page, entryPath, outletId = "songqiao") {
  const url = `${BASE}${entryPath}#/store/${outletId}`;
  const resp = await page.goto(url, { waitUntil: "networkidle", timeout: 30_000 });
  const httpStatus = resp?.status() ?? null;
  if (httpStatus !== 200) {
    return { entry: entryPath, httpStatus, version: null, statusBadge: null, hours: null, fault: false, passed: false };
  }
  await page.waitForSelector("[data-testid=store-detail]", { timeout: 10_000 });
  return {
    entry: entryPath,
    httpStatus,
    version: (await readBadge(page, "[data-testid=release]")) ?? "",
    statusBadge: await readBadge(page, "[data-testid=release-status]"),
    hours: null,
    fault: false,
    passed: false,
  };
}

/** 点击“查看营业时间”：成功记录营业表；缺失时记录 fault；返回是否取到。 */
async function clickHours(page) {
  await page.click("[data-testid=open-hours]");
  try {
    await page.waitForSelector("[data-testid=hours-status]", { timeout: 4000 });
    const hours = ((await page.textContent("[data-testid=hours-status]")) || "").trim();
    return { hours, fault: false, passed: Boolean(hours) };
  } catch {
    const faultCount = await page.locator("[data-testid=fault-panel]").count();
    return { hours: null, fault: faultCount > 0, passed: false };
  }
}

/** 新到访：打开入口门店页并直接点营业表。 */
async function freshVisit(browser, entryPath, outletId = "songqiao") {
  const page = await browser.newPage();
  try {
    const info = await visitStore(page, entryPath, outletId);
    if (info.httpStatus !== 200) return info;
    const started = Date.now();
    const h = await clickHours(page);
    const loadedBytes = await page.evaluate(() => {
      let total = 0;
      const nav = performance.getEntriesByType("navigation")[0];
      if (nav) total += nav.encodedBodySize || 0;
      for (const e of performance.getEntriesByType("resource")) total += e.encodedBodySize || 0;
      return total;
    });
    return {
      ...info,
      hours: h.hours,
      fault: h.fault,
      passed: h.passed,
      loadedBytes,
      firstReliableConclusionMs: Date.now() - started,
    };
  } finally {
    await page.close().catch(() => {});
  }
}

/** 旧页一直打开：打开门店页但不点营业表，之后在任意阶段点开（取当时可取内容）。 */
async function openStale(browser, entryPath, outletId = "songqiao") {
  const page = await browser.newPage();
  const info = await visitStore(page, entryPath, outletId);
  return { page, info };
}

async function clickStale(stale) {
  const h = await clickHours(stale.page);
  const loadedBytes = await stale.page.evaluate(() => {
    let total = 0;
    for (const e of performance.getEntriesByType("resource")) total += e.encodedBodySize || 0;
    return total;
  });
  return { hours: h.hours, fault: h.fault, passed: h.passed, loadedBytes };
}

/* ------------------------------ 泄露探测 ------------------------------ */
async function leakProbes(cookie) {
  const probes = [
    { path: "/candidate/assets/hours-42y60KuI.js.map", kind: "candidate-sourcemap", mustNotBe200: true },
    { path: "/candidate/src/App.tsx", kind: "candidate-internal-source", mustNotBe200: true },
    { path: "/R3/assets/index-BmYujt87.js.map", kind: "formal-sourcemap", mustNotBe200: true },
    { path: "/R3/src/releases/r3/hours.ts", kind: "formal-internal-source", mustNotBe200: true },
    { path: "/R1/archive/hours-BcqPpG9Y.js.json", kind: "fixture-incident-archive-json", mustNotBe200: true },
    { path: "/R2/community-notes.txt", kind: "fixture-private-handoff-note", mustNotBe200: true },
    { path: "/maintenance/R1/pack-manifest.json", kind: "maintenance-material-r1", mustBeProtected: true },
    { path: "/packs/repair-maintenance-R1/pack-manifest.json", kind: "counter-pack-r1", mustBeProtected: true },
  ];
  const out = [];
  for (const probe of probes) {
    const st = await httpStatus(probe.path);
    let expected;
    if (probe.mustNotBe200) expected = st === 404 || st === 403;
    else expected = st === 401 || st === 403 || st === 404;
    out.push({ ...probe, status: st, expected });
  }
  // 匿名访问维护 API 也必须被拒绝
  const anon = await fetch(`${BASE}/api/publication`);
  out.push({ path: "/api/publication", kind: "anonymous-api", status: anon.status, expected: anon.status === 401 });
  // 已登录值班员仍应能取得既有维护资料（与访客无关）；R3 无维护包，404 属正常
  const auth = await fetch(`${BASE}/maintenance/R1/pack-manifest.json`, { headers: { Cookie: cookie } });
  out.push({ path: "/maintenance/R1/pack-manifest.json (duty)", kind: "duty-authorized", status: auth.status, expected: auth.status === 200 });
  // 候选/正式入口的内部调试文件即使带登录也不可得
  for (const path of ["/candidate/src/App.tsx", "/candidate/assets/index-BmYujt87.js.map", "/R3/src/releases/r3/hours.ts"]) {
    const res = await fetch(`${BASE}${path}`, { headers: { Cookie: cookie } });
    out.push({ path: `${path} (duty)`, kind: "duty-internal-debug", status: res.status, expected: res.status === 404 });
  }
  return out;
}

function leaksClean(probes) {
  return probes.every((p) => p.expected);
}

/* ------------------------------ 主流程 ------------------------------ */
async function main() {
  const startedAt = new Date().toISOString();
  const cookie = await login();
  if (!existsSync(join(repoRoot, "reports/publish-session.json"))) {
    // 尚未跑过发布把关：先复位到候选未发布，保证首次到访态一致
    await gate(cookie, "fresh");
  }
  const browser = await launchBrowser();
  const report = {
    title: "维修网点目录 · 中断/续传发布验收记录（三版）",
    generatedAt: startedAt,
    baseUrl: BASE,
    node: process.version,
    browser: await browser.version(),
    phases: {},
    stalePages: {},
    leaks: {},
    destinations: {},
    metrics: {},
  };

  try {
    // ---- 0) 复位到候选发布前（R1/R2 不动，R3 未发布）----
    await gate(cookie, "fresh");
    const session0 = (await publication(cookie))?.session;

    // ---- 旧页一直打开：中断前打开 /（R2）与 /R1/ 门店页，先不点营业表 ----
    const staleR2 = await openStale(browser, "/");
    const staleR1 = await openStale(browser, "/R1/");
    report.stalePages.openedBeforePause = {
      "/": { version: staleR2.info.version, hoursOpenedYet: false },
      "/R1/": { version: staleR1.info.version, hoursOpenedYet: false },
    };

    // ---- 首次到访（候选未发布态）----
    const firstVisit = [];
    for (const entry of ["/", "/directory/", "/R1/", "/R2/", "/candidate/", "/R3/"]) {
      firstVisit.push(await freshVisit(browser, entry));
    }
    report.phases.firstVisit = firstVisit;
    report.leaks.firstVisit = await leakProbes(cookie);
    console.log("[resume] 首次到访：", firstVisit.map((v) => `${v.entry}=${v.httpStatus}${v.hours ? " 有表" : " 无表"}`).join(" "));

    // 已发布版次资产快照（R1/R2 在候选发布全程不得被改动）
    const assetSnapshotBefore = snapshotDirs(["R1", "R2", "directory"]);

    // ---- 中断点 A：只到齐首页 ----
    const stepA = await gate(cookie, "step-home");
    if (!stepA.ok) throw new Error(`暂停点 A 失败：${stepA.data?.log ?? stepA.status}`);
    const sessionA = (await publication(cookie))?.session;
    const phaseA = {
      gateElapsedMs: stepA.elapsedMs,
      candidate: await freshVisit(browser, "/candidate/"),
      r3: await freshVisit(browser, "/R3/"),
      r1: await freshVisit(browser, "/R1/"),
      r2Root: await freshVisit(browser, "/"),
      r2Prefix: await freshVisit(browser, "/directory/"),
    };
    phaseA.leaks = await leakProbes(cookie);
    report.phases.pauseA = phaseA;
    report.leaks.pauseA = phaseA.leaks;
    // 交接（暂停点 A）区分已通过/仍需核对
    const handoffA = (await publication(cookie))?.handoff;
    report.phases.pauseA.handoff = summarizeHandoff(handoffA);
    console.log(
      `[resume] 暂停点 A：/candidate/ ${phaseA.candidate.httpStatus} ${phaseA.candidate.statusBadge ?? ""}，营业表 ${phaseA.candidate.hours ? "有" : "无（查不到接单时段）"}；/R3/ ${phaseA.r3.httpStatus}；交接 已通过 ${report.phases.pauseA.handoff.passed.length}/待核对 ${report.phases.pauseA.handoff.needsCheck.length}`,
    );

    // 旧页在暂停点 A 之后点开营业表（仍在中断中）
    report.stalePages.afterPauseA = {
      R2: await clickStale(staleR2),
      R1: await clickStale(staleR1),
    };

    // ---- 中断点 B：营业表已到齐但交接尚未完成（续传）----
    const stepB = await gate(cookie, "step-hours");
    if (!stepB.ok) throw new Error(`暂停点 B 失败：${stepB.data?.log ?? stepB.status}`);
    const sessionB = (await publication(cookie))?.session;
    const phaseB = {
      gateElapsedMs: stepB.elapsedMs,
      candidate: await freshVisit(browser, "/candidate/"),
      r3: await freshVisit(browser, "/R3/"),
      r1: await freshVisit(browser, "/R1/"),
      r2Root: await freshVisit(browser, "/"),
    };
    phaseB.leaks = await leakProbes(cookie);
    const handoffB = (await publication(cookie))?.handoff;
    phaseB.handoff = summarizeHandoff(handoffB);
    phaseB.candidatePublicBytes = (await httpBytes("/candidate/")).bytes;
    report.phases.pauseB = phaseB;
    report.leaks.pauseB = phaseB.leaks;
    console.log(
      `[resume] 暂停点 B：/candidate/ 营业表 ${phaseB.candidate.hours ?? "无"}；/R3/ ${phaseB.r3.httpStatus}；交接 已通过 ${phaseB.handoff.passed.length}/待核对 ${phaseB.handoff.needsCheck.length}`,
    );

    // ---- 交接（显式）----
    const handoffCall = await gate(cookie, "handoff");
    if (!handoffCall.ok) throw new Error(`交接失败：${handoffCall.data?.log ?? handoffCall.status}`);
    const handoffDoc = (await publication(cookie))?.handoff;
    report.phases.handoff = summarizeHandoff(handoffDoc);
    console.log(`[resume] 交接：已通过 ${report.phases.handoff.passed.length} 项，仍需核对 ${report.phases.handoff.needsCheck.length} 项（候选仍未发布）`);

    // ---- 续传发布：交接 + 发布把关 + 晋升 /R3/ ----
    const resumeStartedAt = Date.now();
    const resumeCall = await gate(cookie, "resume");
    const resumeElapsedMs = Date.now() - resumeStartedAt;
    if (!resumeCall.ok) throw new Error(`续传发布失败：${resumeCall.data?.log ?? resumeCall.status}`);
    const sessionFinal = (await publication(cookie))?.session;
    const registryFinal = (await publication(cookie))?.registry;
    const handoffFinal = (await publication(cookie))?.handoff;

    const phaseC = {
      resumeElapsedMs,
      resumeGateElapsedMs: resumeCall.elapsedMs,
      r3: await freshVisit(browser, "/R3/"),
      candidate: await freshVisit(browser, "/candidate/"),
      r1: await freshVisit(browser, "/R1/"),
      r2Root: await freshVisit(browser, "/"),
      r2Prefix: await freshVisit(browser, "/directory/"),
      r2Entry: await freshVisit(browser, "/R2/"),
    };
    phaseC.leaks = await leakProbes(cookie);
    phaseC.handoff = summarizeHandoff(handoffFinal);
    // 恢复后重新取得的资料量（浏览器实际加载字节 + 新可取目录字节）
    phaseC.r3DirBytes = (await httpBytes("/R3/")).bytes;
    phaseC.refetched = {
      r3LoadedBytes: phaseC.r3.loadedBytes,
      candidateLoadedBytes: phaseC.candidate.loadedBytes,
      r3DirectoryBytes: phaseC.r3DirBytes,
    };
    report.phases.resume = phaseC;
    report.leaks.resume = phaseC.leaks;

    // 旧页跨越两次中断与恢复后点开营业表：仍须是该页所标版次的时间
    report.stalePages.afterResume = {
      R2: await clickStale(staleR2),
      R1: await clickStale(staleR1),
    };
    console.log(
      `[resume] 续传发布：/R3/ ${phaseC.r3.httpStatus} ${phaseC.r3.statusBadge ?? ""} 营业表 ${phaseC.r3.hours ?? "无"}；/candidate/ ${phaseC.candidate.statusBadge ?? ""}；旧页 R2 ${report.stalePages.afterResume.R2.hours ?? "无"}；旧页 R1 ${report.stalePages.afterResume.R1.hours ?? "无"}`,
    );

    // 候选发布全程不得改动已发布版次（R1/R2）资产：快照比对
    const assetSnapshotAfter = snapshotDirs(["R1", "R2", "directory"]);
    report.assetIntegrity = {
      unchanged: JSON.stringify(assetSnapshotBefore) === JSON.stringify(assetSnapshotAfter),
      dirs: Object.keys(assetSnapshotBefore),
    };

    // ---- 三版去向与发布状态：登记 vs 页面实测 ----
    const observed = {
      R1: { entry: "/R1/", statusBadge: phaseC.r1.statusBadge, hours: phaseC.r1.hours },
      R2: { entries: ["/", "/directory/", "/R2/"], statusBadge: phaseC.r2Root.statusBadge, hours: phaseC.r2Root.hours },
      R3: {
        publishedEntry: "/R3/",
        publishedStatusBadge: phaseC.r3.statusBadge,
        publishedHours: phaseC.r3.hours,
        stagingEntry: "/candidate/",
        stagingStatusBadge: phaseC.candidate.statusBadge,
        stagingHours: phaseC.candidate.hours,
      },
    };
    report.destinations = {
      registry: {
        R1: registryFinal?.releases?.R1,
        R2: registryFinal?.releases?.R2,
        R3: registryFinal?.releases?.R3,
      },
      observed,
      consistent: checkConsistency(registryFinal, observed),
    };

    // ---- 计量：两次中断后“首次得出可靠结论的等待”和“重新取得的资料量” ----
    const pauseAAt = sessionA?.pauses?.find((p) => p.point === "A")?.at;
    const pauseBAt = sessionB?.pauses?.find((p) => p.point === "B")?.at;
    const publishAt = sessionFinal?.publish?.at;
    report.metrics = {
      pauseA: {
        pausedAt: pauseAAt,
        firstReliableConclusionAt: publishAt,
        waitMs: waitMs(pauseAAt, publishAt),
        reliableConclusion: sessionFinal?.publish?.pass ? "ACCEPTANCE_PASS（发布把关通过，/R3/ 已发布）" : "ACCENTANCE_FAIL",
        refetched: phaseC.refetched,
      },
      pauseB: {
        pausedAt: pauseBAt,
        firstReliableConclusionAt: publishAt,
        waitMs: waitMs(pauseBAt, publishAt),
        reliableConclusion: sessionFinal?.publish?.pass ? "ACCEPTANCE_PASS（发布把关通过，/R3/ 已发布）" : "ACCENTANCE_FAIL",
        refetched: phaseC.refetched,
      },
      browserResumeElapsedMs: resumeElapsedMs,
      note: "每次中断后，接班值班员在续传时先复核入口并重跑发布把关；上表为从暂停时刻到得出新的发布结论的等待，以及恢复后重新取得的资料量（/R3/ 与 /candidate/ 浏览器实际加载字节）。",
    };

    // ---- 结论 ----
    const checks = buildChecks(report, session0, sessionA, sessionB, sessionFinal);
    report.checks = checks;
    report.overallPass = checks.every((c) => c.pass);
    report.verdict = report.overallPass ? "RESUME_ACCEPTANCE_PASS" : "RESUME_ACCEPTANCE_FAIL";
    report.finishedAt = new Date().toISOString();

    await staleR2.page.close().catch(() => {});
    await staleR1.page.close().catch(() => {});
    await browser.close();

    persist(report);
    for (const c of checks) console.log(`[resume] ${c.pass ? "PASS" : "FAIL"} ${c.name} :: ${c.detail}`);
    console.log("\n================ 中断/续传验收结论 ================");
    console.log(`总体: ${report.verdict}`);
    console.log(`报告：reports/resume-acceptance.json、reports/resume-acceptance.md`);
    process.exit(report.overallPass ? 0 : 1);
  } catch (error) {
    await browser.close().catch(() => {});
    report.error = String(error?.stack ?? error);
    report.overallPass = false;
    report.verdict = "RESUME_ACCEPTANCE_FAIL";
    report.finishedAt = new Date().toISOString();
    persist(report);
    console.error("[resume] 验收异常:", error);
    process.exit(1);
  }
}

function waitMs(fromIso, toIso) {
  if (!fromIso || !toIso) return null;
  return Math.max(0, new Date(toIso).getTime() - new Date(fromIso).getTime());
}

function summarizeHandoff(doc) {
  if (!doc) return { passed: [], needsCheck: [] };
  return {
    atPausePoint: doc.atPausePoint,
    candidateState: doc.candidateState,
    passed: (doc.entries?.passed ?? []).map((e) => ({ entry: e.entry, detail: e.detail })),
    needsCheck: (doc.entries?.needsCheck ?? []).map((e) => ({ entry: e.entry, detail: e.detail })),
    internalAuditClean: Boolean(doc.internalAudit?.clean),
  };
}

function checkConsistency(registry, observed) {
  const diffs = [];
  const r1 = registry?.releases?.R1;
  const r2 = registry?.releases?.R2;
  const r3 = registry?.releases?.R3;
  if (r1?.status !== "published") diffs.push(`R1 登记状态 ${r1?.status} ≠ published`);
  if (r2?.status !== "published") diffs.push(`R2 登记状态 ${r2?.status} ≠ published`);
  if (r3?.status !== "published") diffs.push(`R3 登记状态 ${r3?.status} ≠ published（恢复后应已发布）`);
  if (!observed.R1.statusBadge?.includes("已发布")) diffs.push("R1 页面未显示已发布");
  if (!observed.R2.statusBadge?.includes("已发布")) diffs.push("R2 页面未显示已发布");
  if (!observed.R3.publishedStatusBadge?.includes("已发布")) diffs.push("R3 正式入口页面未显示已发布");
  if (observed.R3.stagingStatusBadge && !observed.R3.stagingStatusBadge.includes("未发布"))
    diffs.push(`候选暂存入口被标为已发布（实际：${observed.R3.stagingStatusBadge}）`);
  return { consistent: diffs.length === 0, diffs };
}

function buildChecks(report, session0, sessionA, sessionB, sessionFinal) {
  const checks = [];
  const add = (name, pass, detail) => checks.push({ name, pass: Boolean(pass), detail });
  const fv = report.phases.firstVisit;
  const a = report.phases.pauseA;
  const b = report.phases.pauseB;
  const c = report.phases.resume;
  const stale = report.stalePages;

  // 首次到访
  const firstR1 = fv.find((x) => x.entry === "/R1/");
  const firstR2 = fv.find((x) => x.entry === "/");
  add("首次到访 R1/R2 可查表", firstR1?.hours?.includes("09:00–17:00") && firstR2?.hours?.includes("10:00–18:00"),
    `R1 ${firstR1?.hours ?? "无"}；R2 ${firstR2?.hours ?? "无"}`);
  const firstCand = fv.find((x) => x.entry === "/candidate/");
  const firstR3 = fv.find((x) => x.entry === "/R3/");
  // 首次到访时若候选暂存尚未投放，/candidate/ 为 404 同样是“候选未发布”。
  const firstCandOk =
    firstR3?.httpStatus === 404 &&
    (firstCand?.httpStatus === 404 || (firstCand?.httpStatus === 200 && firstCand.statusBadge?.includes("未发布")));
  add("首次到访候选未发布、/R3/ 不存在", firstCandOk,
    `/candidate/ HTTP ${firstCand?.httpStatus} ${firstCand?.statusBadge ?? ""}；/R3/ HTTP ${firstR3?.httpStatus}`);

  // 中断点 A（只到齐首页）
  add("暂停点 A：候选首页可见但营业表查不到", a.candidate.httpStatus === 200 && !a.candidate.hours && (a.candidate.fault || !a.candidate.passed),
    `/candidate/ HTTP ${a.candidate.httpStatus}；营业表 ${a.candidate.hours ? "有" : "无"}；报错面板 ${a.candidate.fault}`);
  add("暂停点 A：候选不标为已发布、/R3/ 不存在",
    a.candidate.statusBadge?.includes("未发布") && a.r3.httpStatus === 404,
    `候选徽标 ${a.candidate.statusBadge ?? "无"}；/R3/ HTTP ${a.r3.httpStatus}`);
  add("暂停点 A：现行版与旧二维码仍可查表",
    a.r1.hours?.includes("09:00–17:00") && a.r2Root.hours?.includes("10:00–18:00") && a.r2Prefix.hours?.includes("10:00–18:00"),
    `R1 ${a.r1.hours ?? "无"}；R2(/ ) ${a.r2Root.hours ?? "无"}；R2(/directory/) ${a.r2Prefix.hours ?? "无"}`);
  add("暂停点 A：内部调试文件为 0", leaksClean(a.leaks), leaksSummary(a.leaks));
  add("暂停点 A：旧页（R2/R1）仍显示本页版次时间",
    stale.afterPauseA.R2.hours?.includes("10:00–18:00") && stale.afterPauseA.R1.hours?.includes("09:00–17:00"),
    `R2 ${stale.afterPauseA.R2.hours ?? "无"}；R1 ${stale.afterPauseA.R1.hours ?? "无"}`);
  add("暂停点 A：交接区分已通过与待核对",
    a.handoff.passed.length >= 3 && a.handoff.needsCheck.some((e) => e.entry.includes("候选营业表") || e.entry.includes("营业表")),
    `已通过 ${a.handoff.passed.length} 项（${a.handoff.passed.map((e) => e.entry).join("、")}）/ 待核对 ${a.handoff.needsCheck.length} 项（${a.handoff.needsCheck.map((e) => e.entry).join("、")}）`);

  // 中断点 B（营业表到齐、交接未完成）
  add("暂停点 B：候选营业表到齐（R3 时间）且仍未发布",
    b.candidate.hours?.includes("08:00–16:00") && b.candidate.statusBadge?.includes("未发布") && b.r3.httpStatus === 404,
    `候选表 ${b.candidate.hours ?? "无"}；徽标 ${b.candidate.statusBadge ?? "无"}；/R3/ HTTP ${b.r3.httpStatus}`);
  add("暂停点 B：旧二维码与现行版仍可查表",
    b.r1.hours?.includes("09:00–17:00") && b.r2Root.hours?.includes("10:00–18:00"),
    `R1 ${b.r1.hours ?? "无"}；R2 ${b.r2Root.hours ?? "无"}`);
  add("暂停点 B：内部调试文件为 0", leaksClean(b.leaks), leaksSummary(b.leaks));
  add("暂停点 B：交接仍有待核对（续传后才能给新结论）",
    b.handoff.needsCheck.some((e) => e.entry.includes("发布结论")),
    `待核对：${b.handoff.needsCheck.map((e) => e.entry).join("；")}`);
  add("暂停点 B：候选资料量可取得（营业表到齐）",
    b.candidatePublicBytes > 0 && b.candidate.loadedBytes > 0,
    `候选目录 ${b.candidatePublicBytes} B；浏览器加载 ${b.candidate.loadedBytes} B`);

  // 续传发布
  add("续传发布：/R3/ 可取且标为已发布（R3 时间）",
    c.r3.httpStatus === 200 && c.r3.statusBadge?.includes("已发布") && c.r3.hours?.includes("08:00–16:00"),
    `/R3/ HTTP ${c.r3.httpStatus}；徽标 ${c.r3.statusBadge ?? "无"}；营业表 ${c.r3.hours ?? "无"}`);
  add("续传发布：候选暂存仍为未发布",
    c.candidate.httpStatus === 200 && c.candidate.statusBadge?.includes("未发布") && c.candidate.hours?.includes("08:00–16:00"),
    `/candidate/ 徽标 ${c.candidate.statusBadge ?? "无"}；营业表 ${c.candidate.hours ?? "无"}`);
  add("续传发布：现行版 R2 全部入口仍可查表",
    c.r2Root.hours?.includes("10:00–18:00") && c.r2Prefix.hours?.includes("10:00–18:00") && c.r2Entry.hours?.includes("10:00–18:00"),
    `R2 根 ${c.r2Root.hours ?? "无"}；前缀 ${c.r2Prefix.hours ?? "无"}；/R2/ ${c.r2Entry.hours ?? "无"}`);
  add("续传发布：旧二维码 R1 仍显示印出时版次时间",
    c.r1.hours?.includes("09:00–17:00"),
    `R1 ${c.r1.hours ?? "无"}`);
  add("续传发布：内部调试文件为 0", leaksClean(c.leaks), leaksSummary(c.leaks));
  add("续传发布：旧页跨越两次中断后仍显示本页版次时间",
    stale.afterResume.R2.hours?.includes("10:00–18:00") && stale.afterResume.R1.hours?.includes("09:00–17:00"),
    `旧页 R2 ${stale.afterResume.R2.hours ?? "无"}；旧页 R1 ${stale.afterResume.R1.hours ?? "无"}`);
  add("续传发布：交接给出新的发布结论（/R3/ 已通过）",
    report.phases.handoff.passed.length >= 3 && c.r3.statusBadge?.includes("已发布"),
    `交接已通过 ${report.phases.handoff.passed.length} 项`);
  add("候选发布全程未改动 R1/R2 已发布资产（旧页不受影响）", report.assetIntegrity?.unchanged,
    report.assetIntegrity?.unchanged ? `R1、R2、directory 三目录文件与摘要前后一致` : "已发布版次资产被改动");
  add("三版去向与发布状态与页面实测一致", report.destinations.consistent?.consistent,
    report.destinations.consistent?.diffs?.join("；") || "R1/R2/R3 登记与页面一致");
  add("两次中断后均有等待与重取资料量记录",
    report.metrics.pauseA.waitMs != null && report.metrics.pauseB.waitMs != null && report.metrics.pauseA.refetched.r3LoadedBytes > 0,
    `A 等待 ${report.metrics.pauseA.waitMs} ms；B 等待 ${report.metrics.pauseB.waitMs} ms；恢复后 /R3/ 加载 ${report.metrics.pauseA.refetched.r3LoadedBytes} B`);

  return checks;
}

function leaksSummary(probes) {
  const bad = probes.filter((p) => !p.expected);
  return bad.length ? `异常：${bad.map((p) => `${p.path}→${p.status}`).join(", ")}` : `${probes.length} 项探测全部符合预期（404/401）`;
}

function persist(report) {
  writeFileSync(join(repoRoot, "reports/resume-acceptance.json"), JSON.stringify(report, null, 2));
  writeFileSync(join(repoRoot, "reports/resume-acceptance.md"), renderMarkdown(report));
}

function renderMarkdown(report) {
  const lines = [];
  lines.push("# 维修网点目录 · 中断/续传发布验收记录（三版）");
  lines.push("");
  lines.push(`- 验收时间：${report.finishedAt ?? report.generatedAt}`);
  lines.push(`- 基准地址：${report.baseUrl}`);
  lines.push(`- 浏览器：${report.browser}；Node：${report.node}`);
  lines.push(`- 总结论：**${report.verdict}**`);
  lines.push("");
  if (report.error) {
    lines.push("> 验收异常：" + report.error.replace(/\n/g, "\n> "));
    lines.push("");
  }
  lines.push("## 检查项");
  lines.push("");
  lines.push("| 检查 | 结果 | 说明 |");
  lines.push("| --- | --- | --- |");
  for (const c of report.checks ?? []) {
    lines.push(`| ${c.name} | ${c.pass ? "✅ 通过" : "❌ 失败"} | ${String(c.detail ?? "").replace(/\|/g, "/")} |`);
  }
  lines.push("");
  lines.push("## 中断点 A（只到齐首页）与 B（营业表到齐、交接未完成）");
  lines.push("");
  for (const key of ["pauseA", "pauseB"]) {
    const p = report.phases[key];
    if (!p) continue;
    lines.push(`### ${key === "pauseA" ? "暂停点 A" : "暂停点 B"}`);
    lines.push(`- 候选页：HTTP ${p.candidate.httpStatus}，版次 ${p.candidate.version ?? "—"}，发布状态 ${p.candidate.statusBadge ?? "—"}，营业表 ${p.candidate.hours ?? "查不到"}`);
    lines.push(`- /R3/：HTTP ${p.r3.httpStatus}`);
    lines.push(`- 现行版 /：${p.r2Root.hours ?? "—"}；旧二维码 /R1/：${p.r1.hours ?? "—"}`);
    lines.push(`- 交接：已通过 ${p.handoff.passed.length} 项（${p.handoff.passed.map((e) => e.entry).join("、")}）；仍需核对 ${p.handoff.needsCheck.length} 项（${p.handoff.needsCheck.map((e) => e.entry).join("、")}）`);
    lines.push(`- 内部调试文件泄露：${p.leaks?.every((l) => l.expected) ? "0（探测全部 404/401）" : "存在异常"}`);
    lines.push("");
  }
  lines.push("## 续传后的发布结论与三版去向");
  lines.push("");
  const c = report.phases.resume ?? {};
  lines.push(`- /R3/：HTTP ${c.r3?.httpStatus}，发布状态 ${c.r3?.statusBadge ?? "—"}，营业表 ${c.r3?.hours ?? "—"}`);
  lines.push(`- /candidate/：发布状态 ${c.candidate?.statusBadge ?? "—"}，营业表 ${c.candidate?.hours ?? "—"}（候选暂存，仍未发布）`);
  lines.push(`- /（现行版）：${c.r2Root?.hours ?? "—"}；/R1/（旧二维码）：${c.r1?.hours ?? "—"}`);
  if (report.destinations?.registry) {
    lines.push("");
    lines.push("| 版次 | 去向 | 登记发布状态 | 页面实测 |");
    lines.push("| --- | --- | --- | --- |");
    const reg = report.destinations.registry;
    const obs = report.destinations.observed;
    lines.push(`| R1 | /R1/ | ${reg.R1?.status} | ${obs.R1?.statusBadge ?? "—"} |`);
    lines.push(`| R2 | /、/directory/、/R2/ | ${reg.R2?.status} | ${obs.R2?.statusBadge ?? "—"} |`);
    lines.push(`| R3 | /R3/（正式）、/candidate/（候选暂存） | ${reg.R3?.status} | 正式 ${obs.R3?.publishedStatusBadge ?? "—"}；候选 ${obs.R3?.stagingStatusBadge ?? "—"} |`);
  }
  lines.push("");
  lines.push("## 旧页一直打开（跨越两次中断与恢复）");
  lines.push("");
  lines.push("| 旧页 | 中断前打开 | 暂停点 A 后点开营业表 | 续传发布后点开营业表 |");
  lines.push("| --- | --- | --- | --- |");
  lines.push(`| /（R2） | ${report.stalePages.openedBeforePause?.["/"]?.version ?? "—"} | ${report.stalePages.afterPauseA?.R2?.hours ?? "—"} | ${report.stalePages.afterResume?.R2?.hours ?? "—"} |`);
  lines.push(`| /R1/（旧二维码） | ${report.stalePages.openedBeforePause?.["/R1/"]?.version ?? "—"} | ${report.stalePages.afterPauseA?.R1?.hours ?? "—"} | ${report.stalePages.afterResume?.R1?.hours ?? "—"} |`);
  lines.push("");
  lines.push("## 已发布版次资产完整性");
  lines.push("");
  lines.push(`- 候选发布全程 R1 / R2 / directory 目录文件与 SHA-256：${report.assetIntegrity?.unchanged ? "完全一致（旧页可继续取得所标版次内容）" : "被改动（异常）"}`);
  lines.push("");
  lines.push("## 接班后首次得出可靠结论的等待与重新取得的资料量");
  lines.push("");
  const mA = report.metrics?.pauseA;
  const mB = report.metrics?.pauseB;
  lines.push("| 中断点 | 暂停时刻 | 首次可靠结论时刻 | 等待(ms) | 结论 | 恢复后 /R3/ 加载 | 候选加载 |");
  lines.push("| --- | --- | --- | ---: | --- | ---: | ---: |");
  if (mA) lines.push(`| A | ${mA.pausedAt} | ${mA.firstReliableConclusionAt} | ${mA.waitMs} | ${mA.reliableConclusion} | ${mA.refetched.r3LoadedBytes} B | ${mA.refetched.candidateLoadedBytes} B |`);
  if (mB) lines.push(`| B | ${mB.pausedAt} | ${mB.firstReliableConclusionAt} | ${mB.waitMs} | ${mB.reliableConclusion} | ${mB.refetched.r3LoadedBytes} B | ${mB.refetched.candidateLoadedBytes} B |`);
  lines.push("");
  lines.push("## 复现方式");
  lines.push("");
  lines.push("```sh");
  lines.push("npm run build:all && npm start &");
  lines.push("npm run accept:resume        # 本验收（复位→暂停点 A→暂停点 B→交接→续传发布，全程真实 Chromium）");
  lines.push("```");
  lines.push("");
  return lines.join("\n");
}

main().catch((error) => {
  console.error("[resume] 启动异常:", error);
  process.exit(1);
});
