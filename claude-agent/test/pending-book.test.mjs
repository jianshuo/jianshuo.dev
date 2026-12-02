// 占位书（下单即上架，书架上标「等着写」）的纯逻辑：slug、书名、book.json 的形状。
import { test } from "node:test";
import assert from "node:assert/strict";
import { pendingSlug, pendingTitle, pendingBookJson } from "../dist/pending-book.js";

test("占位书的 slug：order- + 任务号前 12 位十六进制，是合法书号、不会和真书撞", () => {
  const s = pendingSlug("5cfc4899-eac5-444c-b1ea-f10e223cbe9b");
  assert.equal(s, "order-5cfc4899eac5");
  assert.match(s, /^[a-z0-9][a-z0-9-]{0,79}$/);
  assert.notEqual(pendingSlug("5cfc4899-eac5-444c-b1ea-f10e223cbe9b"), pendingSlug("5cfc4899-eac6-444c-b1ea-f10e223cbe9b"));
});

test("占位书的书名：种子第一行，压成一行，最多 24 个字", () => {
  assert.equal(pendingTitle("CRWV"), "CRWV");
  assert.equal(pendingTitle("  月之暗面公司传记，从kimi到他的未来  "), "月之暗面公司传记，从kimi到他的未来");
  assert.equal(pendingTitle("\n\n第一行  有   空格\n第二行是正文……"), "第一行 有 空格");
  const long = pendingTitle("用一笔真实的期权交易，从头到尾讲透期权、隐含波动率、概率和交易心理。不是教人赌");
  assert.equal([...long].length, 25);                       // 24 个字 + 省略号
  assert.ok(long.endsWith("…"));
  assert.equal(pendingTitle("   \n  "), "一本新书");
  assert.equal([...pendingTitle("😀".repeat(30))].length, 25); // 按字（码点）截，不把表情切成两半
});

test("占位书的 book.json：pending、带任务号和主人、空章节清单；署名显式写出", () => {
  const b = pendingBookJson({ jobId: "5cfc4899-eac5-444c", seed: "CRWV", scope: "users/anon-x/", author: "", startedAt: 1795532344000 });
  assert.deepEqual(b, {
    slug: "order-5cfc4899eac5", title: "CRWV", pending: true, jobId: "5cfc4899-eac5-444c",
    owner: "users/anon-x/", author: "", createdAt: 1795532344000, chapters: [],
  });
  assert.equal("hidden" in b, false);
});

test("勾了隐藏的订单：占位书也 hidden（只有主人看得到）；有署名就带上", () => {
  const b = pendingBookJson({ jobId: "abc", seed: "x", scope: "users/anon-x/", author: "王建硕", hidden: true, startedAt: 1 });
  assert.equal(b.hidden, true);
  assert.equal(b.author, "王建硕");
});
