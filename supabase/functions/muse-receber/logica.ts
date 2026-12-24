// Regras puras do receptor do Muse, sem rede nem banco (testadas em logica.test.ts).

export const MAX_BYTES = 256 * 1024;
export const MAX_LOTE = 100;

export interface Evento {
  tipo: string | null;
  payload: unknown;
}

// Aceita `Authorization: Bearer <chave>` ou `x-api-key: <chave>`.
export function extrairChave(headers: Headers): string | null {
  const direta = headers.get("x-api-key")?.trim();
  const bearer = headers.get("authorization")?.match(/^Bearer\s+(\S+)$/i)?.[1];
  const chave = direta || bearer || "";
  return /^muse_[0-9a-f]{64}$/.test(chave) ? chave : null;
}

export async function hashChave(chave: string): Promise<string> {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(chave));
  return [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// O tipo é só um rótulo para a tela; o payload é guardado como chegou.
export function descobrirTipo(item: unknown): string | null {
  if (item === null || typeof item !== "object" || Array.isArray(item)) return null;
  const o = item as Record<string, unknown>;
  for (const campo of ["tipo", "type", "evento", "event"]) {
    const v = o[campo];
    if (typeof v === "string" && v.trim()) return [...v.trim()].slice(0, 80).join("");
  }
  return null;
}

// Um objeto vira um evento; uma lista vira um evento por item.
export function lerCorpo(texto: string): { eventos: Evento[] } | { erro: string } {
  let corpo: unknown;
  try {
    corpo = JSON.parse(texto);
  } catch {
    return { erro: "JSON inválido" };
  }
  if (corpo === null || typeof corpo !== "object") return { erro: "envie um objeto ou uma lista de objetos JSON" };
  const itens = Array.isArray(corpo) ? corpo : [corpo];
  if (!itens.length || itens.length > MAX_LOTE) return { erro: `envie de 1 a ${MAX_LOTE} itens por chamada` };
  if (itens.some((i) => i === null || typeof i !== "object" || Array.isArray(i))) {
    return { erro: "cada item da lista precisa ser um objeto JSON" };
  }
  return { eventos: itens.map((payload) => ({ tipo: descobrirTipo(payload), payload })) };
}
