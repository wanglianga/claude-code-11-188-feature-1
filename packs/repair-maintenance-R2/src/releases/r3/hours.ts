import table from "@edition-hours";

/**
 * R3 候选版专有营业表（第三版）。
 * 三版样本中 R3 只改一家网点的营业时间：松桥网点由 R2 的 10:00–18:00
 * 调整为 08:00–16:00，其余网点与 R2 一致（数据见 data/edition-hours.json R3）。
 * R3 的发布可能中断后继续：候选首页可先可见，但营业表 chunk 到齐前居民
 * 查不到接单时段；只有发布把关通过后 /R3/ 才会标为已发布。
 */

/** 返回 R3 版某网点的工作日接单/营业时间文本。 */
export function weekdayHours(outletId: string, injectFault = false): string {
  if (injectFault) {
    // 值班演练诊断点：生成带 [R3] 发行标识的真实浏览器报错。
    throw new Error(`[R3] Directory schedule unavailable for outlet ${outletId}`);
  }
  return table.stores[outletId]?.weekday ?? table.stores.songqiao.weekday;
}

/** 返回 R3 版某网点的周末时间（营业表的一部分）。 */
export function weekendHours(outletId: string): string | undefined {
  return table.stores[outletId]?.weekend;
}

export const R3_NOTICE = table.notice;
export const R3_BATCH = table.printedBatch;
