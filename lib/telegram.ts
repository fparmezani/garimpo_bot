// Cliente mínimo da Bot API do Telegram.
const API = () => `https://api.telegram.org/bot${process.env.TELEGRAM_BOT_TOKEN}`;

export interface TgResponse {
  ok: boolean;
  description?: string;
  result?: { message_id?: number; photo?: { file_id: string }[] };
}

async function call(method: string, body: Record<string, unknown> | FormData): Promise<TgResponse> {
  const isForm = body instanceof FormData;
  const res = await fetch(`${API()}/${method}`, {
    method: "POST",
    headers: isForm ? undefined : { "Content-Type": "application/json" },
    body: isForm ? body : JSON.stringify(body),
  });
  const json = await res.json() as TgResponse;
  if (!json.ok) console.error(`telegram ${method} failed`, json);
  return json;
}

export const escapeHtml = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export function sendMessage(chatId: number, html: string, replyTo?: number) {
  return call("sendMessage", {
    chat_id: chatId,
    text: html,
    parse_mode: "HTML",
    link_preview_options: { is_disabled: true },
    ...(replyTo ? { reply_parameters: { message_id: replyTo, allow_sending_without_reply: true } } : {}),
  });
}

/**
 * Envia uma foto (URL, file_id ou os bytes) e devolve o file_id que o Telegram gerou.
 * Se a foto falhar, manda só o texto e devolve null.
 */
export async function sendPhoto(chatId: number, photo: string | Blob, captionHtml: string): Promise<string | null> {
  const caption = captionHtml.slice(0, 1024); // limite do Telegram
  let body: Record<string, unknown> | FormData = { chat_id: chatId, photo, caption, parse_mode: "HTML" };
  if (photo instanceof Blob) {
    body = new FormData();
    body.set("chat_id", String(chatId));
    body.set("photo", photo, "thumb.jpg");
    body.set("caption", caption);
    body.set("parse_mode", "HTML");
  }
  const res = await call("sendPhoto", body);
  if (res.ok) return res.result?.photo?.at(-1)?.file_id ?? null;
  await sendMessage(chatId, captionHtml);
  return null;
}

/** Sobe uma imagem sem deixar mensagem no chat (envia em silêncio e apaga) e devolve o file_id. */
export async function uploadPhoto(chatId: number, photo: Blob): Promise<string | null> {
  const body = new FormData();
  body.set("chat_id", String(chatId));
  body.set("photo", photo, "thumb.jpg");
  body.set("disable_notification", "true");
  const res = await call("sendPhoto", body);
  if (!res.ok) return null;
  await call("deleteMessage", { chat_id: chatId, message_id: res.result?.message_id });
  return res.result?.photo?.at(-1)?.file_id ?? null;
}

export function setWebhook(url: string, secretToken: string) {
  return call("setWebhook", { url, secret_token: secretToken, allowed_updates: ["message"] });
}
