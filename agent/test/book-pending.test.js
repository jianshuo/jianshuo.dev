// test/book-pending.test.js — 占位书：下单即上架，标「等着写」；真书出来就让位。
// 占位书是一本只有 _src/book.json（pending:true）的书——书架、等待页都从这一份真源来。
import { describe, it, expect } from "vitest";
import { fakeEnv } from "./fakes.js";
import { onRequest } from "../../functions/voicedrop/books/[[path]].js";
import { anonScopeFromToken } from "../../functions/lib/auth.js";
import { PUBLISHER, SHELF_CACHE_KEY, patchShelf, isOrderSlug } from "../../functions/lib/books-shelf.js";

const OWNER_TOK = "anon_owner_token_abcdefghijklmnop";
const src = (slug) => `${PUBLISHER}${slug}/_src/book.json`;
const pending = (extra = {}) => JSON.stringify({
  slug: "order-5cfc4899", title: "CRWV", pending: true, jobId: "5cfc4899-eac5", createdAt: 1800000000000, chapters: [], author: "", ...extra,
});
const done = JSON.stringify({ slug: "entropy", title: "熵", createdAt: 1700000000000, author: "王建硕",
  chapters: [{ no: 1, title: "第一章", status: "done" }] });

const shelf = (env, { token } = {}) => onRequest({
  request: new Request("https://voicedrop.cn/books/?format=json", { headers: token ? { Authorization: "Bearer " + token } : {} }),
  env, params: { path: [] }, waitUntil: () => {},
});
const page = (env, path) => onRequest({ request: new Request(`https://voicedrop.cn/books/${path}`), env, params: { path: path.split("/").filter(Boolean) } });
const cache = (env) => JSON.parse(env.FILES._store.get(SHELF_CACHE_KEY));

describe("占位书上书架", () => {
  it("下单即上架：排在最前、带 pending、0 章；网页书架标「等着写」", async () => {
    const env = fakeEnv({ [src("entropy")]: done });
    await shelf(env);                                     // 书架缓存已建好
    env.FILES._store.set(src("order-5cfc4899"), pending());
    await patchShelf(env, "order-5cfc4899", pending());   // lab 上传 book.json 时 files API 调的就是它
    const { books } = await (await shelf(env)).json();
    expect(books[0].slug).toBe("order-5cfc4899");
    expect(books[0].pending).toBe(true);
    expect(books[0].chapters).toBe(0);
    expect(books[0].title).toBe("CRWV");
    expect(books.find((b) => b.slug === "entropy").pending).toBeUndefined();
    const html = await (await onRequest({ request: new Request("https://voicedrop.cn/books/"), env, params: { path: [] }, waitUntil: () => {} })).text();
    expect(html).toContain("等着写");
  });

  it("勾了隐藏的订单：占位书只有主人看得到", async () => {
    const owner = await anonScopeFromToken(OWNER_TOK);
    const env = fakeEnv({ [src("entropy")]: done, [src("order-5cfc4899")]: pending({ hidden: true, owner }) });
    expect((await (await shelf(env)).json()).books.map((b) => b.slug)).toEqual(["entropy"]);
    const mine = (await (await shelf(env, { token: OWNER_TOK })).json()).books;
    expect(mine[0].slug).toBe("order-5cfc4899");
    expect(mine[0].pending).toBe(true);
  });

  it("真书出来 → 占位书让位：book.json 改成 moved（不再有 createdAt），书架上立刻没有它", async () => {
    const env = fakeEnv({ [src("entropy")]: done, [src("order-5cfc4899")]: pending() });
    await shelf(env);
    expect(cache(env).books.some((b) => b.slug === "order-5cfc4899")).toBe(true);
    const moved = JSON.stringify({ slug: "order-5cfc4899", moved: "crwv", jobId: "5cfc4899-eac5" });
    env.FILES._store.set(src("order-5cfc4899"), moved);
    await patchShelf(env, "order-5cfc4899", moved);
    expect(cache(env).books.some((b) => b.slug === "order-5cfc4899")).toBe(false);
    expect((await (await shelf(env)).json()).books.map((b) => b.slug)).toEqual(["entropy"]);
  });
});

describe("占位书与后台巡检", () => {
  it("isOrderSlug 只认 order-<十六进制>", () => {
    expect(isOrderSlug("order-5cfc4899eac5")).toBe(true);
    expect(isOrderSlug("order-book")).toBe(false);        // 真书也可能叫 order-xxx，只有十六进制串才是占位书
    expect(isOrderSlug("entropy")).toBe(false);
    expect(isOrderSlug("")).toBe(false);
  });

  it("让位后留下的占位书文件夹：巡检不把它当新书去重读（订单再多也不增加巡检的读数）", async () => {
    const env = fakeEnv({ [src("entropy")]: done });
    await shelf(env);
    // 20 个已让位的旧订单 + 一本绕过 API 直写的真书
    for (let i = 0; i < 20; i++) {
      const slug = "order-" + String(i).padStart(4, "0") + "abcdef00";
      env.FILES._store.set(src(slug), JSON.stringify({ slug, moved: "entropy" }));
    }
    env.FILES._store.set(src("stowaway"), JSON.stringify({ slug: "stowaway", title: "偷渡的书", createdAt: 1800000000000, author: "", chapters: [] }));
    env.FILES._store.set(SHELF_CACHE_KEY, JSON.stringify({ ...cache(env), sweptAt: 0 }));
    const bg = [];
    await onRequest({ request: new Request("https://voicedrop.cn/books/?format=json"), env, params: { path: [] }, waitUntil: (p) => bg.push(p) });
    await Promise.all(bg);
    expect(Object.keys(cache(env).dirty)).toEqual(["stowaway"]);   // 真书被发现了，占位书文件夹一个都没进
  });
});

describe("占位书的页面", () => {
  it("等着写：等待页，带书名、自动刷新、不让搜索引擎收录", async () => {
    const env = fakeEnv({ [src("order-5cfc4899")]: pending({ title: "<b>CRWV</b>" }) });
    const r = await page(env, "order-5cfc4899/");
    expect(r.status).toBe(200);
    const html = await r.text();
    expect(html).toContain("已下单，等着写");
    expect(html).toContain("&lt;b&gt;CRWV&lt;/b&gt;");      // 书名来自用户的种子，必须转义
    expect(html).not.toContain("<b>CRWV</b>");
    expect(html).toContain('http-equiv="refresh"');
    expect(html).toContain("noindex");
    expect(r.headers.get("Cache-Control")).toBe("no-store");
  });

  it("真书出来之后：占位书的地址 302 到真书（相对跳转，两个域名都成立）", async () => {
    const env = fakeEnv({ [src("order-5cfc4899")]: JSON.stringify({ slug: "order-5cfc4899", moved: "crwv" }) });
    for (const p of ["order-5cfc4899/", "order-5cfc4899"]) {
      const r = await page(env, p);
      expect(r.status).toBe(302);
      expect(r.headers.get("Location")).toBe("../crwv/");
    }
  });

  it("moved 的值不像书号（防开放跳转）→ 不跳", async () => {
    const env = fakeEnv({ [src("order-x")]: JSON.stringify({ slug: "order-x", moved: "//evil.example/" }) });
    expect((await page(env, "order-x/")).status).toBe(404);
  });

  it("没写成：说明订单已取消，不再自动刷新", async () => {
    const env = fakeEnv({ [src("order-5cfc4899")]: JSON.stringify({ slug: "order-5cfc4899", title: "CRWV", cancelled: true }) });
    const html = await (await page(env, "order-5cfc4899/")).text();
    expect(html).toContain("没有写成");
    expect(html).not.toContain('http-equiv="refresh"');
  });

  it("普通的书、不存在的书不受影响", async () => {
    const env = fakeEnv({ [src("entropy")]: done, [`${PUBLISHER}entropy/index.html`]: "<html><body>目录</body></html>" });
    expect(await (await page(env, "entropy/")).text()).toContain("目录");
    expect((await page(env, "nope/")).status).toBe(404);
  });
});
