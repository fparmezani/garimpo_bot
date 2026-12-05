# Garimpo Bot (MVP)

Bot pessoal do Telegram: você compartilha um link do YouTube, ele salva no Supabase com resumo, tags e thumbnail, e depois você busca em linguagem natural.

```
Telegram ──webhook──▶ Edge Function telegram-bot ──▶ YouTube Data API (título, descrição, thumb)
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

1. **Bot**: no Telegram, fale com `@BotFather` → `/newbot` → guarde o token. Seu user id: `@userinfobot`.
2. **Chaves**: YouTube Data API v3 (Google Cloud Console), Anthropic, Voyage AI.
3. **Supabase** (CLI):
   ```bash
   supabase link --project-ref pyaboqwllwokcrssojrw   # projeto video-bot já criado
   supabase db push                                   # aplica a migration
   cp .env.example .env  # preencha
   supabase secrets set --env-file .env
   supabase functions deploy telegram-bot --no-verify-jwt   # Telegram não manda JWT; a proteção é o secret token
   ```
4. **Webhook**:
   ```bash
   curl "https://api.telegram.org/bot$TELEGRAM_BOT_TOKEN/setWebhook" \
     --data-urlencode "url=https://<ref>.supabase.co/functions/v1/telegram-bot" \
     --data-urlencode "secret_token=$TELEGRAM_WEBHOOK_SECRET" \
     --data-urlencode 'allowed_updates=["message"]'
   ```

## Segurança
- Webhook valida `X-Telegram-Bot-Api-Secret-Token`; só usuários em `TELEGRAM_ALLOWED_USER_IDS` são atendidos.
- Tabela com RLS ligado e sem policies: só a service role (a função) lê/escreve. `search_videos` não é executável por `anon`/`authenticated`.

## Limitações conhecidas
- **Transcrição** usa as legendas públicas da página do vídeo (não há API oficial para vídeos de terceiros). O YouTube pode bloquear IPs de datacenter; aí o resumo sai só de título + descrição e a mensagem avisa "sem transcrição".
- `min_similarity` (0.3) em `search_videos` é um chute inicial: calibre com seus dados.
- Instagram (mínimo): lê legenda e imagem das meta tags públicas (best-effort). Se o Instagram bloquear, salva só o link; mande o link de novo com um comentário para indexar.
- Custo por vídeo: Claude Opus 5.5 com effort `low` (até ~US$ 0,08 por vídeo com transcrição longa de 15k tokens); Voyage `voyage-3.5-lite` é praticamente grátis nesse volume.
