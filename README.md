# 别拖了（待办）

网址：https://rr-9931.github.io/todo/ · 资料存在书斋的 Supabase（表 `todo_docs`），登入跟书斋共用。

## 第一次设定（只做一次，都在书斋那个 Supabase 项目）
1. SQL Editor 跑 `setup.sql`（待办的表）
2. SQL Editor 跑 `push/push.sql`（推送、每分钟检查）
3. Edge Functions → 新建 `todo-push` → 贴 `push/todo-push.ts` → Deploy → 关掉 Verify JWT
4. （可选）Edge Functions → Secrets → `ANTHROPIC_API_KEY`（拍照看图用 Claude）
5. （可选）写进 Google 日历：app 设置 →「📅 写进 Google 日历」照步骤把 `push/gcal.gs` 贴到 script.google.com 部署

App 里：设置 → 🔔 开启通知；📆 Google 日历贴「iCal 格式的私人网址」。

## 更新
改了 `push/todo-push.ts` 要回 Supabase 重新贴、Deploy；改 `index.html` / `sw.js` 只要上传。
