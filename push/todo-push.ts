// 别拖了 · 服务器（Supabase Edge Function：todo-push）
// pg_cron 每分钟叫一次：到点提醒（每件可以好几次）、Google 日历行程提醒、早上汇总（看未来几天）、晚上催。
// 也负责：通知上的「搞定 / 10 分钟后」按钮、读 Google 日历（iCal 私人网址）、拍照看图建待办。
// 部署后记得把 Verify JWT 关掉（这里自己检查 cron 密码、登入 token、按钮签名）。
// 拍照看图要用 Claude：在 Edge Functions → Secrets 加 ANTHROPIC_API_KEY（没加的话 app 会改用手机本地 OCR）。
import webpush from "npm:web-push@3.6.7";
import { createClient } from "npm:@supabase/supabase-js@2.50.5";
import ICAL from "npm:ical.js@2.2.1";

const BASE = Deno.env.get("SUPABASE_URL")!;
const FN = BASE + "/functions/v1/todo-push";
const sb = createClient(BASE, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });
const T = "todo_docs";
const GMARK = "rr-9931.github.io/todo/?task=";
const cors = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-cron-secret", "Access-Control-Allow-Methods": "GET, POST, OPTIONS" };
const out = (o: unknown, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { ...cors, "Content-Type": "application/json" } });

// ---------- keys ----------
let K: any = null;
async function keys() {
  if (K) return K;
  const { data, error } = await sb.from("todo_push_keys").select("*").eq("id", 1).maybeSingle();
  if (error) throw new Error(error.message);
  if (!data) throw new Error("还没跑 push.sql");
  let row = data;
  if (!row.public_key) {
    const k = webpush.generateVAPIDKeys();
    const { error: e2 } = await sb.from("todo_push_keys").update({ public_key: k.publicKey, private_key: k.privateKey }).eq("id", 1);
    if (e2) throw new Error(e2.message);
    row = { ...row, public_key: k.publicKey, private_key: k.privateKey };
  }
  webpush.setVapidDetails("mailto:bietuole@users.noreply.github.com", row.public_key, row.private_key);
  K = row;
  return row;
}
const enc = new TextEncoder();
async function sign(msg: string) {
  const k = await crypto.subtle.importKey("raw", enc.encode((await keys()).cron_secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const s = new Uint8Array(await crypto.subtle.sign("HMAC", k, enc.encode(msg)));
  return btoa(String.fromCharCode(...s)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
let authWhy = "";
async function userOf(req: Request) {
  authWhy = "";
  const token = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
  if (!token) { authWhy = "没有带登入 token"; return null; }
  // 1) ask the auth server
  try {
    const { data, error } = await sb.auth.getUser(token);
    if (!error && data?.user) return data.user;
    authWhy = "getUser: " + (error?.message || "no user");
  } catch (e: any) { authWhy = "getUser: " + (e?.message || e); }
  // 2) fallback: let the database check the token's signature, then read the user id from it
  try {
    const r = await fetch(BASE + "/rest/v1/todo_docs?select=id&limit=1", {
      headers: { apikey: Deno.env.get("SUPABASE_ANON_KEY") || Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, Authorization: "Bearer " + token },
    });
    if (r.ok) {
      const p = JSON.parse(atob(token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/")));
      if (p.sub && p.role === "authenticated" && (!p.exp || p.exp * 1000 > Date.now())) return { id: p.sub, email: p.email } as any;
      authWhy += " | token 内容不对（role=" + p.role + "）";
    } else authWhy += " | rest " + r.status + ": " + (await r.text()).slice(0, 160);
  } catch (e: any) { authWhy += " | rest: " + (e?.message || e); }
  console.error("auth failed", authWhy);
  return null;
}
async function sendTo(uid: string, msg: Record<string, unknown>, ttl = 3600) {
  const { data: subs } = await sb.from("todo_push").select("*").eq("user_id", uid);
  let n = 0;
  for (const s of subs || []) {
    try {
      await webpush.sendNotification({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } }, JSON.stringify(msg), { TTL: ttl, urgency: "high" });
      n++;
    } catch (e: any) {
      if (e?.statusCode === 404 || e?.statusCode === 410) await sb.from("todo_push").delete().eq("endpoint", s.endpoint);
      else console.error("push", e?.statusCode, e?.body || e?.message);
    }
  }
  return n;
}
const once = async (uid: string, key: string) => !(await sb.from("todo_push_log").insert({ user_id: uid, key })).error;

// ---------- dates (the user's own time zone; tz = minutes east of UTC) ----------
const pad = (n: number) => String(n).padStart(2, "0");
const isoDay = (d: Date) => `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
const localNow = (tz: number) => new Date(Date.now() + tz * 60000);
const addD = (s: string, n: number) => isoDay(new Date(Date.parse(s + "T00:00:00Z") + n * 864e5));
const dowOf = (s: string) => new Date(s + "T00:00:00Z").getUTCDay();
const WD = "日一二三四五六";
const noteIcon = (s: string) => /生日|birthday/i.test(s) ? "🎂" : /结婚|婚礼|wedding|纪念日|周年|anniversary/i.test(s) ? "💍" : "📌";
const hmLocal = (iso: string, tz: number) => { const d = new Date(Date.parse(iso) + tz * 60000); return pad(d.getUTCHours()) + ":" + pad(d.getUTCMinutes()); };
const dayLocal = (iso: string, tz: number) => isoDay(new Date(Date.parse(iso) + tz * 60000));
function stepDue(s: string, rep: string, repDay?: number) {
  const d = new Date(s + "T00:00:00Z");
  switch (rep) {
    case "day": return addD(s, 1);
    case "weekday": { let x = addD(s, 1); while (dowOf(x) === 0 || dowOf(x) === 6) x = addD(x, 1); return x; }
    case "week": return addD(s, 7);
    case "month": { const day = repDay || d.getUTCDate(); const y = d.getUTCFullYear(), m = d.getUTCMonth() + 1; const last = new Date(Date.UTC(y, m + 1, 0)).getUTCDate(); return isoDay(new Date(Date.UTC(y, m, Math.min(day, last)))); }
    case "year": return isoDay(new Date(Date.UTC(d.getUTCFullYear() + 1, d.getUTCMonth(), d.getUTCDate())));
  }
  return null;
}
const asList = (v: any, d: number[]) => v == null ? d : Array.isArray(v) ? v.map(Number).filter(n => !isNaN(n)) : [Number(v)].filter(n => !isNaN(n));
const leadsOf = (t: any, N: any) => t.remind === "off" ? [] : t.remind != null ? asList(t.remind, []) : t.kind === "note" ? N.noteLeads : t.time ? N.leads : [];
function remindAtsOf(t: any, N: any) {
  if (t.done || !t.due) return [];
  const [y, m, d] = t.due.split("-").map(Number), [h, mi] = String(t.time || N.morningAt || "08:00").split(":").map(Number);
  const at = Date.UTC(y, m - 1, d, h, mi) - N.tz * 60000;
  return [...new Set(leadsOf(t, N))].sort((a, b) => b - a).map(l => new Date(at - l * 60000).toISOString());
}
const within = (mins: number, at: string, w = 30) => { const [h, m] = String(at || "").split(":").map(Number); const t = h * 60 + m; return !isNaN(t) && mins >= t && mins < t + w; };
const NDEF = { on: true, leads: [0], noteLeads: [1440, 0], weekly: true, weeklyDay: 0, weeklyAt: "20:00", morning: true, morningAt: "08:00", ahead: 2, evening: true, eveningAt: "21:00", tz: 480, calLeads: [10], cals: [] as any[] };
async function settingsOf(uid: string) {
  const { data } = await sb.from(T).select("data").eq("user_id", uid).eq("id", "settings").maybeSingle();
  const n: any = { ...NDEF, ...((data?.data as any)?.notif || {}) };
  n.leads = asList(n.leads ?? n.lead, [0]); n.noteLeads = asList(n.noteLeads, [1440, 0]); n.calLeads = asList(n.calLeads, [10]); n.ahead = Math.max(0, Math.min(14, Number(n.ahead ?? 2)));
  n.cals = Array.isArray(n.cals) ? n.cals.filter((c: any) => c && c.url && c.on !== false) : [];
  return n;
}
const leadText = (n: number) => {
  if (n <= 0) return "";
  const d = Math.floor(n / 1440), h = Math.floor((n % 1440) / 60), m = n % 60;
  return (d ? d + " 天" : "") + (h ? (d ? " " : "") + h + " 小时" : "") + (m && d < 1 ? ((d || h) ? " " : "") + m + " 分钟" : "") + "后";
};

// ---------- Google Calendar (iCal secret address) ----------
async function fetchIcs(url: string) {
  const u = url.trim().replace(/^webcal:\/\//i, "https://");
  if (!/^https:\/\//i.test(u)) throw new Error("网址要 https:// 开头");
  const ctl = new AbortController(); const tm = setTimeout(() => ctl.abort(), 15000);
  try {
    const r = await fetch(u, { signal: ctl.signal, headers: { "User-Agent": "bietuole/1" } });
    if (!r.ok) throw new Error(r.status === 404 ? "日历网址找不到（404），可能重设过私人网址" : "日历回了 HTTP " + r.status);
    const t = await r.text();
    if (!/BEGIN:VCALENDAR/.test(t)) throw new Error("这不是 iCal 日历（要用「iCal 格式的私人网址」）");
    return t;
  } finally { clearTimeout(tm); }
}
function parseIcs(text: string, ci: number, name: string, fromDay: string, toDay: string, tz: number) {
  const comp = new ICAL.Component(ICAL.parse(text));
  comp.getAllSubcomponents("vtimezone").forEach((v: any) => { try { ICAL.TimezoneService.register(v); } catch (_) { /* dup */ } });
  const calName = name || comp.getFirstPropertyValue("x-wr-calname") || "日历";
  const from = ICAL.Time.fromDateString(addD(fromDay, -1)), to = ICAL.Time.fromDateString(addD(toDay, 1));
  const toIso = (t: any) => {
    if (t.isDate) return t.toString();
    const floating = !t.zone || t.zone.tzid === "floating";
    return floating ? new Date(Date.UTC(t.year, t.month - 1, t.day, t.hour, t.minute) - tz * 60000).toISOString() : t.toJSDate().toISOString();
  };
  const vevents = comp.getAllSubcomponents("vevent");
  const exc: Record<string, any[]> = {};
  vevents.forEach((v: any) => { if (v.hasProperty("recurrence-id")) (exc[v.getFirstPropertyValue("uid")] ||= []).push(v); });
  const evs: any[] = [];
  const push = (summary: string, s: any, e: any, item: any) => {
    if ((item.component.getFirstPropertyValue("status") || "").toUpperCase() === "CANCELLED") return;
    if (calName === "别拖了" || String(item.description || "").includes(GMARK)) return;   // 别拖了自己写进 Google 的，不要再读回来
    const st = toIso(s), en = e ? toIso(e) : st, ad = !!s.isDate;
    const day = ad ? st : dayLocal(st, tz);
    if (day > toDay || (ad ? addD(en, -1) : dayLocal(en, tz)) < fromDay) return;
    evs.push({ id: `c${ci}:${item.uid}:${st}`, t: summary || "（没标题）", s: st, e: en, ad, loc: (item.location || "").slice(0, 120), desc: String(item.description || "").replace(/<[^>]+>/g, " ").trim().slice(0, 300), cal: calName, ci });
  };
  for (const v of vevents) {
    if (v.hasProperty("recurrence-id")) continue;
    const ev = new ICAL.Event(v);
    for (const x of exc[ev.uid] || []) { try { ev.relateException(x); } catch (_) { /* ignore */ } }
    if (ev.isRecurring()) {
      const it = ev.iterator(); let t: any, g = 0;
      while ((t = it.next()) && g++ < 2000) {
        if (t.compare(to) > 0) break;
        const o = ev.getOccurrenceDetails(t);
        if (o.endDate.compare(from) < 0) continue;
        push(o.item.summary, o.startDate, o.endDate, o.item);
      }
    } else if (ev.startDate) push(ev.summary, ev.startDate, ev.endDate, ev);
  }
  return evs;
}
async function refreshCal(uid: string, N: any) {
  const today = isoDay(localNow(N.tz)), toDay = addD(today, 120);
  let events: any[] = []; const errors: any[] = [];
  for (let i = 0; i < N.cals.length; i++) {
    const c = N.cals[i];
    try { events = events.concat(parseIcs(await fetchIcs(c.url), i, c.name || "", addD(today, -35), toDay, N.tz)); }
    catch (e: any) { errors.push({ i, name: c.name || "日历 " + (i + 1), error: String(e?.message || e) }); }
  }
  events.sort((a, b) => a.s.localeCompare(b.s));
  events = events.slice(0, 1500);
  const { data: old } = await sb.from(T).select("data").eq("user_id", uid).eq("id", "calcache").maybeSingle();
  const prev: any = old?.data || {};
  const same = JSON.stringify(prev.events || []) === JSON.stringify(events) && JSON.stringify(prev.errors || []) === JSON.stringify(errors);
  const data = { id: "calcache", type: "calcache", events, errors, at: Date.now(), n: N.cals.length };
  // only write when something changed (so the phone isn't woken every 15 minutes), but refresh `at` hourly
  if (!same || !prev.at || Date.now() - prev.at > 3600e3 || prev.n !== N.cals.length) {
    const { error } = await sb.from(T).upsert({ user_id: uid, id: "calcache", data }, { onConflict: "user_id,id" });
    if (error) throw new Error(error.message);
  }
  return { events, errors };
}
async function calOf(uid: string, N: any, minute: number) {
  if (!N.cals.length) return [];
  const { data } = await sb.from(T).select("data").eq("user_id", uid).eq("id", "calcache").maybeSingle();
  const c: any = data?.data;
  if (!c || !c.at || minute % 15 === 0 || Date.now() - c.at > 20 * 60000 || c.n !== N.cals.length) {
    try { return (await refreshCal(uid, N)).events; } catch (e) { console.error("cal", e); }
  }
  return c?.events || [];
}

// ---------- the minute check ----------
async function checkUser(uid: string, minute: number) {
  const N = await settingsOf(uid);
  if (N.on === false) return 0;
  const now = Date.now(), lo = now - 15 * 60000, hi = now + 30000;
  const inWin = (iso: string) => { const t = Date.parse(iso); return t >= lo && t <= hi; };
  let sent = 0;

  const { data: rows, error } = await sb.from(T).select("id,data").eq("user_id", uid).eq("data->>type", "task").eq("data->>done", "false");
  if (error) throw new Error(error.message);
  const open = (rows || []).map((r: any) => ({ ...r.data, id: r.id }));
  // 重复的记事过了日期 → 自动跳到下一次（例如生日跳到明年）
  const today0 = isoDay(localNow(N.tz));
  for (const t of open) {
    if (t.kind !== "note" || !t.repeat || !t.due || t.due >= today0) continue;
    let d = t.due, g = 0;
    while (d && d < today0 && g++ < 1000) d = stepDue(d, t.repeat, t.repDay);
    if (!d) continue;
    t.due = d; t.snoozeAt = null; t.remindAts = remindAtsOf(t, N); t.mt = Date.now();
    const { id, ...data } = t;
    await sb.from(T).update({ data: { ...data, id } }).eq("user_id", uid).eq("id", id);
  }

  // 1. 到点提醒（一件可以好几次）
  for (const t of open) {
    const ats: string[] = Array.isArray(t.remindAts) ? [...t.remindAts] : t.remindAt ? [t.remindAt] : [];
    if (t.snoozeAt) ats.push(t.snoozeAt);
    for (const at of ats) {
      if (!at || !inWin(at) || !(await once(uid, `t:${t.id}:${at}`))) continue;
      const exp = now + 3 * 864e5, sig = await sign(`${uid}|${t.id}|${exp}`);
      const [y, m, d] = t.due.split("-").map(Number), [h, mi] = String(t.time || N.morningAt || "08:00").split(":").map(Number);
      const startMs = Date.UTC(y, m - 1, d, h, mi) - N.tz * 60000, left = Math.round((startMs - Date.parse(at)) / 60000);
      const snoozed = at === t.snoozeAt, note = t.kind === "note";
      const subs = (t.subs || []).filter((s: any) => !s.done).length;
      const when = t.time ? `${left >= 1440 ? dayWord(t.due, N.tz) + " " : ""}${t.time}` : dayWord(t.due, N.tz);
      const body = note
        ? (t.time ? (left > 0 ? `${leadText(left)}（${when}）` : `${t.time} 到了`) : (when === "今天" ? "就是今天！" : `${when}（${Number(t.due.slice(5, 7))}月${Number(t.due.slice(8))}日 周${WD[dowOf(t.due)]}）`)) + (t.notes ? "\n" + String(t.notes).split("\n")[0].slice(0, 80) : "")
        : (snoozed ? "又是你，说好的 10 分钟呢 😑" : !t.time ? `${when}要做` : left > 0 ? `${leadText(left)}（${when}）` : `${t.time} 到了，别再拖`) +
          (subs ? ` · 还有 ${subs} 个小步骤` : "") + (t.notes ? "\n" + String(t.notes).split("\n")[0].slice(0, 80) : "");
      sent += await sendTo(uid, {
        title: (note ? noteIcon(t.title) + " " : t.pri === 3 ? "🔥 " : left > 0 && !snoozed ? "🔔 " : "⏰ ") + t.title, body, tag: "t-" + t.id, url: "./?task=" + encodeURIComponent(t.id),
        sticky: !note && t.time && (left <= 0 || snoozed), task: note ? undefined : { uid, id: t.id, exp, sig }, api: note ? undefined : FN,
      }, 6 * 3600);
    }
  }

  // 2. Google 日历行程提醒
  const events = await calOf(uid, N, minute);
  for (const ev of events) {
    if (ev.ad) continue;
    for (const l of N.calLeads) {
      const at = new Date(Date.parse(ev.s) - l * 60000).toISOString();
      if (!inWin(at) || !(await once(uid, `e:${ev.id}:${l}`))) continue;
      sent += await sendTo(uid, {
        title: "📆 " + ev.t, body: (l ? leadText(l) + "（" + hmLocal(ev.s, N.tz) + "）" : hmLocal(ev.s, N.tz) + " 开始") + "–" + hmLocal(ev.e, N.tz) + (ev.loc ? " · 📍" + ev.loc : ""),
        tag: "e-" + ev.id, url: "./?event=" + encodeURIComponent(ev.id), sticky: l === 0,
      }, 3 * 3600);
    }
  }

  // 3. 早上汇总（今天 + 未来几天）/ 4. 晚上催
  const L = localNow(N.tz), today = isoDay(L), mins = L.getUTCHours() * 60 + L.getUTCMinutes();
  const wantAm = N.morning && within(mins, N.morningAt), wantPm = N.evening && within(mins, N.eveningAt);
  if (wantAm || wantPm) {
    const byPri = (a: any, b: any) => (b.pri || 0) - (a.pri || 0) || String(a.time || "99").localeCompare(String(b.time || "99"));
    const late = open.filter(t => t.kind !== "note" && t.due && t.due < today).sort(byPri);
    const evDay = (d: string) => events.filter((e: any) => e.ad ? (e.s <= d && addD(e.e, -1) >= d) : dayLocal(e.s, N.tz) === d);
    const line = (d: string, label: string) => {
      const ts = open.filter(t => t.due === d).sort(byPri), es = evDay(d);
      if (!ts.length && !es.length) return null;
      const parts = [...ts.filter(t => t.kind === "note").map(t => noteIcon(t.title) + t.title), ...es.map((e: any) => "📆" + (e.ad ? "" : hmLocal(e.s, N.tz) + " ") + e.t), ...ts.filter(t => t.kind !== "note").map(t => (t.pri === 3 ? "🔥" : "") + t.title)];
      return `${label}：${parts.slice(0, 4).join("、")}${parts.length > 4 ? ` 等 ${parts.length} 项` : ""}`;
    };
    if (wantAm && await once(uid, "am:" + today)) {
      const lines: string[] = [];
      if (late.length) lines.push(`⏰ 逾期 ${late.length}：${late.slice(0, 3).map(t => t.title).join("、")}${late.length > 3 ? " 等" : ""}`);
      for (let i = 0; i <= N.ahead; i++) {
        const d = addD(today, i), lb = i === 0 ? "今天" : i === 1 ? "明天" : i === 2 ? "后天" : `周${WD[dowOf(d)]} ${Number(d.slice(8))}号`;
        const l = line(d, lb); if (l) lines.push(l);
      }
      const nToday = open.filter(t => t.due === today && t.kind !== "note").length, nEv = evDay(today).length + open.filter(t => t.due === today && t.kind === "note").length;
      if (lines.length) sent += await sendTo(uid, {
        title: `☀️ 今天 ${nToday} 件待办${nEv ? ` · ${nEv} 个行程` : ""}${late.length ? `，逾期 ${late.length}` : ""}`,
        body: lines.join("\n"), tag: "am", url: "./",
      }, 4 * 3600);
    }
    if (wantPm && await once(uid, "pm:" + today)) {
      const left = open.filter(t => t.kind !== "note" && t.due && t.due <= today);
      const tmr = line(addD(today, 1), "明天");
      if (left.length || tmr) {
        const roast = !left.length ? "今天的做完了，可以，明天继续 💪" : left.length >= 5 ? "这么多还没做，今天是去哪里了 🙄" : left.length === 1 ? "就剩一件，做完再睡" : "睡前搞定一件也好，不然明天又多一件逾期的 😏";
        sent += await sendTo(uid, {
          title: left.length ? `🌙 还有 ${left.length} 件没做` : "🌙 明天的预告",
          body: (left.length ? left.sort(byPri).slice(0, 3).map(t => t.title).join("、") + "\n" : "") + (tmr ? tmr + "\n" : "") + roast, tag: "pm", url: "./",
        }, 3 * 3600);
      }
    }
  }
  // 5. 每周回顾
  if (N.weekly && dowOf(today) === Number(N.weeklyDay) && within(mins, N.weeklyAt) && await once(uid, "wk:" + today)) {
    const weekAgo = now - 7 * 864e5, twoAgo = now - 14 * 864e5;
    const { data: dn } = await sb.from(T).select("data").eq("user_id", uid).eq("data->>type", "task").eq("data->>done", "true").gte("data->>doneAt", String(twoAgo));
    const done = (dn || []).map((r: any) => r.data).filter((t: any) => t.kind !== "note");
    const thisW = done.filter((t: any) => t.doneAt >= weekAgo).length, lastW = done.length - thisW;
    const late = open.filter(t => t.kind !== "note" && t.due && t.due < today).sort((a, b) => a.due.localeCompare(b.due));
    const worst = late[0], worstDays = worst ? Math.round((Date.parse(today) - Date.parse(worst.due)) / 864e5) : 0;
    const nextEnd = addD(today, 7);
    const nextT = open.filter(t => t.kind !== "note" && t.due && t.due > today && t.due <= nextEnd).length;
    const nextN = open.filter(t => t.kind === "note" && t.due && t.due > today && t.due <= nextEnd).sort((a, b) => a.due.localeCompare(b.due));
    const nextE = events.filter((e: any) => { const d = e.ad ? e.s : dayLocal(e.s, N.tz); return d > today && d <= nextEnd; }).length;
    const diff = thisW - lastW;
    const verdict = thisW === 0 ? "一件都没做完……这礼拜你是去度假了吗 🙄" : diff > 0 ? `比上礼拜多 ${diff} 件，有进步 👍` : diff < 0 ? `比上礼拜少 ${-diff} 件，退步了喔 😏` : "跟上礼拜一样，稳定发挥";
    const lines = [verdict];
    if (late.length) lines.push(`⏰ 还有 ${late.length} 件逾期，拖最久的「${worst.title}」已经 ${worstDays} 天了`);
    lines.push(`下礼拜：${nextT} 件待办${nextE ? ` · ${nextE} 个行程` : ""}${nextN.length ? " · " + nextN.slice(0, 3).map(t => noteIcon(t.title) + t.title + "(周" + WD[dowOf(t.due)] + ")").join("、") : ""}`);
    sent += await sendTo(uid, { title: `📊 这礼拜做完 ${thisW} 件`, body: lines.join("\n"), tag: "wk", url: "./?tab=done" }, 12 * 3600);
  }
  return sent;
}
function dayWord(due: string, tz: number) {
  const today = isoDay(localNow(tz));
  return due === today ? "今天" : due === addD(today, 1) ? "明天" : due === addD(today, 2) ? "后天" : `${Number(due.slice(5, 7))}月${Number(due.slice(8))}日`;
}

// ---------- 写进 Google 日历（经过用户自己的 Apps Script） ----------
const strike = (s: string) => [...s].map(c => c + "̶").join("");
function gPayload(t: any, N: any, style: string, today: string) {
  if (t.type !== "task" || !t.due || t.fromEv) return null;
  if (t.done && style === "delete") return null;
  if (t.due < addD(today, -60) && !(t.kind === "note" && t.repeat)) return null;
  const note = t.kind === "note";
  const icon = note ? noteIcon(t.title) + " " : t.pri === 3 && !t.done ? "🔥 " : "";
  let title = icon + t.title;
  if (t.done) title = style === "strike" ? "✓ " + strike(t.title) : "✓ " + t.title;
  const desc = [t.notes || "", (t.subs || []).length ? (t.subs as any[]).map(s => (s.done ? "☑ " : "☐ ") + s.t).join("\n") : "", "打开别拖了：https://" + GMARK + encodeURIComponent(t.id)].filter(Boolean).join("\n\n");
  const p: any = { op: "upsert", id: t.id, title, desc, date: t.due, color: t.done ? "8" : note ? "5" : t.pri === 3 ? "11" : "9" };
  if (t.time) {
    const [y, m, d] = t.due.split("-").map(Number), [h, mi] = t.time.split(":").map(Number);
    const st = Date.UTC(y, m - 1, d, h, mi) - N.tz * 60000;
    p.start = new Date(st).toISOString(); p.end = new Date(st + 30 * 60000).toISOString();
  }
  if (note && t.repeat) p.rep = t.repeat;
  return p;
}
async function hashOf(o: any) { const b = new Uint8Array(await crypto.subtle.digest("SHA-1", enc.encode(JSON.stringify(o)))); return [...b].map(x => x.toString(16).padStart(2, "0")).join(""); }
async function gcalSync(uid: string, N: any, opts: { wipe?: boolean; max?: number } = {}) {
  const G = N.gcal || {};
  if (!G.url || !G.secret || G.on === false) return { skipped: true };
  const today = isoDay(localNow(N.tz)), style = G.done || "check";
  if (opts.wipe) await sb.from("todo_gcal").delete().eq("user_id", uid);
  const { data: rows, error } = await sb.from(T).select("id,data").eq("user_id", uid).eq("data->>type", "task");
  if (error) throw new Error(error.message);
  const want = new Map<string, any>();
  for (const r of rows || []) { const p = gPayload({ ...(r.data as any), id: r.id }, N, style, today); if (p) want.set(r.id, p); }
  const { data: have } = await sb.from("todo_gcal").select("id,hash").eq("user_id", uid);
  const had = new Map((have || []).map((h: any) => [h.id, h.hash]));
  const ops: any[] = [], hashes: Record<string, string> = {};
  for (const [id, p] of want) { const h = await hashOf(p); if (had.get(id) !== h) { ops.push(p); hashes[id] = h; } }
  for (const id of had.keys()) if (!want.has(id)) ops.push({ op: "delete", id });
  const max = opts.max || 40, batch = ops.slice(0, max);
  if (!batch.length && !opts.wipe) return { ok: true, sent: 0, left: 0 };
  const ctl = new AbortController(); const tm = setTimeout(() => ctl.abort(), 55000);
  let j: any;
  try {
    const r = await fetch(G.url, { method: "POST", headers: { "Content-Type": "text/plain;charset=utf-8" }, body: JSON.stringify({ secret: G.secret, wipe: !!opts.wipe, ops: batch }), redirect: "follow", signal: ctl.signal });
    const txt = await r.text();
    try { j = JSON.parse(txt); } catch (_) { throw new Error(/<html/i.test(txt) ? "Apps Script 回了网页不是资料：部署时「谁可以访问」要选「任何人」，网址要用 /exec 结尾那条" : "Apps Script 回应看不懂：" + txt.slice(0, 120)); }
  } finally { clearTimeout(tm); }
  if (!j.ok) throw new Error(j.error === "secret" ? "Apps Script 的密码对不上：请重新复制代码贴到 Apps Script，再「管理部署 → 编辑 → 新版本」" : "Apps Script：" + j.error);
  for (const id of j.done || []) {
    if (hashes[id]) await sb.from("todo_gcal").upsert({ user_id: uid, id, hash: hashes[id] }, { onConflict: "user_id,id" });
    else await sb.from("todo_gcal").delete().eq("user_id", uid).eq("id", id);
  }
  return { ok: true, sent: (j.done || []).length, errors: j.errors || [], left: ops.length - batch.length };
}
async function gcalState(uid: string, st: any) {
  const { data: old } = await sb.from(T).select("data").eq("user_id", uid).eq("id", "gcalstate").maybeSingle();
  const prev: any = old?.data || {};
  const next = { id: "gcalstate", type: "gcalstate", err: st.err || "", left: st.left || 0, errs: (st.errors || []).length, at: Date.now() };
  if (prev.err === next.err && prev.left === next.left && prev.errs === next.errs && prev.at && Date.now() - prev.at < 3600e3) return;
  await sb.from(T).upsert({ user_id: uid, id: "gcalstate", data: next }, { onConflict: "user_id,id" });
}

async function runAll() {
  const { data: subs, error } = await sb.from("todo_push").select("user_id");
  if (error) throw new Error(error.message);
  const users = [...new Set((subs || []).map((s: any) => s.user_id))];
  const minute = new Date().getUTCMinutes();
  let sent = 0;
  for (const uid of users) { try { sent += await checkUser(uid as string, minute); } catch (e) { console.error(uid, e); } }
  // Google 日历同步：有设的人都跑（不一定有开推送）
  const { data: gs } = await sb.from(T).select("user_id,data").eq("id", "settings");
  for (const g of gs || []) {
    const n: any = (g.data as any)?.notif || {};
    if (!n.gcal?.url) continue;
    try { const N = { ...NDEF, ...n }; const r: any = await gcalSync(g.user_id, N); if (!r.skipped) await gcalState(g.user_id, r); }
    catch (e: any) { await gcalState(g.user_id, { err: String(e?.message || e) }); }
  }
  return { users: users.length, sent };
}

// ---------- notification buttons ----------
async function act(body: any) {
  const { uid, id, exp, sig, action } = body || {};
  if (!uid || !id || !exp || !sig || Number(exp) < Date.now() || sig !== await sign(`${uid}|${id}|${exp}`)) return out({ ok: false, error: "sig" }, 401);
  const { data: row, error } = await sb.from(T).select("data").eq("user_id", uid).eq("id", id).maybeSingle();
  if (error) return out({ ok: false, error: error.message }, 500);
  if (!row) return out({ ok: false, error: "gone" }, 404);
  const t: any = row.data, now = Date.now();
  if (action === "snooze") {
    const at = new Date(now + (Number(body.min) || 10) * 60000);
    at.setUTCSeconds(0, 0);
    t.snoozeAt = at.toISOString(); t.mt = now;
    const { error: e } = await sb.from(T).update({ data: t }).eq("user_id", uid).eq("id", id);
    return e ? out({ ok: false, error: e.message }, 500) : out({ ok: true });
  }
  if (action === "done") {
    if (t.done) return out({ ok: true, already: true });
    const N = await settingsOf(uid);
    t.done = true; t.doneAt = now; t.mt = now; t.remindAts = []; t.remindAt = null; t.snoozeAt = null;
    const { error: e } = await sb.from(T).update({ data: t }).eq("user_id", uid).eq("id", id);
    if (e) return out({ ok: false, error: e.message }, 500);
    let next = null;
    if (t.repeat) {
      const today = isoDay(localNow(N.tz));
      let d = stepDue(t.due || today, t.repeat, t.repDay); let g = 0;
      while (d && d < today && g++ < 1000) d = stepDue(d, t.repeat, t.repDay);
      const nid = "t_" + now.toString(36) + Math.random().toString(36).slice(2, 7);
      const n: any = { ...t, id: nid, due: d, done: false, doneAt: null, created: now, mt: now, snoozeAt: null, subs: (t.subs || []).map((s: any) => ({ ...s, done: false })) };
      n.remindAts = remindAtsOf(n, N);
      const { error: e3 } = await sb.from(T).insert({ user_id: uid, id: nid, data: n });
      if (e3) return out({ ok: false, error: e3.message }, 500);
      next = d;
    }
    return out({ ok: true, next });
  }
  return out({ ok: false, error: "action" }, 400);
}

// ---------- photo → to-dos (Claude) ----------
async function aiPhoto(body: any) {
  const key = Deno.env.get("ANTHROPIC_API_KEY");
  if (!key) return out({ ok: false, error: "nokey" });
  const img = String(body.image || ""), m = img.match(/^data:(image\/(?:jpeg|png|webp|gif));base64,(.+)$/);
  const txt = String(body.text || "").slice(0, 8000);
  if (!m && !txt.trim()) return out({ ok: false, error: "要一张图片或一段文字" }, 400);
  if (m && m[2].length > 5_000_000) return out({ ok: false, error: "图片太大" }, 400);
  const today = String(body.today || ""), lists = Array.isArray(body.lists) ? body.lists.slice(0, 40).join("、") : "";
  const prompt = `今天是 ${today}（${body.dow || ""}），时区 UTC+8，马来西亚。看${m ? "这张图片（可能是通知、海报、聊天截图、信件、课表、请柬、账单）" : "下面这段别人分享过来的文字（可能是 WhatsApp 讯息、电邮、通知）"}，找出用户需要去做或去参加的事情。生日、纪念日这种只要记得、不用做的，kind 填 "note"，其他填 "task"。
只回 JSON，不要别的字：{"items":[{"title":"简短中文标题（保留原文的专有名词、英文名）","due":"YYYY-MM-DD 或 null","time":"HH:MM（24小时）或 null","notes":"地点、要带的东西、金额、联络人等重要细节，没有就空字串","list":"从这些清单挑一个最合适的名字，不合适就 null：${lists || "（没有清单）"}","pri":0到3,"kind":"task 或 note"}],"summary":"一句话说这张图是什么"}
${txt ? "\n\n文字内容：\n" + txt + "\n\n" : ""}规则：日期没写年份就选今天之后最近的那一个；只写星期几就是接下来的那一天；截止日期（deadline、before、前）当作 due；账单的到期日当 due；看不出日期就 null；最多 8 项；没有任何要做的事就回空 items。${body.hint ? "\n用户补充：" + String(body.hint).slice(0, 200) : ""}`;
  const r = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "x-api-key": key, "anthropic-version": "2023-06-01", "content-type": "application/json" },
    body: JSON.stringify({
      model: Deno.env.get("TODO_AI_MODEL") || "claude-haiku-5-5", max_tokens: 1500,
      messages: [{ role: "user", content: [...(m ? [{ type: "image", source: { type: "base64", media_type: m[1], data: m[2] } }] : []), { type: "text", text: prompt }] }],
    }),
  });
  const j: any = await r.json().catch(() => ({}));
  if (!r.ok) return out({ ok: false, error: "Claude：" + (j?.error?.message || r.status) }, 502);
  const text = (j.content || []).map((c: any) => c.text || "").join("");
  const js = text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1);
  let res: any;
  try { res = JSON.parse(js); } catch (_) { return out({ ok: false, error: "看不懂 Claude 的回答：" + text.slice(0, 200) }, 502); }
  const ok = (s: any, re: RegExp) => typeof s === "string" && re.test(s) ? s : null;
  const items = (Array.isArray(res.items) ? res.items : []).slice(0, 8).map((x: any) => ({
    title: String(x.title || "").slice(0, 120), due: ok(x.due, /^\d{4}-\d{2}-\d{2}$/), time: ok(x.time, /^\d{2}:\d{2}$/),
    notes: String(x.notes || "").slice(0, 500), list: x.list ? String(x.list).slice(0, 40) : null, pri: Math.max(0, Math.min(3, Number(x.pri) || 0)), kind: x.kind === "note" ? "note" : "task",
  })).filter((x: any) => x.title);
  return out({ ok: true, items, summary: String(res.summary || "").slice(0, 200) });
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  try {
    const url = new URL(req.url);
    const body: any = req.method === "POST" ? await req.json().catch(() => ({})) : {};
    const action = body.action || url.searchParams.get("action") || "";
    const k = await keys();
    if (action === "key") return out({ ok: true, key: k.public_key, ai: !!Deno.env.get("ANTHROPIC_API_KEY") });
    if (action === "cron") {
      if (req.headers.get("x-cron-secret") !== k.cron_secret) return out({ ok: false, error: "secret" }, 401);
      return out({ ok: true, ...(await runAll()) });
    }
    if (action === "done" || action === "snooze") return await act(body);
    const user = await userOf(req);
    if (!user) return out({ ok: false, error: "auth", why: authWhy }, 401);
    if (action === "test") {
      const n = await sendTo(user.id, { title: "🎉 通知开好了", body: "以后到点我就来烦你，躲不掉的 😏", tag: "test", url: "./" });
      return out({ ok: true, sent: n });
    }
    if (action === "cal") {
      const N = await settingsOf(user.id);
      if (!N.cals.length) { await sb.from(T).delete().eq("user_id", user.id).eq("id", "calcache"); return out({ ok: true, n: 0, errors: [] }); }
      const r = await refreshCal(user.id, N);
      return out({ ok: true, n: r.events.length, errors: r.errors });
    }
    if (action === "ai") return await aiPhoto(body);
    if (action === "gsync") {
      const N = await settingsOf(user.id);
      try {
        let r: any = await gcalSync(user.id, N, { wipe: !!body.wipe, max: 60 }), total = r.sent || 0, rounds = 0;
        while (r.ok && r.left > 0 && rounds++ < 3) { r = await gcalSync(user.id, N, { max: 60 }); total += r.sent || 0; }
        await gcalState(user.id, r);
        return out({ ok: true, sent: total, left: r.left || 0, errors: r.errors || [], skipped: !!r.skipped });
      } catch (e: any) { await gcalState(user.id, { err: String(e?.message || e) }); return out({ ok: false, error: String(e?.message || e) }); }
    }
    return out({ ok: false, error: "action" }, 400);
  } catch (e: any) {
    return out({ ok: false, error: String(e?.message || e) }, 500);
  }
});
