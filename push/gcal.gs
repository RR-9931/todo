// 别拖了 → Google 日历（Google Apps Script）
// 用法：script.google.com → 新项目 → 全部贴上 → 部署 → 新部署 → 类型选「网页应用」
//       执行身份：我；谁可以访问：任何人 → 部署 → 授权 → 复制网页应用网址，贴回别拖了。
// 这个程序只会动一个叫「别拖了」的日历，你其他日历完全不碰。
const SECRET = '__SECRET__';
const CAL_NAME = '别拖了';

function doGet() {
  return out_({ ok: true, app: 'bietuole-gcal', calendar: CAL_NAME, msg: '别拖了 Google 日历连接正常' });
}

function doPost(e) {
  const lock = LockService.getScriptLock();
  lock.waitLock(25000);
  try {
    const b = JSON.parse((e && e.postData && e.postData.contents) || '{}');
    if (b.secret !== SECRET) return out_({ ok: false, error: 'secret' });
    const P = PropertiesService.getScriptProperties();
    if (b.wipe) {
      const id = P.getProperty('cal');
      if (id) { try { CalendarApp.getCalendarById(id).deleteCalendar(); } catch (err) {} }
      P.deleteAllProperties();
    }
    const cal = cal_(P);
    const res = { ok: true, done: [], errors: [] };
    const t0 = Date.now();
    for (const op of (b.ops || [])) {
      if (Date.now() - t0 > 240000) break;          // 留时间给下一轮
      try {
        removeOld_(cal, P, op.id);
        if (op.op === 'upsert') {
          const ev = create_(cal, op);
          P.setProperty('e:' + op.id, (op.rep ? 's|' : 'e|') + ev.getId());
        }
        res.done.push(op.id);
      } catch (err) {
        res.errors.push({ id: op.id, error: String(err && err.message || err) });
      }
    }
    return out_(res);
  } catch (err) {
    return out_({ ok: false, error: String(err && err.message || err) });
  } finally {
    lock.releaseLock();
  }
}

function cal_(P) {
  const id = P.getProperty('cal');
  if (id) { try { const c = CalendarApp.getCalendarById(id); if (c) return c; } catch (err) {} }
  const c = CalendarApp.getCalendarsByName(CAL_NAME)[0] || CalendarApp.createCalendar(CAL_NAME, { color: CalendarApp.Color.BLUE, timeZone: 'Asia/Kuala_Lumpur' });
  P.setProperty('cal', c.getId());
  return c;
}

function removeOld_(cal, P, id) {
  const v = P.getProperty('e:' + id);
  if (!v) return;
  const [kind, eid] = [v.slice(0, 1), v.slice(2)];
  try {
    if (kind === 's') { const s = cal.getEventSeriesById(eid); if (s) s.deleteEventSeries(); }
    else { const ev = cal.getEventById(eid); if (ev) ev.deleteEvent(); }
  } catch (err) {}
  P.deleteProperty('e:' + id);
}

function create_(cal, op) {
  const opts = { description: op.desc || '' };
  const d = op.date.split('-').map(Number);
  const day = new Date(d[0], d[1] - 1, d[2]);
  let ev;
  if (op.rep) {
    const r = CalendarApp.newRecurrence();
    if (op.rep === 'day') r.addDailyRule();
    else if (op.rep === 'weekday') r.addWeeklyRule().onlyOnWeekdays([CalendarApp.Weekday.MONDAY, CalendarApp.Weekday.TUESDAY, CalendarApp.Weekday.WEDNESDAY, CalendarApp.Weekday.THURSDAY, CalendarApp.Weekday.FRIDAY]);
    else if (op.rep === 'week') r.addWeeklyRule();
    else if (op.rep === 'month') r.addMonthlyRule();
    else r.addYearlyRule();
    ev = op.start ? cal.createEventSeries(op.title, new Date(op.start), new Date(op.end), r, opts)
                  : cal.createAllDayEventSeries(op.title, day, r, opts);
  } else {
    ev = op.start ? cal.createEvent(op.title, new Date(op.start), new Date(op.end), opts)
                  : cal.createAllDayEvent(op.title, day, opts);
  }
  if (op.color) { try { ev.setColor(String(op.color)); } catch (err) {} }
  return ev;
}

function out_(o) {
  return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON);
}
