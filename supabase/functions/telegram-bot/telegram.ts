// Cliente mínimo da Bot API do Telegram.
const API = () => `https://api.telegram.org/bot${Deno.env.get("TELEGRAM_BOT_TOKEN")}`;

async function call(method: string, body: Record<string, unknown>) {
  const res = await fetch(`${API()}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const json = await res.json();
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

export function sendPhoto(chatId: number, photoUrl: string, captionHtml: string) {
  // caption tem limite de 1024 caracteres
  return call("sendPhoto", {
    chat_id: chatId,
    photo: photoUrl,
    caption: captionHtml.slice(0, 1024),
    parse_mode: "HTML",
  });
}

export function setWebhook(url: string, secretToken: string) {
  return call("setWebhook", { url, secret_token: secretToken, allowed_updates: ["message"] });
}
