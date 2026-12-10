/**
 * 发布真相源（供构建、发布把关、服务器与验收共用）。
 *
 * 三版样本：
 *   R1  旧版——柜台旧二维码仍在使用，按印出时版次服务（时间冻结）；
 *   R2  现行版——根路径 /、目录前缀 /directory/、版次入口 /R2/ 当前对外；
 *   R3  候选版——只改一家（松桥）营业时间，随时可能暂停后继续。
 *
 * 每个发行版的 `status` 只有两种对外可见值：
 *   published —— 已发布（居民入口可正常取得营业表；候选不得标为已发布）
 *   candidate —— 候选/未发布（仅候选暂存入口可见，发布把关通过后才晋升）
 */
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** 各版次的入口布局。publishedEntries 是该版正式对外入口（须先通过发布把关）。 */
export const RELEASE_LAYOUT = {
  R1: {
    role: "旧版（柜台印出版次，旧二维码仍在使用）",
    publishedEntries: ["/R1/"],
    candidateEntries: [],
  },
  R2: {
    role: "现行目录（根路径与目录前缀）",
    publishedEntries: ["/", "/directory/", "/R2/"],
    candidateEntries: [],
  },
  R3: {
    role: "候选版（仅改松桥营业时间）",
    publishedEntries: ["/R3/"],
    candidateEntries: ["/candidate/"],
  },
};

/** 初始注册表：R1/R2 已发布；R3 为候选，未发布。 */
export function initialRegistry(now = new Date().toISOString()) {
  const hours = readHours();
  return {
    generatedAt: now,
    note: "发布状态注册表：published=已发布；candidate=候选/未发布。候选版不得标为已发布。",
    releases: {
      R1: {
        release: "R1",
        status: "published",
        role: RELEASE_LAYOUT.R1.role,
        entries: RELEASE_LAYOUT.R1.publishedEntries,
        publishedAt: null,
        hours: hours.R1.stores,
      },
      R2: {
        release: "R2",
        status: "published",
        role: RELEASE_LAYOUT.R2.role,
        entries: RELEASE_LAYOUT.R2.publishedEntries,
        publishedAt: null,
        hours: hours.R2.stores,
      },
      R3: {
        release: "R3",
        status: "candidate",
        role: RELEASE_LAYOUT.R3.role,
        entries: [],
        stagingEntries: RELEASE_LAYOUT.R3.candidateEntries,
        publishedAt: null,
        hours: hours.R3.stores,
        note: "候选版：首页可先可见，营业表到齐且交接完成后才允许发布；未发布前不得标为已发布。",
      },
    },
  };
}

function readHours() {
  return JSON.parse(readFileSync(join(repoRoot, "data/edition-hours.json"), "utf8"));
}

/** 每个入口目录写一份发布状态，供该目录页面判定“已发布/候选未发布”。 */
export function entryStatus(release, status, entryPath) {
  return {
    release,
    status,
    entry: entryPath,
    updatedAt: new Date().toISOString(),
    note: status === "published" ? "该入口已通过发布把关，标为已发布。" : "候选/未发布：发布把关通过前不得标为已发布。",
  };
}

export function writeJson(path, value) {
  writeFileSync(path, JSON.stringify(value, null, 2) + "\n");
  return path;
}
