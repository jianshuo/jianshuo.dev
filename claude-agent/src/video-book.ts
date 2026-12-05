// src/video-book.ts — 视频书（书架「动画版」，2026-10-25）。
//
// 登录用户第一次打开 voicedrop.cn/books/<slug>/video/，就来这里下单；
// 做完的成品永久放在 R2 books/<slug>/video/，之后直接回源，不再做第二次。不扣费。
//
// **只有登录用户能下单（2026-12-05，用户定）**：下单请求必须带 VoiceDrop 用户 bearer，拿它去问
// files API 的 whoami，verified 为真（Apple / 微信登录，或绑过实名的匿名身份）才收单。
// 此前是「页面脚本一打开就下单」，会跑脚本的爬虫把书架逐本点一遍就能把队列占满。
// 现在网页不再下单（它没有登录身份），只有 App 用登录身份下；查进度（/status）照旧谁都能看。
//
// 做法：每单交给 claude-agent 用户管理器的瞬态单元 video-<slug> 跑 wjs-voicedrop-creating-motion-book 的
// cloud/run_book.sh——在 VPS 本机的做书账号 mb 里（2026-11-10 起，不再开 Vultr 机器）无人值守 Claude Code 做完 HTML、发布到书架。
// 单元和 web 进程不同 cgroup，发版重启不影响正在做的书。进度在 $MB_ROOT/books/<slug>/state.json（run_book.sh 写）。
//
// 登录之外还有三道闸（环境变量可调）：
//   · 只做写完的书，一本只做一次（已发布直接答 done；在做/排队不重复下单；失败 6 小时内不重试）
//   · 全局同时只做 VIDEO_MAX_CONCURRENT 本（缺省 1，做书账号只有一个，run_book.sh 另有 worker.lock 兜底）——Claude 额度和写书引擎共用
//   · 每 24 小时最多开工 VIDEO_MAX_PER_DAY 本（缺省 2），排队上限 VIDEO_MAX_QUEUE（缺省 20）
// 没有 reaper 了：run_book.sh 被杀留下的残留进程由下一单开工时清，Claude 进程自带 timeout。
// 取消（2026-11-02）：router 状态页「排队」栏每本书一个取消按钮 → POST /api/video-queue/cancel?slug=（不在 Caddy 豁免里，
//   走 lab 的 basic_auth）。删队列文件 + 写 cancelled/<slug>.json，VIDEO_CANCEL_DAYS（缺省 7）天内书架页打开也不再自动下单。
//   只撤排队的，已开工的不管。
//
// 纯函数 decideVideo 不碰网络和进程，可单测（test/video-book.test.mjs）。
import { spawn } from "node:child_process";
import { appendFile, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import { busEnv } from "./book-launch.js";
import { putQueue } from "./router-client.js";

export const MB_ROOT = process.env.MB_ROOT ?? "/opt/claude-agent/motion-book";
const QUEUE_DIR = join(MB_ROOT, "queue");
const BOOKS_DIR = join(MB_ROOT, "books");
const LAUNCH_LOG = join(MB_ROOT, "launches.log");
const SKILL_CLOUD = join(MB_ROOT, "claude-skills/wjs-voicedrop-creating-motion-book/cloud");
const MAX_CONCURRENT = Number(process.env.VIDEO_MAX_CONCURRENT ?? 1);
const MAX_PER_DAY = Number(process.env.VIDEO_MAX_PER_DAY ?? 2);
const MAX_QUEUE = Number(process.env.VIDEO_MAX_QUEUE ?? 20);
const FAIL_COOLDOWN_MS = 6 * 3600 * 1000;
const CANCEL_DIR = join(MB_ROOT, "cancelled");
const CANCEL_MS = Number(process.env.VIDEO_CANCEL_DAYS ?? 7) * 24 * 3600 * 1000;
const SHELF = "https://jianshuo.dev/voicedrop/books";
const FILES_API = process.env.FILES_API ?? "https://jianshuo.dev/files/api";
const PUBLIC = "https://voicedrop.cn/books";
const SYSTEMD_RUN = process.env.SYSTEMD_RUN_BIN ?? "systemd-run";
const SYSTEMCTL = process.env.SYSTEMCTL_BIN ?? "systemctl";
export const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,80}$/;

export type VideoState = { state: string; step?: string; startedAt?: number; updatedAt?: number; url?: string; error?: string; only?: string };
export type VideoFacts = {
  published: boolean; running: boolean; queued: number | null;   // queued = 排第几（1 起），null = 不在队里
  state: VideoState | null; trigger: boolean; now: number;
  cancelledAt?: number | null;   // 状态页取消过的时间（cancelled/<slug>.json），没取消过是 null
};
export type VideoDecision =
  | { kind: "answer"; status: number; body: Record<string, unknown> }
  | { kind: "enqueue" };

/** 下单的人登录过吗。问 files API（同一条实名规则，不在这里另写一套）；问不到按没登录算。 */
export async function isVerifiedUser(auth: string | undefined, fetcher: typeof fetch = fetch): Promise<boolean> {
  if (!auth || !/^Bearer \S+/.test(auth)) return false;
  try {
    const r = await fetcher(`${FILES_API}/whoami`, { headers: { Authorization: auth }, signal: AbortSignal.timeout(15000) });
    if (!r.ok) return false;
    return ((await r.json()) as { verified?: unknown })?.verified === true;
  } catch { return false; }
}

/** 没登录的人来下单：能答的照答（做完了 / 在做 / 排队 / 失败），只有「本来会开工」的那一种改答 login_required。 */
export function gateAnonymous(d: VideoDecision): VideoDecision {
  const none = d.kind === "answer" && d.body.state === "none";
  return none ? { kind: "answer", status: 401, body: { state: "login_required", error: "登录后才能开始制作" } } : d;
}

export const videoUrl = (slug: string) => `${PUBLIC}/${slug}/video/`;
export const videoUnit = (slug: string) => `video-${slug}`;

/** 只看事实做决定：已发布 → done；在做 → 进度；排队 → 第几位；失败冷却中 → failed；不触发 → none；否则入队。 */
export function decideVideo(slug: string, f: VideoFacts): VideoDecision {
  if (f.published) return { kind: "answer", status: 200, body: { state: "done", url: videoUrl(slug) } };
  const fresh = f.state?.state && f.state.state !== "failed" && f.state.state !== "done";   // state.json 还是上一轮的就不拿它的步骤
  if (f.running) return { kind: "answer", status: 202, body: { state: fresh ? f.state!.state : "booting",
    step: (fresh && publicText(f.state!.step)) || "开机中", startedAt: f.state?.startedAt, updatedAt: f.state?.updatedAt } };
  if (f.queued !== null) return { kind: "answer", status: 202, body: { state: "queued", position: f.queued } };
  const failedRecently = f.state?.state === "failed" && f.now - (f.state.updatedAt ?? 0) < FAIL_COOLDOWN_MS;
  // 失败只给一句步骤（过 publicText），不给 error / logTail——那里面是内部日志
  if (failedRecently) return { kind: "answer", status: 200, body: { state: "failed", step: publicText(f.state!.step) || "这次没做成",
    retryAfter: (f.state!.updatedAt ?? 0) + FAIL_COOLDOWN_MS } };
  // 取消过的：等待页已认识 not_ready（「暂时还做不了」+ error），书架页不用改
  if (f.cancelledAt && f.now - f.cancelledAt < CANCEL_MS) return { kind: "answer", status: 200, body: { state: "not_ready", error: "这本书的动画版先不做了" } };
  if (!f.trigger) return { kind: "answer", status: 200, body: { state: "none" } };
  return { kind: "enqueue" };
}

// ── 事实收集 ─────────────────────────────────────────────────────────────
async function published(slug: string): Promise<boolean> {
  try { return (await fetch(`${SHELF}/${slug}/video/index.html`, { method: "HEAD", signal: AbortSignal.timeout(15000) })).ok; } catch { return false; }
}
/** 书写完了吗（全部章 done）。写完才值得开机。 */
async function bookReady(slug: string): Promise<{ ok: boolean; title?: string; why?: string }> {
  try {
    const r = await fetch(`${SHELF}/${slug}/_src/book.json?_=${Date.now()}`, { signal: AbortSignal.timeout(15000) });
    if (!r.ok) return { ok: false, why: "书架上没有这本书" };
    const b = await r.json(), ch = Array.isArray(b?.chapters) ? b.chapters : [];
    if (!ch.length) return { ok: false, why: "这本书还没有章节" };
    const left = ch.filter((c: any) => c?.status !== "done").length;
    return left ? { ok: false, why: `还有 ${left} 章没写完` } : { ok: true, title: String(b.title ?? slug) };
  } catch (e: any) { return { ok: false, why: `读书架失败：${e?.message ?? e}` }; }
}
/** 对外文字的最后一道过滤：删路径（至少两段才算，「13/13 章」这种分数不动，段里可以有中文）、IP、UUID（机器 ID）、内部文件名。
 *  2026-10-25 第一单的旧脚本把 cloud.log 尾巴写进了 error，带着服务器路径和机器 ID 漏到了公开接口上。 */
export function publicText(s: unknown): string {
  return String(s ?? "")
    .replace(/(?:~|\.{0,2})?(?:\/[^\s/，。：；、（）《》"'“”]+){2,}\/?/g, "")
    .replace(/\b\d{1,3}(?:\.\d{1,3}){3}\b/g, "")
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, "")
    .replace(/[\w.-]+\.(?:log|err|json|jsonl|sh|mjs|js|py|txt|env)\b/gi, "")
    .replace(/（\s*[/／、,，\s]*）/g, "").replace(/\s{2,}/g, " ").trim().slice(0, 200);
}
/** 对外日志（run_book.sh 写的 events.json）：只给时间＋一句步骤，每句再过 publicText。 */
export function publicEvents(raw: unknown): { t: number; text: string }[] {
  if (!Array.isArray(raw)) return [];
  return raw.slice(-300).filter((e: any) => e && typeof e.text === "string" && Number.isFinite(e.t))
    .map((e: any) => ({ t: Number(e.t), text: publicText(e.text) }))
    .filter((e) => e.text);
}
async function readEvents(slug: string) {
  try { return publicEvents(JSON.parse(await readFile(join(BOOKS_DIR, slug, "events.json"), "utf8"))); } catch { return []; }
}
async function readState(slug: string): Promise<VideoState | null> {
  try { return JSON.parse(await readFile(join(BOOKS_DIR, slug, "state.json"), "utf8")); } catch { return null; }
}
async function queueList(): Promise<{ slug: string; requestedAt: number }[]> {
  let names: string[] = [];
  try { names = (await readdir(QUEUE_DIR)).filter((n) => n.endsWith(".json")); } catch { return []; }
  const recs = await Promise.all(names.map(async (n) => { try { return JSON.parse(await readFile(join(QUEUE_DIR, n), "utf8")); } catch { return null; } }));
  return recs.filter((r) => r && SLUG_RE.test(r.slug)).sort((a, b) => a.requestedAt - b.requestedAt);
}
function activeVideoUnits(): Promise<Set<string>> {
  return new Promise((resolve) => {
    const child = spawn(SYSTEMCTL, ["--user", "list-units", "--plain", "--no-legend", "video-*"], { env: { ...process.env, ...busEnv() }, stdio: ["ignore", "pipe", "ignore"] });
    let out = ""; child.stdout.setEncoding("utf8"); child.stdout.on("data", (c: string) => (out += c));
    child.on("error", () => resolve(new Set()));
    child.on("close", () => {
      const set = new Set<string>();
      for (const ln of out.split("\n")) { const [name, , active] = ln.trim().split(/\s+/); if (name?.endsWith(".service") && active === "active") set.add(name.slice(0, -8)); }
      resolve(set);
    });
  });
}
async function launchTimes(since: number): Promise<number[]> {
  try { return (await readFile(LAUNCH_LOG, "utf8")).split("\n").map((l) => Number(l.split(" ")[0])).filter((t) => t >= since).sort((a, b) => a - b); } catch { return []; }
}
const launchesSince = async (ts: number) => (await launchTimes(ts)).length;

/** 北京时间「10-26 18:50」 */
const bj = (ms: number) => { const d = new Date(ms + 8 * 3600_000).toISOString(); return `${d.slice(5, 10)} ${d.slice(11, 16)}`; };

/** 给 engine-router 状态页（lab.jianshuo.dev/router/）的排队快照：书目、24 小时配额、下个名额什么时候空出来。
 *  纯函数，单测在 test/video-book.test.mjs。在做的那本由 run_book.sh 的租约自己显示，这里只管排队的。 */
export function queueSnapshot(queue: { slug: string; title?: string; requestedAt: number }[], running: number, launches: number[], now: number) {
  const day = 24 * 3600 * 1000;
  const inWindow = launches.filter((t) => t > now - day).sort((a, b) => a - b);
  const left = MAX_PER_DAY - inWindow.length;
  // 第 i 本（从 0 起）要等第 i - left + 1 个名额：额度用满时就是窗口里第 i - left 次开工过 24 小时
  const slotNote = (i: number) => (i < left ? "额度有，等前一本做完" : inWindow[i - left] != null ? `额度 ${bj(inWindow[i - left] + day)} 空出` : "额度要等再往后的名额");
  const parts = [`24 小时内已开工 ${inWindow.length}/${MAX_PER_DAY} 本`, `在做 ${running}/${MAX_CONCURRENT} 本`];
  if (queue.length && left <= 0 && inWindow.length) parts.push(`下个名额 ${bj(inWindow[0] + day)}`);
  return {
    title: "视频书（书架动画版）",
    note: parts.join(" · "),
    items: queue.map((q, i) => ({ label: `《${q.title ?? q.slug}》`, at: q.requestedAt, note: `${q.slug} · ${slotNote(i)}`,
      cancel: `/api/video-queue/cancel?slug=${q.slug}` })),
  };
}
let reportFailed = false;
async function reportQueue(queue: { slug: string; title?: string; requestedAt: number }[], running: number) {
  if (!process.env.ROUTER_TOKEN) return;
  try {
    await putQueue("video-book", queueSnapshot(queue, running, await launchTimes(Date.now() - 24 * 3600 * 1000), Date.now()));
    reportFailed = false;
  } catch (e: any) {
    if (!reportFailed) console.error(`[video] 排队快照报给 router 失败：${e?.message ?? e}`);   // 只记第一次，别每分钟刷屏
    reportFailed = true;
  }
}

// ── 起单（泵）：一次只有一个泵在跑，免得两次请求各数一遍空位一起超额 ───────────────────
let pumpChain: Promise<unknown> = Promise.resolve();
export function pumpVideo(): Promise<string[]> {
  const p = pumpChain.then(async () => {
    const launched: string[] = [];
    const queue = await queueList();
    if (!queue.length) { await reportQueue([], (await activeVideoUnits()).size); return launched; }
    const active = await activeVideoUnits();
    let room = MAX_CONCURRENT - active.size;
    let budget = MAX_PER_DAY - (await launchesSince(Date.now() - 24 * 3600 * 1000));
    for (const q of queue) {
      if (room <= 0) break;
      if (budget <= 0) { console.log(`[video] 24 小时内已开工 ${MAX_PER_DAY} 本，排队 ${queue.length} 本等明天`); break; }
      if (active.has(videoUnit(q.slug))) { await rm(join(QUEUE_DIR, `${q.slug}.json`), { force: true }); continue; }
      const r = await launchVideoUnit(q.slug);
      if (r.ok) {
        await rm(join(QUEUE_DIR, `${q.slug}.json`), { force: true });
        await appendFile(LAUNCH_LOG, `${Date.now()} ${q.slug}\n`);
        console.log(`[video] 开工 ${q.slug}（${videoUnit(q.slug)}）`);
        launched.push(q.slug); room--; budget--;
      } else console.error(`[video] 起单失败 ${q.slug}：${r.error}`);   // 留在队里，下一轮再试
    }
    await reportQueue(queue.filter((q) => !launched.includes(q.slug)), active.size + launched.length);
    return launched;
  });
  pumpChain = p.catch((e) => console.error("[video] pump failed", e));
  return p as Promise<string[]>;
}
function launchVideoUnit(slug: string): Promise<{ ok: boolean; error: string }> {
  return new Promise((resolve) => {
    const child = spawn(SYSTEMD_RUN, ["--user", `--unit=${videoUnit(slug)}`, "--collect", "--quiet", `--description=voicedrop 视频书 ${slug}`,
      `--property=WorkingDirectory=${MB_ROOT}`, "--property=TimeoutStopSec=60", `--setenv=MB_ROOT=${MB_ROOT}`, `--setenv=HOME=${process.env.HOME ?? "/opt/claude-agent"}`,
      "/bin/bash", join(SKILL_CLOUD, "run_book.sh"), slug], { env: { ...process.env, ...busEnv() }, stdio: ["ignore", "ignore", "pipe"] });
    let err = ""; child.stderr.setEncoding("utf8"); child.stderr.on("data", (c: string) => (err = (err + c).slice(-800)));
    child.on("error", (e: any) => resolve({ ok: false, error: `systemd-run: ${e?.message ?? e}` }));
    child.on("close", (code) => resolve(code === 0 ? { ok: true, error: "" } : { ok: false, error: `exit ${code}: ${err.trim()}` }));
  });
}
// ── HTTP：GET|POST /api/video-book?slug=…（触发）  GET /api/video-book/status?slug=…（只查） ──
export async function handleVideoBook(req: IncomingMessage, res: ServerResponse, slug: string, trigger: boolean) {
  const send = (status: number, body: Record<string, unknown>) =>
    res.writeHead(status, { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*", "Cache-Control": "no-store" }).end(JSON.stringify({ slug, ...body }));
  if (!SLUG_RE.test(slug)) return send(400, { error: "bad slug" });
  const [pub, active, queue, state, cancelledAt] = await Promise.all([published(slug), activeVideoUnits(), queueList(), readState(slug), readCancelled(slug)]);
  const pos = queue.findIndex((q) => q.slug === slug);
  // 下单要登录：没登录的当成只查（trigger:false），本来会开工的那种答 401 login_required。
  const allowed = trigger && (await isVerifiedUser(req.headers.authorization));
  const facts = { published: pub, running: active.has(videoUnit(slug)), queued: pos >= 0 ? pos + 1 : null, state, now: Date.now(), cancelledAt };
  const d = trigger && !allowed ? gateAnonymous(decideVideo(slug, { ...facts, trigger: false })) : decideVideo(slug, { ...facts, trigger: allowed });
  if (d.kind === "answer") {
    // 在做、失败的单带上制作日志（等待页「查看制作日志」展开看）；已完成/没开始的不带
    if (!["done", "none"].includes(String(d.body.state))) d.body.events = await readEvents(slug);
    return send(d.status, d.body);
  }
  if (queue.length >= MAX_QUEUE) return send(429, { state: "busy", error: `排队已满（${MAX_QUEUE} 本），晚点再来` });
  const ready = await bookReady(slug);
  if (!ready.ok) return send(409, { state: "not_ready", error: ready.why });
  await mkdir(QUEUE_DIR, { recursive: true });
  await writeFile(join(QUEUE_DIR, `${slug}.json`), JSON.stringify({ slug, title: ready.title, requestedAt: Date.now() }));
  console.log(`[video] 收单 ${slug}《${ready.title}》`);
  const launched = await pumpVideo();
  if (launched.includes(slug)) return send(202, { state: "booting", step: "开机中", startedAt: Date.now() });
  const q2 = await queueList();
  return send(202, { state: "queued", position: q2.findIndex((q) => q.slug === slug) + 1 });
}

async function readCancelled(slug: string): Promise<number | null> {
  try { return Number(JSON.parse(await readFile(join(CANCEL_DIR, `${slug}.json`), "utf8")).at) || null; } catch { return null; }
}

// ── HTTP：POST /api/video-queue/cancel?slug=…（router 状态页的取消按钮；basic_auth 后面） ──
// 排进泵的链里做，免得和正在开工的泵抢同一本。已开工（单元在跑）的不撤，答 running。
export async function cancelVideo(req: IncomingMessage, res: ServerResponse, slug: string) {
  const send = (status: number, body: Record<string, unknown>) =>
    res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" }).end(JSON.stringify({ slug, ...body }));
  if (req.method !== "POST") return send(405, { error: "POST only" });
  if (!SLUG_RE.test(slug)) return send(400, { error: "bad slug" });
  const p = pumpChain.then(async () => {
    const active = await activeVideoUnits();
    if (active.has(videoUnit(slug))) return { status: 409, body: { state: "running", error: "已经开工了，取消不了" } };
    const queue = await queueList();
    const wasQueued = queue.some((q) => q.slug === slug);
    await rm(join(QUEUE_DIR, `${slug}.json`), { force: true });
    await mkdir(CANCEL_DIR, { recursive: true });
    await writeFile(join(CANCEL_DIR, `${slug}.json`), JSON.stringify({ slug, at: Date.now() }));
    console.log(`[video] 取消 ${slug}${wasQueued ? "（从队里撤下）" : "（不在队里，只记取消）"}`);
    await reportQueue(queue.filter((q) => q.slug !== slug), active.size);
    return { status: 200, body: { state: "cancelled", wasQueued } };
  });
  pumpChain = p.catch((e) => console.error("[video] cancel failed", e));
  const r = await p;
  return send(r.status, r.body);
}

/** 服务起来后调用：每分钟泵一次（单元跑完腾出空位、过了 24 小时额度恢复，排队的才起得来）。 */
export function startVideoBook() {
  mkdir(QUEUE_DIR, { recursive: true }).catch(() => {});
  setInterval(() => pumpVideo().catch(() => {}), 60000).unref?.();
}
