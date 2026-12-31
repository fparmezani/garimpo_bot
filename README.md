# Garimpo Bot (MVP)

Bot pessoal do Telegram: você compartilha um link do YouTube ou Instagram, ele salva num Postgres (Neon) com resumo, tags e thumbnail, e depois você busca em linguagem natural.

```
Telegram ──webhook──▶ Vercel Function api/telegram ──▶ YouTube Data API (título, descrição, thumb)
                                │                 ──▶ legendas públicas (transcrição, best-effort)
                                │                 ──▶ Claude (resumo, pontos-chave, tags, categoria)
                                │                 ──▶ Voyage (embedding 1024d)
                                ▼
                     Postgres: videos + search_videos() (full-text PT + pgvector, RRF)
```

## Uso no bot
- Compartilhe o vídeo do app do YouTube para o bot (pode escrever um comentário junto: vira `note` e entra na busca).
- `/buscar como monetizar canal dark`, ou só digite o texto sem comando.
- `/recentes` mostra os 5 últimos.

## Setup

1. **Neon**: na Vercel, aba Storage do projeto, crie/conecte um banco Neon (plano Free). `DATABASE_URL` e `DATABASE_URL_UNPOOLED` são injetadas.
2. **Chaves** (Vercel > Settings > Environment Variables, ambiente Production): veja `.env.example`.
3. **Deploy**: push na `main`. O build de produção aplica as migrations de `db/` (uma vez cada, controladas em `schema_migrations`).
4. **Webhook**: abra `https://<domínio de produção>/api/telegram?setup`. Responde `{"ok":true}` ou diz o que falta. Repita se trocar o token do bot ou o domínio.

## Testes
```bash
# Postgres local com a extensão pgvector
export DATABASE_URL=postgresql://...   # banco descartável: o teste apaga as tabelas
npm ci && npm run build && npm run typecheck && npm test
```

## Diagnóstico
Tabela `bot_events` (`setup`, `update`, `blocked_user`, `instagram_fetch`, `thumb_error`, `error`) e os logs da função na Vercel.

## Segurança
- Webhook valida `X-Telegram-Bot-Api-Secret-Token` (hash derivado do token do bot); só usuários em `TELEGRAM_ALLOWED_USER_IDS` são atendidos.
- O banco só é acessível pela connection string, que fica nas variáveis da Vercel.

## Limitações conhecidas
- Thumbnails do Instagram são guardadas como `file_id` do Telegram: valem só para este bot. Se trocar de bot, precisam ser refeitas.
- **Transcrição** usa as legendas públicas da página do vídeo (não há API oficial para vídeos de terceiros). O YouTube pode bloquear IPs de datacenter; aí o resumo sai só de título + descrição e a mensagem avisa "sem transcrição".
- `min_similarity` (0.3) em `search_videos` é um chute inicial: calibre com seus dados.
- Instagram (mínimo): lê legenda e imagem das meta tags públicas (best-effort). Se o Instagram bloquear, salva só o link; mande o link de novo com um comentário para indexar.
- Custo por vídeo: Claude Opus 5.5 com effort `low` (até ~US$ 0,08 por vídeo com transcrição longa de 15k tokens); Voyage `voyage-3.5-lite` é praticamente grátis nesse volume.
