// jianshuo.dev/fatuus —— 「Fatuus 买菜记」。页面本体只有一份，在 fatuus 看板上
// （cg 机器，https://fatuus.jianshuo.dev/caicai，源码在 jianshuo/fatuus 的 src/paper_caicai.html）。
// 这里只做转发，让地址栏停在 jianshuo.dev/fatuus：
//   /fatuus            → 取 /caicai 的 HTML，把图片路径 /img/ 改成 /fatuus/img/，站内链接改成看板的绝对地址
//   /fatuus/img/<名字>  → 取看板的 /img/<名字>（只认小写字母数字和连字符的 jpg / webp）
// 页面里的交易数据由浏览器直接读 Hyperliquid 公开接口，不经过这里。
// 安全：上游 host 写死，路径只有这两种形状，不是开放代理。

const ORIGIN = 'https://fatuus.jianshuo.dev';
const text = (msg, status) => new Response(msg + '\n', { status, headers: { 'content-type': 'text/plain; charset=utf-8' } });

export async function onRequest({ params, request }) {
  if (request.method !== 'GET' && request.method !== 'HEAD') return text('method not allowed', 405);
  const segs = (Array.isArray(params.path) ? params.path : [params.path]).filter(Boolean);

  if (segs.length === 0) {
    if (new URL(request.url).pathname.endsWith('/')) return Response.redirect(new URL('/fatuus', request.url), 301);
    let r;
    try { r = await fetch(ORIGIN + '/caicai', { cf: { cacheTtl: 60, cacheEverything: true } }); }
    catch (e) { return text('Fatuus 的页面暂时取不到，稍后再试', 502); }
    if (!r.ok) return text('Fatuus 的页面暂时取不到，稍后再试', 502);
    const html = (await r.text())
      .replaceAll('/img/', '/fatuus/img/')
      .replaceAll('href="/"', `href="${ORIGIN}/"`)
      .replaceAll('href="/trades"', `href="${ORIGIN}/trades"`);
    return new Response(html, { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'public, max-age=60' } });
  }

  if (segs.length === 2 && segs[0] === 'img' && /^[a-z0-9-]+\.(jpg|webp)$/.test(segs[1])) {
    let r;
    try { r = await fetch(`${ORIGIN}/img/${segs[1]}`, { cf: { cacheTtl: 86400, cacheEverything: true } }); }
    catch (e) { return text('not found', 404); }
    // 看板对不存在的图也回 200（带一段 JSON 报错），所以要看类型
    if (!r.ok || !(r.headers.get('content-type') || '').startsWith('image/')) return text('not found', 404);
    return new Response(r.body, { headers: { 'content-type': r.headers.get('content-type') || 'application/octet-stream', 'cache-control': 'public, max-age=86400' } });
  }
  return text('not found', 404);
}
