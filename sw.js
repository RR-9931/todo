/* 别拖了 service worker：没网也能打开。
   只清自己前缀（todo-）的缓存，不会删到书斋、钱簿的离线文件。改了清单就加 VERSION。 */
const VERSION = 'todo-v6';
const SHELL = ['./', './index.html', './manifest.webmanifest', './icon-192.png', './icon-512.png', './apple-touch-icon.png', './sc-add.png', './sc-photo.png', './sc-today.png', './sc-cal.png'];
const LIBS = ['https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.50.5/dist/umd/supabase.js'];
self.addEventListener('install', e => {
  e.waitUntil((async () => {
    const c = await caches.open(VERSION);
    await c.addAll(SHELL);
    await Promise.all(LIBS.map(u => c.add(u).catch(() => {})));
    await self.skipWaiting();
  })());
});
self.addEventListener('activate', e => {
  e.waitUntil((async () => {
    for (const k of await caches.keys()) if (k.startsWith('todo-') && k !== VERSION && k !== 'todo-share') await caches.delete(k);
    await self.clients.claim();
  })());
});
self.addEventListener('fetch', e => {
  const req = e.request;
  const url = new URL(req.url);
  // 别的 app「分享 → 别拖了」：先存起来，再打开 app
  if (req.method === 'POST' && url.pathname.endsWith('/share-target')) {
    e.respondWith((async () => {
      try {
        const fd = await req.formData(), c = await caches.open('todo-share');
        const f = fd.get('image');
        const hasImg = !!(f && typeof f === 'object' && f.size);
        if (hasImg) await c.put('./__share/img', new Response(f, { headers: { 'Content-Type': f.type || 'image/jpeg' } }));
        await c.put('./__share/meta', new Response(JSON.stringify({ title: fd.get('title') || '', text: fd.get('text') || '', url: fd.get('url') || '', hasImg, at: Date.now() })));
      } catch (err) {}
      return Response.redirect(new URL('./?share=1', self.registration.scope).href, 303);
    })());
    return;
  }
  if (req.method !== 'GET') return;
  if (url.hostname.endsWith('supabase.co')) return;
  const sameOrigin = url.origin === self.location.origin;
  const scope = new URL(self.registration.scope).pathname;
  if (sameOrigin && !url.pathname.startsWith(scope)) return;      // other apps on rr-9931.github.io: not ours
  if (sameOrigin && (req.mode === 'navigate' || /\/(index\.html)?$/.test(url.pathname))) {
    e.respondWith((async () => {
      const c = await caches.open(VERSION);
      try {
        const r = await fetch(req, { cache: 'no-store' });
        if (r.ok) c.put('./index.html', r.clone());
        return r;
      } catch (err) {
        return (await c.match('./index.html')) || Response.error();
      }
    })());
    return;
  }
  if (sameOrigin || /(^|\.)(jsdelivr\.net|cdnjs\.cloudflare\.com)$/.test(url.hostname)) {
    e.respondWith((async () => {
      const c = await caches.open(VERSION);
      const hit = await c.match(req, { ignoreSearch: sameOrigin });
      const net = fetch(req).then(r => { if (r.ok || r.type === 'opaque') c.put(req, r.clone()); return r; }).catch(() => null);
      return hit || (await net) || Response.error();
    })());
  }
});

/* ---------- 推送通知（Supabase Edge Function：todo-push） ---------- */
self.addEventListener('push', e => {
  let d = {}; try { d = e.data ? e.data.json() : {}; } catch (err) { d = { body: e.data && e.data.text() }; }
  const opt = {
    body: d.body || '', tag: d.tag || undefined, icon: 'icon-192.png', badge: 'icon-192.png',
    renotify: true, vibrate: d.sticky ? [400, 150, 400, 150, 600] : [200, 100, 200],
    requireInteraction: !!d.sticky,                       // 到点提醒：你不处理它就不会自己消失
    data: { url: d.url || './', task: d.task || null, api: d.api || null, title: d.title || '' }
  };
  if (d.task && d.api) opt.actions = [{ action: 'done', title: '✓ 搞定' }, { action: 'snooze', title: '⏰ 10 分钟后' }];
  e.waitUntil(self.registration.showNotification(d.title || '别拖了', opt));
});

async function callApi(data, action) {
  const r = await fetch(data.api, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action, min: 10, ...data.task }) });
  const j = await r.json().catch(() => ({ ok: false, error: r.status }));
  if (!j.ok) throw new Error(j.error || r.status);
  return j;
}
async function tellClients(msg) { for (const c of await self.clients.matchAll({ type: 'window', includeUncontrolled: true })) c.postMessage(msg); }

self.addEventListener('notificationclick', e => {
  const n = e.notification, data = n.data || {};
  n.close();
  if ((e.action === 'done' || e.action === 'snooze') && data.task && data.api) {
    e.waitUntil((async () => {
      try {
        const j = await callApi(data, e.action);
        await tellClients({ type: 'sync' });
        if (e.action === 'done' && j.next) await self.registration.showNotification('✓ 搞定', { body: '下一次：' + j.next, tag: 'ack', icon: 'icon-192.png', silent: true });
      } catch (err) {
        await self.registration.showNotification('没按成功', { body: '打开 app 自己处理吧（' + (err && err.message || err) + '）', tag: 'ack', icon: 'icon-192.png', data: { url: data.url } });
      }
    })());
    return;
  }
  const url = new URL(data.url || './', self.registration.scope).href;
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(cs => {
    for (const c of cs) if (c.url.startsWith(self.registration.scope)) { c.postMessage({ type: 'open-url', url }); return c.focus(); }
    return self.clients.openWindow(url);
  }));
});
