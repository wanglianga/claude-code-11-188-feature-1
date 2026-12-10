/**
 * 组装公开静态站点 site/（三版）：
 *   site/                 <- R2（根路径入口，自包含副本）
 *   site/directory/       <- R2（带目录前缀的迁移入口，自包含副本）
 *   site/R2/              <- R2（现行版次命名入口，当前 dispatch 二维码）
 *   site/R1/              <- R1（旧二维码印出版入口，时间冻结）
 *   site/R3/              <- R3（候选版正式入口；仅在发布把关通过后存在）
 *   site/dispatch/        <- 服务车打印发行包（仅已发布版次）
 *
 * 已发布入口按“不可变资产保留”部署：
 *  - 沿用上一轮部署中该入口的 assets/ 细粒度文件（同内容同 hash 的文件不变），
 *    新构建只新增/替换变化的文件；不整体清空目录，确保“上一版页面一直开着的
 *    居民”仍能动态导入其旧版专属营业表 chunk（旧哈希文件仍在）。
 *  - R3 构建产物（.build/R3）不在此直接发布；由 scripts/publish-gate.mjs 按暂停点
 *    分阶段投放 /candidate/ 与 /R3/。
 *
 * 公开目录只复制 HTML/JS/CSS/图片等运行产物，绝不复制 *.map；
 * 并写出 reports/build-manifest.json（文件字节/哈希、入口与期望营业文本）。
 */
import { cpSync, mkdirSync, rmSync, readFileSync, writeFileSync, existsSync, readdirSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, join, resolve, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { initialRegistry, writeJson, entryStatus } from "./release-registry.mjs";
import { execFileSync } from "node:child_process";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const siteDir = join(repoRoot, "site");
const onlyArg = process.argv.indexOf("--only");
const only = onlyArg >= 0 ? process.argv[onlyArg + 1] : null;

const sha256 = (buf) => createHash("sha256").update(buf).digest("hex");

function isAssetRel(relPath) {
  return relPath === "assets" || relPath.startsWith("assets/");
}

/**
 * 把 .build/<R> 增量部署到 site/<target>：
 *  - 递归合并 assets/（保留仍被旧页面引用的旧内容 hash 文件，写入新文件）；
 *  - 覆盖 index.html（新到访拿新首页）；
 *  - 清除 target 下不属于该版入口的其它文件（不递归删除 assets/）。
 */
function deployIncremental(buildRelease, targetRel) {
  const src = join(repoRoot, ".build", buildRelease);
  const dest = join(siteDir, targetRel);
  mkdirSync(dest, { recursive: true });

  const walk = (dir, relPrefix, out) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const abs = join(dir, entry.name);
      const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(abs, rel, out);
      else out.push({ abs, rel });
    }
  };
  const files = [];
  walk(src, "", files);

  for (const file of files) {
    if (file.rel.endsWith(".map")) continue; // 映射不进公开包
    const target = join(dest, file.rel);
    mkdirSync(dirname(target), { recursive: true });
    cpSync(file.abs, target);
  }

  // 清理旧的非资产文件（HTML 等）以免残留上一版首页；assets 保留。
  for (const entry of readdirSync(dest, { withFileTypes: true })) {
    if (entry.isDirectory() && entry.name === "assets") continue;
    if (!entry.isDirectory() && entry.name.endsWith(".map")) {
      rmSync(join(dest, entry.name), { force: true });
    }
  }
  return dest;
}

if (!only) {
  // 全量重建保留 R1/R2/directory 入口（及其 assets 中的历史内容哈希文件，
  // 保证旧页可继续动态导入旧版营业表 chunk）；R3 与 candidate 由发布把关管理，
  // 重建时清空，回到“候选未发布”初始态。
  if (existsSync(siteDir)) {
    for (const entry of readdirSync(siteDir, { withFileTypes: true })) {
      const abs = join(siteDir, entry.name);
      if (entry.isDirectory() && ["R1", "R2", "directory"].includes(entry.name)) continue;
      if (entry.isDirectory()) {
        rmSync(abs, { recursive: true, force: true });
      } else if (entry.name.endsWith(".map")) {
        rmSync(abs, { force: true });
      }
    }
  }
} else {
  // 单版重建只处理该版入口（见下方 layout）。
}
mkdirSync(siteDir, { recursive: true });

const layout = [];
if (!only || only === "R2") {
  layout.push({ release: "R2", target: "", entry: "/", role: "根路径现行版入口" });
  layout.push({ release: "R2", target: "directory", entry: "/directory/", role: "目录前缀迁移入口" });
  layout.push({ release: "R2", target: "R2", entry: "/R2/", role: "现行版次二维码入口" });
}
if (!only || only === "R1") {
  layout.push({ release: "R1", target: "R1", entry: "/R1/", role: "旧二维码印出版入口" });
}

for (const item of layout) {
  const dest = deployIncremental(item.release, item.target);
  // 已发布入口写发布状态（页面据此标注“已发布”；候选版此处不会出现）
  writeJson(join(dest, "release-status.json"), entryStatus(item.release, "published", item.entry));
  console.log(`[deploy] ${item.release} -> site/${item.target || "(root)"}  (${item.entry} ${item.role})`);
}

// 打印发行包进入公开站点（只含公开信息与二维码；仅 R1/R2 已发布版次）
const dispatchSrc = join(repoRoot, "dispatch");
if (existsSync(dispatchSrc)) {
  cpSync(dispatchSrc, join(siteDir, "dispatch"), { recursive: true });
}

// 发布状态注册表：R1/R2 已发布，R3 候选（未发布、无正式入口）
const registry = initialRegistry();
writeJson(join(siteDir, "published.json"), registry);
writeFileSync(join(repoRoot, "reports/publication-registry.json"), JSON.stringify(registry, null, 2) + "\n");

// 重新构建即回到“候选未发布”初始态：同步复位发布会话（history 保存在 reports/publish-history.json），
// 避免上一轮续传的 published 会话与刚重建的 site/ 状态错位。
try {
  execFileSync(process.execPath, [join(repoRoot, "scripts/publish-gate.mjs"), "--fresh"], { cwd: repoRoot, stdio: "pipe" });
} catch (error) {
  console.warn("[deploy] 发布会话复位失败（若未先构建 R3 可忽略）：", String(error.message ?? error));
}

// 汇总构建清单
const outlets = JSON.parse(readFileSync(join(repoRoot, "data/outlets.json"), "utf8"));
const hoursTables = JSON.parse(readFileSync(join(repoRoot, "data/edition-hours.json"), "utf8"));

function collectFiles(dir) {
  const files = [];
  const walk = (current, rel) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const abs = join(current, entry.name);
      const relPath = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(abs, relPath);
      else {
        const buf = readFileSync(abs);
        files.push({ path: relPath, bytes: buf.length, sha256: sha256(buf) });
      }
    }
  };
  walk(dir, "");
  return files;
}

const releasesMeta = {};
for (const release of ["R1", "R2", "R3"]) {
  const buildDir = join(repoRoot, ".build", release);
  if (!existsSync(buildDir)) continue;
  const allBuildFiles = collectFiles(buildDir);
  const mapFiles = allBuildFiles.filter((f) => f.path.endsWith(".map"));
  const publicFiles = allBuildFiles.filter((f) => !f.path.endsWith(".map"));
  releasesMeta[release] = {
    buildDir: relative(repoRoot, buildDir),
    mapFiles: mapFiles.map((f) => ({ path: f.path, bytes: f.bytes })),
    publicBuildBytes: publicFiles.reduce((sum, f) => sum + f.bytes, 0),
    expectedHours: Object.fromEntries(
      outlets.map((o) => [o.id, hoursTables[release].stores[o.id]?.weekday ?? null]),
    ),
    entries: layout.filter((l) => l.release === release).map((l) => ({ target: l.target, entry: l.entry, role: l.role })),
  };
}

// 公开站点安全扫描：不得存在 map / sourceMappingURL / sourcesContent 痕迹
function scanSecurity(files, rootDir) {
  const mapLeakFiles = files.filter((f) => f.path.endsWith(".map")).map((f) => f.path);
  const sourceMappingRefs = [];
  for (const f of files) {
    if (/\.(js|css|html)$/.test(f.path)) {
      const content = readFileSync(join(rootDir, f.path), "utf8");
      if (content.includes("sourceMappingURL")) sourceMappingRefs.push(f.path);
    }
  }
  const internalSourceFiles = files.filter((f) => /\.(ts|tsx|mjs|map)$/.test(f.path)).map((f) => f.path);
  return {
    mapFilesInSite: mapLeakFiles,
    sourceMappingUrlRefs: sourceMappingRefs,
    internalSourceLikeFiles: internalSourceFiles,
    publicInternalSourceBytes: files
      .filter((f) => /\.(ts|tsx|map)$/.test(f.path))
      .reduce((s, f) => s + f.bytes, 0),
    publicDebugMapBytes: mapLeakFiles.length
      ? files.filter((f) => f.path.endsWith(".map")).reduce((s, f) => s + f.bytes, 0)
      : 0,
  };
}

const siteFiles = collectFiles(siteDir);
const securityScan = scanSecurity(siteFiles, siteDir);

const manifest = {
  generatedAt: new Date().toISOString(),
  siteDir: relative(repoRoot, siteDir),
  layout,
  releases: releasesMeta,
  publication: {
    published: ["R1", "R2"],
    candidate: ["R3"],
    note: "R3 候选版尚未发布；首页可先可见（/candidate/），营业表到齐且交接完成后由发布把关晋升 /R3/。",
  },
  securityScan,
  siteTotalBytes: siteFiles.reduce((s, f) => s + f.bytes, 0),
  siteFileCount: siteFiles.length,
};
mkdirSync(join(repoRoot, "reports"), { recursive: true });
writeFileSync(join(repoRoot, "reports/build-manifest.json"), JSON.stringify(manifest, null, 2));
console.log(
  `[deploy] site/ 共 ${manifest.siteFileCount} 个文件 / ${manifest.siteTotalBytes} 字节；` +
    `map 泄漏 ${securityScan.mapFilesInSite.length}，sourceMappingURL 引用 ${securityScan.sourceMappingUrlRefs.length}，内部源码类文件 ${securityScan.internalSourceLikeFiles.length}`,
);
if (securityScan.mapFilesInSite.length || securityScan.sourceMappingUrlRefs.length || securityScan.internalSourceLikeFiles.length) {
  console.error("[deploy] 公开包发现内部源码/调试映射，部署失败");
  process.exit(1);
}
