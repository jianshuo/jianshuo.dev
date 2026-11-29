// test/book-done-push.test.js — POST /agent/push/book-done（书写好了给主人发 APNs）
// lab 写书收尾时转发用户 bearer 调这里：谁的 token 就推给谁，link 用 voicedrop.cn
// 直链（绘本缺省 hidden 不上书架，跳书架会找不到书）。
import { vi, describe, it, expect, beforeEach } from "vitest";
vi.mock("agents", () => ({
  Agent: class Agent {},
  getAgentByName: async () => ({}),
}));
vi.mock("../src/push.js", () => ({ sendPush: vi.fn(async () => true) }));
import { sendPush } from "../src/push.js";
import { handleUsageRoute } from "../src/index.js";

const PATH = "/agent/push/book-done";
function call(env, { token, body } = {}) {
  const req = new Request("https://jianshuo.dev" + PATH, {
    method: "POST",
    headers: token ? { Authorization: "Bearer " + token } : {},
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return handleUsageRoute(new URL("https://jianshuo.dev" + PATH), req, env);
}

describe("push/book-done", () => {
  beforeEach(() => sendPush.mockClear());

  it("无 token → 401，不推", async () => {
    const r = await call({ SESSION_SECRET: "" }, { body: { slug: "a-book" } });
    expect(r.status).toBe(401);
    expect(sendPush).not.toHaveBeenCalled();
  });

  it("slug 不合法 → 400，不推", async () => {
    const r = await call({ SESSION_SECRET: "" },
      { token: "anon_owner_token_abcdefghijklmnop", body: { slug: "../etc", title: "x" } });
    expect(r.status).toBe(400);
    expect(sendPush).not.toHaveBeenCalled();
  });

  it("合法请求 → 200 并按 scope 推送，link 是 voicedrop.cn 直链", async () => {
    const r = await call({ SESSION_SECRET: "" },
      { token: "anon_owner_token_abcdefghijklmnop", body: { slug: "my-book", title: "小书" } });
    expect(r.status).toBe(200);
    expect((await r.json()).ok).toBe(true);
    expect(sendPush).toHaveBeenCalledTimes(1);
    const [, scope, msg] = sendPush.mock.calls[0];
    expect(scope).toBeTruthy();
    expect(msg.title).toBe("书写好了");
    expect(msg.body).toContain("《小书》");
    expect(msg.link).toBe("https://voicedrop.cn/books/my-book/");
  });

  it("没给书名也能推（兜底文案）", async () => {
    const r = await call({ SESSION_SECRET: "" },
      { token: "anon_owner_token_abcdefghijklmnop", body: { slug: "my-book" } });
    expect(r.status).toBe(200);
    expect(sendPush.mock.calls[0][2].body).toContain("你的书已经出炉");
  });
});

describe("push/book-first（第一章可以读了）", () => {
  beforeEach(() => sendPush.mockClear());
  const first = (env, { token, body } = {}) => {
    const u = "https://jianshuo.dev/agent/push/book-first";
    return handleUsageRoute(new URL(u), new Request(u, {
      method: "POST", headers: token ? { Authorization: "Bearer " + token } : {}, ...(body ? { body: JSON.stringify(body) } : {}),
    }), env);
  };

  it("无 token → 401；slug 不合法 → 400；都不推", async () => {
    expect((await first({ SESSION_SECRET: "" }, { body: { slug: "a-book" } })).status).toBe(401);
    expect((await first({ SESSION_SECRET: "" }, { token: "anon_owner_token_abcdefghijklmnop", body: { slug: "../etc" } })).status).toBe(400);
    expect(sendPush).not.toHaveBeenCalled();
  });

  it("合法请求 → 推「第一章可以读了」，link 是书的直链", async () => {
    const r = await first({ SESSION_SECRET: "" }, { token: "anon_owner_token_abcdefghijklmnop", body: { slug: "my-book", title: "小书" } });
    expect(r.status).toBe(200);
    const [, , msg] = sendPush.mock.calls[0];
    expect(msg.title).toBe("第一章可以读了");
    expect(msg.body).toContain("《小书》");
    expect(msg.link).toBe("https://voicedrop.cn/books/my-book/");
  });
});

describe("push/admin", () => {
  const callAdmin = (env, { token, body } = {}) =>
    handleUsageRoute(new URL("https://jianshuo.dev/agent/push/admin"),
      new Request("https://x/", { method: "POST", headers: token ? { Authorization: "Bearer " + token } : {},
        ...(body ? { body: JSON.stringify(body) } : {}) }), env);

  it("非管理员 → 403 不推", async () => {
    sendPush.mockClear();
    const r = await callAdmin({ SESSION_SECRET: "", ADMIN_SCOPE: "users/admin/" },
      { token: "anon_somebody_token_abcdefghijklm", body: { title: "x" } });
    expect(r.status).toBe(403);
    expect(sendPush).not.toHaveBeenCalled();
  });

  it("管理员本人 → 200 推送", async () => {
    sendPush.mockClear();
    const { anonScopeFromToken } = await import("../../functions/lib/auth.js");
    const tok = "anon_admin_token_abcdefghijklmnop";
    const scope = await anonScopeFromToken(tok);
    const r = await callAdmin({ SESSION_SECRET: "", ADMIN_SCOPE: scope },
      { token: tok, body: { title: "警报", body: "内容" } });
    expect(r.status).toBe(200);
    expect(sendPush).toHaveBeenCalledTimes(1);
    expect(sendPush.mock.calls[0][2].title).toBe("警报");
  });

  it("cc：管理员可抄送给别的账号（去重、过滤非法 id 和自己、最多 5 个）", async () => {
    sendPush.mockClear();
    const { anonScopeFromToken } = await import("../../functions/lib/auth.js");
    const tok = "anon_admin_token_abcdefghijklmnop";
    const scope = await anonScopeFromToken(tok);
    const cz = "anon-15a15a8f8fd17971f93556bdb75e400d";
    const r = await callAdmin({ SESSION_SECRET: "", ADMIN_SCOPE: scope },
      { token: tok, body: { title: "新订单", body: "内容", cc: [cz, `users/${cz}/`, "../evil", scope] } });
    expect(r.status).toBe(200);
    expect((await r.json()).cc).toBe(1);
    expect(sendPush).toHaveBeenCalledTimes(2);
    expect(sendPush.mock.calls[1][1]).toBe(`users/${cz}/`);
    expect(sendPush.mock.calls[1][2].source).toBe("ops-cc");
  });

  it("cc：非管理员带 cc 也是 403，一条都不推", async () => {
    sendPush.mockClear();
    const r = await callAdmin({ SESSION_SECRET: "", ADMIN_SCOPE: "users/admin/" },
      { token: "anon_somebody_token_abcdefghijklm", body: { title: "x", cc: ["anon-15a15a8f8fd17971f93556bdb75e400d"] } });
    expect(r.status).toBe(403);
    expect(sendPush).not.toHaveBeenCalled();
  });
});
