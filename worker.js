// 열매국어학원 수강 후기 API (Cloudflare Workers + KV)
const ORIGINS = ["https://yeolmae.graceyj.workers.dev", "https://graceyjlee.github.io"];
const enc = new TextEncoder();

function cors(req) {
  const o = req.headers.get("Origin");
  const h = { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" };
  if (o && ORIGINS.includes(o)) {
    h["Access-Control-Allow-Origin"] = o;
    h["Access-Control-Allow-Methods"] = "GET,POST,PATCH,DELETE,OPTIONS";
    h["Access-Control-Allow-Headers"] = "Content-Type,X-Admin-Key";
  }
  return h;
}
const json = (req, data, status = 200) => new Response(JSON.stringify(data), { status, headers: cors(req) });
const b64 = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf)));

async function hashPw(pw, saltB64) {
  const salt = saltB64 ? Uint8Array.from(atob(saltB64), (c) => c.charCodeAt(0)) : crypto.getRandomValues(new Uint8Array(16));
  const key = await crypto.subtle.importKey("raw", enc.encode(pw), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations: 100000 }, key, 256);
  return { salt: b64(salt), hash: b64(bits) };
}
function same(a, b) {
  if (a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}
async function isAdmin(env, pw) {
  if (!pw) return false;
  const rec = await env.REVIEWS.get("admin", "json");
  if (!rec) return false;
  const { hash } = await hashPw(pw, rec.salt);
  return same(hash, rec.hash);
}
async function getList(env) {
  return (await env.REVIEWS.get("reviews", "json")) || [];
}
const clean = (s, n) => String(s || "").replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, "").trim().slice(0, n);


// ---- 방문자 수 (하루에 같은 사람은 1명) ----
const BOT = /bot|crawl|spider|slurp|yeti|daum|kakaotalk-scrap|facebookexternalhit|preview|headless|lighthouse|curl|wget|python|monitor/i;
function kstDate(d = new Date()) {
  return new Date(d.getTime() + 9 * 3600e3).toISOString().slice(0, 10);
}
// 하루 숫자(방문자 수·상담 신청 수)만 D1 home_daily에 적음. 이름·연락처·IP 등은 넣지 않음.
// D1이 안 되더라도 페이지와 상담 접수는 그대로 되도록 오류는 삼킴.
async function saveDaily(env, day, visits, consults) {
  try {
    await env.DB.prepare(
      "INSERT INTO home_daily (day, visits, consults) VALUES (?1, ?2, ?3) ON CONFLICT(day) DO UPDATE SET " +
      "visits = MAX(visits, excluded.visits), consults = CASE WHEN excluded.consults > 0 THEN MAX(consults + 1, excluded.consults) ELSE consults END"
    ).bind(day, visits, consults).run();
  } catch {}
}
async function countVisit(req, env) {
  try {
    const ua = req.headers.get("User-Agent") || "";
    if (!ua || BOT.test(ua)) return;
    const ip = req.headers.get("CF-Connecting-IP") || "";
    const day = kstDate();
    const h = b64(await crypto.subtle.digest("SHA-256", enc.encode(day + "|" + ip + "|" + ua))).slice(0, 10);
    const key = "visits:" + day;
    const rec = (await env.REVIEWS.get(key, "json")) || { n: 0, seen: [] };
    if (rec.seen.includes(h)) return;
    rec.seen.push(h);
    rec.n = rec.seen.length;
    await env.REVIEWS.put(key, JSON.stringify(rec), { expirationTtl: 400 * 86400 });
    await saveDaily(env, day, rec.n, 0);
  } catch {}
}

async function ntfy(env, title, message) {
  try {
    const topic = await env.REVIEWS.get("ntfy_topic");
    if (!topic) return;
    await fetch("https://ntfy.sh/", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ topic, title, message, priority: 4, tags: ["cherries"], click: "https://yeolmae.graceyj.workers.dev/#admin" }) });
  } catch {}
}

async function api(req, env, url, ctx) {
  const p = url.pathname;
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors(req) });

  if (p === "/api/reviews" && req.method === "GET") {
    const list = (await getList(env)).map(({ ip, ...r }) => r);
    const hidden = (await env.REVIEWS.get("hidden_reviews", "json")) || [];
    const dates = (await env.REVIEWS.get("review_dates", "json")) || {};
    let base = [];
    try {
      const r = await env.ASSETS.fetch(new Request(new URL("/reviews.json", req.url)));
      if (r.ok) base = await r.json();
    } catch {}
    base = base.filter((r) => !hidden.includes(r.id)).map((r) => (dates[r.id] ? { ...r, date: dates[r.id] } : r));
    const all = list.concat(base);
    all.sort((x, y) => (y.date || "").localeCompare(x.date || ""));
    return json(req, all);
  }

  if (p === "/api/reviews" && req.method === "POST") {
    let b;
    try { b = await req.json(); } catch { return json(req, { error: "잘못된 요청이에요." }, 400); }
    if (b.website) return json(req, { ok: true }); // 스팸 봇 함정
    const name = clean(b.name, 20), cls = clean(b.cls, 30), text = clean(b.text, 1000);
    const rating = Math.min(5, Math.max(1, parseInt(b.rating, 10) || 5));
    if (!name || text.length < 5) return json(req, { error: "이름과 후기(5자 이상)를 입력해 주세요." }, 400);
    const ip = req.headers.get("CF-Connecting-IP") || "?";
    const rl = "rl:" + ip;
    if (await env.REVIEWS.get(rl)) return json(req, { error: "잠시 후 다시 올려 주세요." }, 429);
    await env.REVIEWS.put(rl, "1", { expirationTtl: 60 });
    const list = await getList(env);
    const item = { id: crypto.randomUUID(), name, cls, text, rating, date: new Date().toISOString().slice(0, 10) };
    list.unshift(item);
    await env.REVIEWS.put("reviews", JSON.stringify(list.slice(0, 500)));
    return json(req, item, 201);
  }

  if (p.startsWith("/api/reviews/") && req.method === "DELETE") {
    if (!(await isAdmin(env, req.headers.get("X-Admin-Key")))) return json(req, { error: "관리자 비밀번호가 맞지 않아요." }, 401);
    const id = decodeURIComponent(p.slice("/api/reviews/".length));
    const list = await getList(env);
    if (list.some((r) => r.id === id)) {
      await env.REVIEWS.put("reviews", JSON.stringify(list.filter((r) => r.id !== id)));
    } else {
      const hidden = (await env.REVIEWS.get("hidden_reviews", "json")) || [];
      if (!hidden.includes(id)) hidden.push(id.slice(0, 40));
      await env.REVIEWS.put("hidden_reviews", JSON.stringify(hidden.slice(-500)));
    }
    return json(req, { ok: true });
  }

  if (p.startsWith("/api/reviews/") && req.method === "PATCH") {
    if (!(await isAdmin(env, req.headers.get("X-Admin-Key")))) return json(req, { error: "관리자 비밀번호가 맞지 않아요." }, 401);
    let b;
    try { b = await req.json(); } catch { return json(req, { error: "잘못된 요청이에요." }, 400); }
    const date = String(b.date || "");
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || isNaN(Date.parse(date))) return json(req, { error: "날짜 형식이 맞지 않아요." }, 400);
    const id = decodeURIComponent(p.slice("/api/reviews/".length));
    const list = await getList(env);
    const hit = list.find((r) => r.id === id);
    if (!hit) {
      const dates = (await env.REVIEWS.get("review_dates", "json")) || {};
      dates[id.slice(0, 40)] = date;
      await env.REVIEWS.put("review_dates", JSON.stringify(dates));
      return json(req, { ok: true });
    }
    hit.date = date;
    list.sort((a, c) => (a.date < c.date ? 1 : a.date > c.date ? -1 : 0));
    await env.REVIEWS.put("reviews", JSON.stringify(list));
    return json(req, { ok: true });
  }

  if (p === "/api/admin/status" && req.method === "GET") {
    return json(req, { setup: !!(await env.REVIEWS.get("admin")) });
  }

  if (p === "/api/admin/setup" && req.method === "POST") {
    if (await env.REVIEWS.get("admin")) return json(req, { error: "이미 비밀번호가 정해져 있어요." }, 409);
    let b;
    try { b = await req.json(); } catch { return json(req, { error: "잘못된 요청이에요." }, 400); }
    const pw = String(b.password || "");
    if (pw.length < 6) return json(req, { error: "비밀번호는 6자 이상으로 정해 주세요." }, 400);
    await env.REVIEWS.put("admin", JSON.stringify(await hashPw(pw)));
    return json(req, { ok: true });
  }

  // ---- 상담 신청 ----
  if (p === "/api/consult" && req.method === "POST") {
    let b;
    try { b = await req.json(); } catch { return json(req, { error: "잘못된 요청이에요." }, 400); }
    if (b.hp) return json(req, { ok: true });
    if (!b.agree) return json(req, { error: "개인정보 수집·이용에 동의해 주세요." }, 400);
    const name = clean(b.name, 20), phone = clean(b.phone, 20);
    if (!name || !/^[0-9\-\s+]{9,20}$/.test(phone)) return json(req, { error: "이름과 연락처를 확인해 주세요." }, 400);
    const ip = req.headers.get("CF-Connecting-IP") || "";
    const day = kstDate();
    const rk = "consult_rl:" + day + ":" + ip;
    const cnt = parseInt((await env.REVIEWS.get(rk)) || "0");
    if (cnt >= 5) return json(req, { error: "오늘은 더 보낼 수 없어요. 02-474-3773으로 전화 주세요." }, 429);
    await env.REVIEWS.put(rk, String(cnt + 1), { expirationTtl: 86400 * 2 });
    const list = (await env.REVIEWS.get("consults", "json")) || [];
    const now = new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 16).replace("T", " ");
    list.unshift({ id: crypto.randomUUID().slice(0, 8), date: now, name, phone, school: clean(b.school, 20), grade: clean(b.grade, 20), text: clean(b.text, 500) });
    await env.REVIEWS.put("consults", JSON.stringify(list.slice(0, 500)));
    ctx.waitUntil(saveDaily(env, day, 0, list.filter((c) => c.date.startsWith(day)).length));
    await ntfy(env, "새 상담 신청", "홈페이지에 상담 신청이 들어왔어요. 관리자 화면에서 확인해 주세요.");
    return json(req, { ok: true });
  }
  if (p === "/api/admin/consults" && req.method === "GET") {
    if (!(await isAdmin(env, req.headers.get("X-Admin-Key")))) return json(req, { error: "관리자만 볼 수 있어요." }, 403);
    return json(req, (await env.REVIEWS.get("consults", "json")) || []);
  }
  if (p.startsWith("/api/admin/consults/") && req.method === "DELETE") {
    if (!(await isAdmin(env, req.headers.get("X-Admin-Key")))) return json(req, { error: "관리자만 할 수 있어요." }, 403);
    const id = decodeURIComponent(p.slice("/api/admin/consults/".length));
    const list = ((await env.REVIEWS.get("consults", "json")) || []).filter((c) => c.id !== id);
    await env.REVIEWS.put("consults", JSON.stringify(list));
    return json(req, { ok: true });
  }

  if (p === "/api/admin/notify") {
    if (!(await isAdmin(env, req.headers.get("X-Admin-Key")))) return json(req, { error: "관리자만 할 수 있어요." }, 403);
    if (req.method === "GET") return json(req, { topic: (await env.REVIEWS.get("ntfy_topic")) || "" });
    if (req.method === "POST") {
      let b = {};
      try { b = await req.json(); } catch {}
      if (b.action === "enable") {
        const r = crypto.getRandomValues(new Uint8Array(9));
        const topic = "yeolmae-" + Array.from(r, (x) => x.toString(16).padStart(2, "0")).join("");
        await env.REVIEWS.put("ntfy_topic", topic);
        return json(req, { topic });
      }
      if (b.action === "off") { await env.REVIEWS.delete("ntfy_topic"); return json(req, { topic: "" }); }
      if (b.action === "test") { await ntfy(env, "테스트 알림", "열매국어학원 홈페이지 알림이 잘 연결됐어요."); return json(req, { ok: true }); }
    }
  }

  // ---- 영상 (설명회 / 시험 분석) ----
  if (p === "/api/videos" && req.method === "GET") {
    const mine = (await env.REVIEWS.get("videos", "json")) || [];
    const hidden = (await env.REVIEWS.get("hidden_videos", "json")) || [];
    let base = [];
    try {
      const r = await env.ASSETS.fetch(new Request(new URL("/videos.json", req.url)));
      if (r.ok) base = await r.json();
    } catch {}
    const all = mine.concat(base.filter((v) => !hidden.includes(v.id)));
    all.sort((x, y) => (y.date || "").localeCompare(x.date || ""));
    return json(req, all);
  }
  if (p === "/api/videos" && req.method === "POST") {
    if (!(await isAdmin(env, req.headers.get("X-Admin-Key")))) return json(req, { error: "관리자만 할 수 있어요." }, 403);
    let b;
    try { b = await req.json(); } catch { return json(req, { error: "잘못된 요청이에요." }, 400); }
    const m = String(b.url || "").match(/(?:youtu\.be\/|v=|\/shorts\/|\/embed\/|\/live\/)([A-Za-z0-9_-]{11})/) || String(b.url || "").match(/^([A-Za-z0-9_-]{11})$/);
    if (!m) return json(req, { error: "유튜브 영상 주소를 확인해 주세요." }, 400);
    const cat = b.cat === "analysis" ? "analysis" : "seminar";
    const title = clean(b.title, 60);
    if (!title) return json(req, { error: "영상 제목을 적어 주세요." }, 400);
    const list = (await env.REVIEWS.get("videos", "json")) || [];
    list.unshift({ id: crypto.randomUUID().slice(0, 8), yt: m[1], cat, title, date: kstDate() });
    await env.REVIEWS.put("videos", JSON.stringify(list.slice(0, 200)));
    return json(req, { ok: true });
  }
  if (p.startsWith("/api/videos/") && req.method === "PUT") {
    if (!(await isAdmin(env, req.headers.get("X-Admin-Key")))) return json(req, { error: "관리자만 할 수 있어요." }, 403);
    const id = decodeURIComponent(p.slice("/api/videos/".length));
    let b;
    try { b = await req.json(); } catch { return json(req, { error: "잘못된 요청이에요." }, 400); }
    const title = clean(b.title, 60);
    if (!title) return json(req, { error: "영상 제목을 적어 주세요." }, 400);
    const cur = (await env.REVIEWS.get("videos", "json")) || [];
    let v = cur.find((x) => x.id === id);
    if (!v) {
      let base = [];
      try {
        const r = await env.ASSETS.fetch(new Request(new URL("/videos.json", req.url)));
        if (r.ok) base = await r.json();
      } catch {}
      const o = base.find((x) => x.id === id);
      if (!o) return json(req, { error: "영상을 찾지 못했어요." }, 404);
      v = Object.assign({}, o);
      cur.unshift(v);
      const hidden = (await env.REVIEWS.get("hidden_videos", "json")) || [];
      if (!hidden.includes(id)) hidden.push(id);
      await env.REVIEWS.put("hidden_videos", JSON.stringify(hidden));
    }
    v.title = title;
    if (b.cat === "analysis" || b.cat === "seminar") v.cat = b.cat;
    await env.REVIEWS.put("videos", JSON.stringify(cur.slice(0, 200)));
    return json(req, { ok: true });
  }
  if (p.startsWith("/api/videos/") && req.method === "DELETE") {
    if (!(await isAdmin(env, req.headers.get("X-Admin-Key")))) return json(req, { error: "관리자만 할 수 있어요." }, 403);
    const id = decodeURIComponent(p.slice("/api/videos/".length));
    const cur = (await env.REVIEWS.get("videos", "json")) || [];
    if (cur.some((v) => v.id === id)) {
      await env.REVIEWS.put("videos", JSON.stringify(cur.filter((v) => v.id !== id)));
    } else {
      const hidden = (await env.REVIEWS.get("hidden_videos", "json")) || [];
      if (!hidden.includes(id)) hidden.push(id);
      await env.REVIEWS.put("hidden_videos", JSON.stringify(hidden));
    }
    return json(req, { ok: true });
  }

  if (p === "/api/admin/visits" && req.method === "GET") {
    if (!(await isAdmin(env, req.headers.get("X-Admin-Key")))) return json(req, { error: "관리자만 볼 수 있어요." }, 403);
    const days = [];
    const now = Date.now();
    for (let i = 0; i < 30; i++) days.push(kstDate(new Date(now - i * 86400e3)));
    const vals = await Promise.all(days.map((d) => env.REVIEWS.get("visits:" + d, "json")));
    return json(req, days.map((d, i) => ({ date: d, n: vals[i] ? vals[i].n : 0 })));
  }

  if (p === "/api/admin/check" && req.method === "POST") {
    return json(req, { ok: await isAdmin(env, req.headers.get("X-Admin-Key")) });
  }

  // ---- 성장사례 (관리자만 올리기·삭제) ----
  if (p === "/api/cases" && req.method === "GET") {
    // 메인·성장사례 페이지가 열릴 때마다 부르는 주소라 여기서 방문을 셈
    // (HTML 페이지는 정적 파일로 바로 나가서 이 코드를 거치지 않음)
    ctx.waitUntil(countVisit(req, env));
    const mine = (await env.REVIEWS.get("cases", "json")) || [];
    const hidden = (await env.REVIEWS.get("hidden_cases", "json")) || [];
    let base = [];
    try {
      const r = await env.ASSETS.fetch(new Request(new URL("/cases.json", req.url)));
      if (r.ok) base = await r.json();
    } catch {}
    const all = mine.concat(base.filter((c) => !hidden.includes(c.id)));
    all.sort((a, b) => (b.date || "").localeCompare(a.date || ""));
    return json(req, all);
  }

  if (p === "/api/cases" && req.method === "POST") {
    if (!(await isAdmin(env, req.headers.get("X-Admin-Key")))) return json(req, { error: "관리자 비밀번호가 맞지 않아요." }, 401);
    let b;
    try { b = await req.json(); } catch { return json(req, { error: "잘못된 요청이에요." }, 400); }
    const imgs = Array.isArray(b.images) ? b.images.slice(0, 10) : [];
    if (!imgs.length) return json(req, { error: "이미지를 1장 이상 골라 주세요." }, 400);
    const ids = [];
    for (const d of imgs) {
      const m = /^data:(image\/(?:jpeg|png|webp));base64,(.+)$/.exec(String(d));
      if (!m) return json(req, { error: "이미지 형식이 맞지 않아요." }, 400);
      const bin = Uint8Array.from(atob(m[2]), (c) => c.charCodeAt(0));
      if (bin.length > 5 * 1024 * 1024) return json(req, { error: "이미지가 너무 커요." }, 400);
      const id = crypto.randomUUID();
      await env.REVIEWS.put("img:" + id, bin, { metadata: { type: m[1] } });
      ids.push(id);
    }
    const item = {
      id: crypto.randomUUID(),
      title: clean(b.title, 60) || "성장 사례",
      cls: clean(b.cls, 30),
      note: clean(b.note, 500),
      kind: clean(b.kind, 20),
      images: ids,
      date: new Date().toISOString().slice(0, 10),
    };
    const list = (await env.REVIEWS.get("cases", "json")) || [];
    list.unshift(item);
    await env.REVIEWS.put("cases", JSON.stringify(list));
    return json(req, item, 201);
  }

  if (p.startsWith("/api/cases/") && req.method === "DELETE") {
    if (!(await isAdmin(env, req.headers.get("X-Admin-Key")))) return json(req, { error: "관리자 비밀번호가 맞지 않아요." }, 401);
    const id = decodeURIComponent(p.slice("/api/cases/".length));
    const list = (await env.REVIEWS.get("cases", "json")) || [];
    const hit = list.find((c) => c.id === id);
    if (hit) {
      for (const im of hit.images) await env.REVIEWS.delete("img:" + im);
      await env.REVIEWS.put("cases", JSON.stringify(list.filter((c) => c.id !== id)));
    } else {
      const hidden = (await env.REVIEWS.get("hidden_cases", "json")) || [];
      if (!hidden.includes(id)) hidden.push(id.slice(0, 40));
      await env.REVIEWS.put("hidden_cases", JSON.stringify(hidden.slice(-500)));
    }
    return json(req, { ok: true });
  }

  if (p.startsWith("/api/img/") && req.method === "GET") {
    const id = p.slice("/api/img/".length);
    const { value, metadata } = await env.REVIEWS.getWithMetadata("img:" + id, "arrayBuffer");
    if (!value) return new Response("not found", { status: 404 });
    return new Response(value, { headers: { "Content-Type": (metadata && metadata.type) || "image/jpeg", "Cache-Control": "public, max-age=31536000, immutable" } });
  }

  return json(req, { error: "없는 주소예요." }, 404);
}

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    if (url.pathname.startsWith("/api/")) return api(req, env, url, ctx);
    return env.ASSETS.fetch(req);
  },
};
