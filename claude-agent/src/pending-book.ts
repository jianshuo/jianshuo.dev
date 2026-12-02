// src/pending-book.ts — 占位书：有人下了一本新书的订单，立刻在书架上放一本「等着写」的书（2026-12-02）。
//
// 从下单到真书上架之间有一段空档——排队、读 skill、联网调研、写大纲，少则三五分钟，前面有单
// 在写就更久。这段时间下单的人在书架上什么也看不到。所以收单（扣费成功、订单落档）的当下就
// 上架一本占位书，真书的目录页一发布就让位。
//
// 仍然只有一套机制：书架的真源是每本书的 `_src/book.json`，占位书就是一本只有这一份文件的书
// （`pending: true`）。书架条目、「等着写」角标、点开看到的等待页，都由 jianshuo.dev 的书架路由
// 从这份 book.json 出（functions/voicedrop/books/[[path]].js、functions/lib/books-shelf.js）。
// 这里只管三次上传：
//   - 上架：book.json = { pending:true, createdAt, title, owner, … }
//   - 让位：book.json = { moved:"<真书 slug>" }——没有 createdAt，书架立刻摘掉它；
//           占位书的地址从此 302 到真书（还开着等待页的人自动过去）。
//   - 撤下：book.json = { cancelled:true }——订单没写成、已退款。
// 三次都是尽力而为：占位书只是给人看的，传不上去绝不影响收单和写书。
import { publisherToken } from "./bookmeta.js";

const FILES_API = "https://jianshuo.dev/files/api";

/** 占位书的 slug：order-<任务号前 12 位十六进制>。与真书的 slug（建筑师起的英文短名）不会撞。 */
export function pendingSlug(jobId: string): string {
  return "order-" + jobId.toLowerCase().replace(/[^0-9a-f]/g, "").slice(0, 12);
}

/** 占位书的书名：种子的第一行，压成一行、最多 24 个字。一个词 / 一句话的种子原样就是书名的样子；
 *  贴了整篇文章的种子只露开头一句。真书名要等建筑师起。 */
export function pendingTitle(seed: string): string {
  const line = (seed.split(/\r?\n/).map((l) => l.trim()).find((l) => l) ?? "").replace(/\s+/g, " ");
  const chars = [...line];
  if (!chars.length) return "一本新书";
  return chars.length > 24 ? chars.slice(0, 24).join("") + "…" : line;
}

export type PendingOrder = { jobId: string; seed: string; scope: string; author: string; hidden?: boolean; startedAt: number };

/** 占位书的 book.json。author 显式写出（没署名就是空串）——书架据此不去回落主人的 profile 名。 */
export function pendingBookJson(o: PendingOrder): Record<string, unknown> {
  return {
    slug: pendingSlug(o.jobId),
    title: pendingTitle(o.seed),
    pending: true,
    jobId: o.jobId,
    ...(o.scope ? { owner: o.scope } : {}),
    author: o.author || "",
    ...(o.hidden ? { hidden: true } : {}),   // 勾了「隐藏」的订单：占位书也只有主人看得到
    createdAt: o.startedAt,
    chapters: [],
  };
}

async function putBookJson(slug: string, doc: Record<string, unknown>): Promise<boolean> {
  try {
    const tok = await publisherToken();
    if (!tok) throw new Error("no publisher token");
    const r = await fetch(`${FILES_API}/upload/books/${slug}/_src/book.json`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${tok}`, "Content-Type": "application/json" },
      body: JSON.stringify(doc, null, 2) + "\n",
    });
    if (!r.ok) throw new Error(`upload ${r.status}`);
    return true;
  } catch (e) {
    console.error(`[pending-book] ${slug}:`, e instanceof Error ? e.message : e);
    return false;
  }
}

/** 收单即上架。 */
export async function placePendingBook(o: PendingOrder): Promise<void> {
  const doc = pendingBookJson(o);
  if (await putBookJson(String(doc.slug), doc)) console.log(`[pending-book] placed ${doc.slug} 「${doc.title}」`);
}

/** 真书上架了 → 让位（moved）；订单没写成 → 撤下（cancelled）。可重复调用。 */
export async function retirePendingBook(jobId: string, to: { moved: string } | { cancelled: true }): Promise<void> {
  const slug = pendingSlug(jobId);
  if (await putBookJson(slug, { slug, jobId, ...to })) {
    console.log(`[pending-book] retired ${slug} → ${"moved" in to ? to.moved : "cancelled"}`);
  }
}
