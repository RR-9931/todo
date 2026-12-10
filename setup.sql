-- 别拖了（待办）：在「书斋」那个 Supabase 项目的 SQL Editor 里整段贴上，按 Run，只要跑一次。
-- 不会碰到书斋的 docs 表。登入账号跟书斋同一个。

create table if not exists public.todo_docs (
  user_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  id text not null,
  data jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now(),
  primary key (user_id, id)
);
alter table public.todo_docs enable row level security;

-- 这个项目不会自动把新表开放给登入用户，没有这两行就是 permission denied
grant usage on schema public to authenticated;
grant select, insert, update, delete on public.todo_docs to authenticated;

drop policy if exists "todo: read own"   on public.todo_docs;
drop policy if exists "todo: add own"    on public.todo_docs;
drop policy if exists "todo: change own" on public.todo_docs;
drop policy if exists "todo: delete own" on public.todo_docs;
create policy "todo: read own"   on public.todo_docs for select to authenticated using (user_id = auth.uid());
create policy "todo: add own"    on public.todo_docs for insert to authenticated with check (user_id = auth.uid());
create policy "todo: change own" on public.todo_docs for update to authenticated using (user_id = auth.uid()) with check (user_id = auth.uid());
create policy "todo: delete own" on public.todo_docs for delete to authenticated using (user_id = auth.uid());

-- 每次改动都盖服务器时间（手机和 iPad 的时钟不一定准）
create or replace function public.todo_docs_touch() returns trigger language plpgsql as $$
begin new.updated_at := now(); return new; end $$;
drop trigger if exists todo_docs_touch on public.todo_docs;
create trigger todo_docs_touch before insert or update on public.todo_docs for each row execute function public.todo_docs_touch();

-- 一台设备改了，另一台马上收到
do $$ begin
  alter publication supabase_realtime add table public.todo_docs;
exception when duplicate_object then null; end $$;
