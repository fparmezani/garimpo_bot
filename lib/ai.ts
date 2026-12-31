// Resumo/tags com Claude e embeddings com Voyage AI.
import Anthropic from "@anthropic-ai/sdk";

export interface VideoAnalysis {
  summary: string;
  key_points: string[];
  tags: string[];
  category: string;
}

const CATEGORIES = [
  "Criação de vídeo com IA",
  "Ganhar dinheiro online",
  "Canal no YouTube",
  "Programação",
  "Produtividade",
  "Marketing",
  "Outros",
];

const anthropic = new Anthropic(); // lê ANTHROPIC_API_KEY

const SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["summary", "key_points", "tags", "category"],
  properties: {
    summary: { type: "string", description: "Resumo em português, 3 a 5 frases, focado no que dá para aplicar." },
    key_points: { type: "array", items: { type: "string" }, description: "3 a 7 dicas/passos concretos do vídeo." },
    tags: { type: "array", items: { type: "string" }, description: "5 a 10 tags curtas em minúsculas, em português." },
    category: { type: "string", enum: CATEGORIES },
  },
};

export async function analyzeVideo(input: {
  title: string;
  channel: string;
  description: string;
  transcript: string | null;
  note?: string | null;
}): Promise<VideoAnalysis> {
  const content = [
    `Título: ${input.title}`,
    `Canal: ${input.channel}`,
    input.note ? `Comentário de quem salvou: ${input.note}` : "",
    `Descrição:\n${input.description.slice(0, 5_000)}`,
    input.transcript ? `Transcrição:\n${input.transcript}` : "(Sem transcrição disponível: baseie-se no título e na descrição e não invente detalhes.)",
  ].filter(Boolean).join("\n\n");

  const response = await anthropic.beta.messages.create({
    model: "claude-opus-5-5",
    max_tokens: 4_000,
    betas: ["server-side-fallback-2026-07-01"],
    fallbacks: "default",
    output_config: { effort: "low", format: { type: "json_schema", schema: SCHEMA } },
    system: "Você cataloga vídeos que o usuário salvou para consultar depois. " +
      "Escreva em português do Brasil, de forma direta. Responda só com o JSON pedido.",
    messages: [{ role: "user", content }],
  });

  if (response.stop_reason === "refusal") throw new Error("Claude recusou analisar o vídeo");
  const text = response.content.find((b) => b.type === "text");
  if (!text || text.type !== "text") throw new Error(`Resposta sem texto (stop_reason=${response.stop_reason})`);
  return JSON.parse(text.text) as VideoAnalysis;
}

/** retries: novas tentativas quando a Voyage responde 429 (sem cartão cadastrado o limite é de poucas por minuto).
 * Embedding multilíngue (voyage-3.5-lite, 1024 dims). input_type diferencia documento x consulta. */
export async function embed(text: string, inputType: "document" | "query", retries = 1): Promise<number[]> {
  const res = await fetch("https://api.voyageai.com/v1/embeddings", {
    method: "POST",
    headers: {
      "Authorization": `Bearer ${process.env.VOYAGE_API_KEY ?? process.env.VOYAGE_API}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ model: "voyage-3.5-lite", input: [text.slice(0, 30_000)], input_type: inputType }),
  });
  if (res.status === 429 && retries > 0) {
    await new Promise((r) => setTimeout(r, 21_000));
    return embed(text, inputType, retries - 1);
  }
  if (!res.ok) throw new Error(`Voyage ${res.status}: ${await res.text()}`);
  return (await res.json()).data[0].embedding;
}
