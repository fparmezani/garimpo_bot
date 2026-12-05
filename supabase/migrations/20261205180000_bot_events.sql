-- Log de diagnóstico do bot (acessos bloqueados, erros).
create table public.bot_events (
  id bigint generated always as identity primary key,
  created_at timestamptz not null default now(),
  kind text not null,
  detail jsonb
);
alter table public.bot_events enable row level security;
