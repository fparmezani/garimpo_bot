-- Videos salvos via bot do Telegram, com busca híbrida (full-text + vetorial).
create extension if not exists vector with schema extensions;
create extension if not exists unaccent with schema extensions;

create table public.videos (
  id            uuid primary key default gen_random_uuid(),
  platform      text not null check (platform in ('youtube', 'instagram')),
  external_id   text not null,               -- id do vídeo no YouTube / shortcode no Instagram
  url           text not null,
  title         text,
  channel       text,
  description   text,
  thumbnail_url text,
  duration_s    integer,
  published_at  timestamptz,
  transcript    text,
  summary       text,
  key_points    text[] not null default '{}',
  tags          text[] not null default '{}',
  category      text,
  note          text,                          -- comentário que você mandou junto com o link
  status        text not null default 'pending' check (status in ('pending', 'ready', 'error')),
  error         text,
  embedding     extensions.vector(1024),
  fts           tsvector,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  unique (platform, external_id)
);

-- fts calculado por trigger (array_to_string/unaccent não são IMMUTABLE, então não dá coluna gerada)
create or replace function public.videos_fts_update() returns trigger
language plpgsql set search_path = public, extensions as $$
begin
  new.fts :=
      setweight(to_tsvector('portuguese', unaccent(coalesce(new.title, ''))), 'A')
   || setweight(to_tsvector('portuguese', unaccent(array_to_string(new.tags, ' ') || ' ' || coalesce(new.category, ''))), 'A')
   || setweight(to_tsvector('portuguese', unaccent(coalesce(new.summary, '') || ' ' || array_to_string(new.key_points, ' ') || ' ' || coalesce(new.note, ''))), 'B')
   || setweight(to_tsvector('portuguese', unaccent(coalesce(new.channel, '') || ' ' || coalesce(new.description, ''))), 'C');
  new.updated_at := now();
  return new;
end $$;

create trigger videos_fts before insert or update on public.videos
for each row execute function public.videos_fts_update();

create index videos_fts_idx on public.videos using gin (fts);
create index videos_embedding_idx on public.videos using hnsw (embedding extensions.vector_cosine_ops);
create index videos_created_idx on public.videos (created_at desc);

-- Só a service role (Edge Function) acessa. Sem policies = anon/authenticated bloqueados.
alter table public.videos enable row level security;

-- Busca híbrida com Reciprocal Rank Fusion (padrão da doc do Supabase).
create or replace function public.search_videos(
  query_text      text,
  query_embedding extensions.vector(1024),
  match_count     int   default 5,
  full_text_weight float default 1,
  semantic_weight  float default 1,
  rrf_k            int   default 50,
  min_similarity   float default 0.3   -- corte da parte vetorial; calibrar com dados reais
)
returns table (
  id uuid, url text, title text, channel text, thumbnail_url text,
  summary text, tags text[], category text, created_at timestamptz, score float
)
language sql stable set search_path = public, extensions as $$
with full_text as (
  select v.id,
         row_number() over (order by ts_rank_cd(v.fts, websearch_to_tsquery('portuguese', unaccent(query_text))) desc) as rank_ix
  from videos v
  where v.status = 'ready' and v.fts @@ websearch_to_tsquery('portuguese', unaccent(query_text))
  order by rank_ix
  limit least(match_count, 30) * 2
),
semantic as (
  select v.id,
         row_number() over (order by v.embedding <=> query_embedding) as rank_ix
  from videos v
  where v.status = 'ready' and v.embedding is not null
    and 1 - (v.embedding <=> query_embedding) >= min_similarity
  order by rank_ix
  limit least(match_count, 30) * 2
)
select v.id, v.url, v.title, v.channel, v.thumbnail_url, v.summary, v.tags, v.category, v.created_at,
       coalesce(1.0 / (rrf_k + ft.rank_ix), 0.0) * full_text_weight
     + coalesce(1.0 / (rrf_k + s.rank_ix), 0.0) * semantic_weight as score
from full_text ft
full outer join semantic s on ft.id = s.id
join videos v on v.id = coalesce(ft.id, s.id)
order by score desc
limit least(match_count, 30);
$$;

revoke execute on function public.search_videos from public, anon, authenticated;
revoke execute on function public.videos_fts_update from public, anon, authenticated;
