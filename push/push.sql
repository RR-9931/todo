-- 别拖了 · 推送通知：在「书斋」那个 Supabase 项目的 SQL Editor 整段贴上，按 Run。重跑也没关系。
-- 要先跑过 setup.sql（todo_docs 表）。

-- 1. 每部手机的通知订阅
create table if not exists public.todo_push (
  endpoint text primary key,
  user_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  p256dh text not null,
  auth text not null,
  created_at timestamptz not null default now()
);
alter table public.todo_push enable row level security;
grant usage on schema public to authenticated;
grant select, insert, update, delete on public.todo_push to authenticated;
drop policy if exists "todo push: read own"   on public.todo_push;
drop policy if exists "todo push: add own"    on public.todo_push;
drop policy if exists "todo push: change own" on public.todo_push;
drop policy if exists "todo push: delete own" on public.todo_push;
create policy "todo push: read own"   on public.todo_push for select to authenticated using (user_id = auth.uid());
create policy "todo push: add own"    on public.todo_push for insert to authenticated with check (user_id = auth.uid());
create policy "todo push: change own" on public.todo_push for update to authenticated using (user_id = auth.uid()) with check (user_id = auth.uid());
create policy "todo push: delete own" on public.todo_push for delete to authenticated using (user_id = auth.uid());

-- 2. 发过的通知（同一件事不会叫两次）—— 只给服务器
create table if not exists public.todo_push_log (
  user_id uuid not null references auth.users(id) on delete cascade,
  key text not null,
  sent_at timestamptz not null default now(),
  primary key (user_id, key)
);
alter table public.todo_push_log enable row level security;

-- 3. 推送钥匙 —— 只给服务器，手机看不到
create table if not exists public.todo_push_keys (
  id int primary key default 1,
  public_key text,
  private_key text,
  cron_secret text not null default (gen_random_uuid()::text || gen_random_uuid()::text)
);
alter table public.todo_push_keys enable row level security;
insert into public.todo_push_keys (id) values (1) on conflict (id) do nothing;

-- 3b. 写进 Google 日历的纪录（哪些已经写过）—— 只给服务器
create table if not exists public.todo_gcal (
  user_id uuid not null references auth.users(id) on delete cascade,
  id text not null,
  hash text not null,
  primary key (user_id, id)
);
alter table public.todo_gcal enable row level security;

-- 4. 服务器（Edge Function）也要有权限，这个项目连 service_role 都不会自动给
grant usage on schema public to service_role;
grant select, insert, update, delete on public.todo_push, public.todo_push_log, public.todo_push_keys, public.todo_docs, public.todo_gcal to service_role;

-- 5. 每分钟叫一次推送程序（这样才能准时）
create extension if not exists pg_cron;
create extension if not exists pg_net with schema extensions;
do $$ begin perform cron.unschedule('todo-push'); exception when others then null; end $$;
select cron.schedule('todo-push', '* * * * *', $job$
  select net.http_post(
    url := 'https://fjfcjimmubfcbtazwosw.supabase.co/functions/v1/todo-push',
    headers := jsonb_build_object('Content-Type', 'application/json', 'x-cron-secret', (select cron_secret from public.todo_push_keys where id = 1)),
    body := '{"action":"cron"}'::jsonb
  );
$job$);

-- 6. cron 自己的执行纪录只留 3 天，不然每分钟一条会越堆越多
do $$ begin perform cron.unschedule('todo-push-cleanup'); exception when others then null; end $$;
select cron.schedule('todo-push-cleanup', '17 3 * * *', $job$
  delete from cron.job_run_details where end_time < now() - interval '3 days';
  delete from public.todo_push_log where sent_at < now() - interval '30 days';
$job$);
