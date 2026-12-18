// /api/uw-daily?t=TICKER —— 美股收益率图表（/a/stock-returns/）的 Unusual Whales 日线代理。
// UW 密钥只在服务端（Pages secret UW_API_KEY）。UW 的 /ohlc/1d 一次最多约一年，
// 所以按自然年翻页（最早 2016），往年页边缘缓存 7 天、当年页 60 秒；整份响应再缓存 60 秒。
// 返回：常规时段日线 OHLC（拆股调整、不含分红）+ 最新一笔（含夜盘/盘前/盘后）。

const FIRST_YEAR = 2016;
const UW = "https://api.unusualwhales.com/api/stock";

const json = (obj, status = 200, maxAge = 0) =>
  new Response(JSON.stringify(obj), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": maxAge ? `public, max-age=${maxAge}` : "no-store",
    },
  });

function etToday() {
  // YYYY-MM-DD in America/New_York
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York" }).format(new Date());
}

async function uwGet(env, path, ttl) {
  const cache = caches.default;
  const key = new Request(`https://uw-cache.jianshuo.dev${path}`);
  const hit = await cache.match(key);
  if (hit) return hit.json();
  let lastErr;
  for (let attempt = 0; attempt < 3; attempt++) {
    const r = await fetch(UW + path, {
      headers: { Authorization: `Bearer ${env.UW_API_KEY}`, Accept: "application/json" },
    });
    if (r.status === 429) {
      lastErr = "429";
      await new Promise((res) => setTimeout(res, 800 * (attempt + 1)));
      continue;
    }
    if (!r.ok) throw new Error(`UW ${r.status}`);
    const body = await r.json();
    await cache.put(
      key,
      new Response(JSON.stringify(body), { headers: { "Cache-Control": `public, max-age=${ttl}` } })
    );
    return body;
  }
  throw new Error(`UW ${lastErr}`);
}

export async function onRequestGet(context) {
  const { request, env } = context;
  if (!env.UW_API_KEY) return json({ error: "UW_API_KEY 未配置" }, 500);
  const url = new URL(request.url);
  const t = (url.searchParams.get("t") || "").trim().toUpperCase().replace(/\./g, "-");
  if (!/^[A-Z][A-Z0-9-]{0,9}$/.test(t)) return json({ error: "代码格式不对" }, 400);

  // 分时：/api/uw-daily?t=X&i=1m|5m|30m|1h —— UW 最近 2500 根（含盘前盘后，去掉夜盘），缓存 30 秒
  const iv = url.searchParams.get("i");
  if (iv) {
    if (!["1m", "5m", "30m", "1h"].includes(iv)) return json({ error: "周期只支持 1m/5m/30m/1h" }, 400);
    let body;
    try {
      body = await uwGet(env, `/${t}/ohlc/${iv}?limit=2500`, 30);
    } catch (e) {
      return json({ error: String(e.message || e) }, 502);
    }
    const rows = (body?.data || [])
      .filter((r) => r.market_time !== "ov" && r.close != null)
      .sort((a, b) => (a.start_time < b.start_time ? -1 : 1));
    if (!rows.length) return json({ error: `UW 没有 ${t} 的分时数据` }, 404, 30);
    return json(
      {
        t,
        i: iv,
        ts: rows.map((r) => Date.parse(r.start_time)),
        s: rows.map((r) => r.market_time),
        o: rows.map((r) => +r.open),
        h: rows.map((r) => +r.high),
        l: rows.map((r) => +r.low),
        c: rows.map((r) => +r.close),
        fetchedAt: new Date().toISOString(),
      },
      200,
      30
    );
  }

  const cache = caches.default;
  const fullKey = new Request(`https://jianshuo.dev/api/uw-daily?v=2&t=${t}`);
  const hit = await cache.match(fullKey);
  if (hit) return hit;

  const today = etToday();
  const curYear = +today.slice(0, 4);
  const years = [];
  for (let y = curYear; y >= FIRST_YEAR; y--) years.push(y);

  const pages = [];
  let latestRows = [];
  try {
    // 新→旧，每批 3 年并发；某年空了说明还没上市，停。
    outer: for (let i = 0; i < years.length; i += 3) {
      const batch = years.slice(i, i + 3);
      const res = await Promise.all(
        batch.map((y) => {
          const end = y === curYear ? today : `${y}-12-31`;
          const ttl = y === curYear ? 60 : 7 * 86400;
          return uwGet(env, `/${t}/ohlc/1d?end_date=${end}&limit=2500`, ttl);
        })
      );
      for (let k = 0; k < res.length; k++) {
        const rows = res[k]?.data || [];
        if (batch[k] === curYear) latestRows = rows;
        if (!rows.length) break outer;
        pages.push(rows);
      }
    }
  } catch (e) {
    return json({ error: String(e.message || e) }, 502);
  }

  if (!pages.length) return json({ error: `UW 没有 ${t} 的数据` }, 404, 60);

  const bars = new Map();
  for (const rows of pages)
    for (const r of rows)
      if (r.market_time === "r" && r.close != null && !bars.has(r.date))
        bars.set(r.date, [+r.open, +r.high, +r.low, +r.close]);
  const dates = [...bars.keys()].sort();
  const col = (k) => dates.map((d) => bars.get(d)[k]);
  const [o, h, l, c] = [col(0), col(1), col(2), col(3)];

  // 最新一笔：最近日期里按 po > r > pr > ov（夜盘）取
  let last = null;
  if (latestRows.length) {
    const top = latestRows.reduce((m, r) => (r.date > m ? r.date : m), "");
    const rank = (m) => ({ ov: 0, pr: 1, r: 2, po: 3 }[m] ?? -1);
    for (const r of latestRows)
      if (r.date === top && r.close != null && (!last || rank(r.market_time) > rank(last.session)))
        last = { date: r.date, session: r.market_time, price: +r.close };
  }

  let info = {};
  try {
    info = (await uwGet(env, `/${t}/info`, 86400))?.data || {};
  } catch (_) {}

  const resp = json(
    {
      t,
      name: info.full_name || info.short_name || t,
      sector: info.sector || null,
      d: dates,
      o,
      h,
      l,
      c,
      last,
      etToday: today,
      fetchedAt: new Date().toISOString(),
    },
    200,
    60
  );
  await cache.put(fullKey, resp.clone());
  return resp;
}
