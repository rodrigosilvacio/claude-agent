// API que o Muse chama para enviar os atendimentos do Espaço Corretores.
// Contrato e decisões: README.md, seção "Muse: Espaço Corretores".
//
// Autenticação própria (deploy com --no-verify-jwt): chave criada na tela muse/,
// em `Authorization: Bearer <chave>`.
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.110.5";
import {
  conferirAssinatura, type Envio, ErroApi, extrairChave, hashChave, lerConsulta, lerEvento, lerJson, lerSync, MAX_BYTES,
} from "./logica.ts";

const supabase = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
const SEGREDO_HMAC = Deno.env.get("MUSE_HMAC_SECRET") ?? "";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "authorization, content-type, x-muse-signature, x-muse-timestamp",
};

function json(body: unknown, status = 200, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status, headers: { ...CORS, "Content-Type": "application/json", ...extra },
  });
}

async function autenticar(req: Request): Promise<number> {
  const negado = new ErroApi(401, "unauthorized", "chave de API ausente ou inválida");
  const chave = extrairChave(req.headers);
  if (!chave) throw negado;
  const { data, error } = await supabase.rpc("muse_autenticar", { p_hash: await hashChave(chave) });
  if (error) throw error;
  if (!data.length) throw negado;
  if (data[0].esperar > 0) {
    throw Object.assign(new ErroApi(429, "rate_limited", "limite de 120 chamadas por minuto excedido"), {
      esperar: data[0].esperar,
    });
  }
  return data[0].chave_id;
}

async function lerCorpo(req: Request): Promise<ArrayBuffer> {
  const grande = new ErroApi(413, "payload_too_large", "corpo acima de 5 MB");
  if (Number(req.headers.get("content-length") ?? 0) > MAX_BYTES) throw grande;
  const corpo = await req.arrayBuffer();
  if (corpo.byteLength > MAX_BYTES) throw grande;
  return corpo;
}
const comoJson = (corpo: ArrayBuffer) => lerJson(new TextDecoder().decode(corpo));

async function processar(chaveId: number, e: Envio) {
  const { data, error } = await supabase.rpc("muse_processar", {
    p_chave_id: chaveId, p_source: e.source, p_envio_id: e.envio_id, p_tipo: e.tipo, p_payload: e.payload,
    p_recebidos: e.recebidos, p_itens: e.itens, p_excluir: e.excluir, p_erros: e.erros,
  });
  // Classe 22: texto que o Postgres não guarda (ex.: \u0000). Reenviar não resolve.
  if (error?.code?.startsWith("22")) {
    throw new ErroApi(422, "validation_error", "o conteúdo tem caracteres não suportados");
  }
  if (error) throw error;
  return data;
}

async function sync(req: Request, chaveId: number): Promise<Response> {
  const envio = lerSync(comoJson(await lerCorpo(req)));
  return json({ sync_id: envio.envio_id, ...await processar(chaveId, envio) });
}

async function evento(req: Request, chaveId: number): Promise<Response> {
  const corpo = await lerCorpo(req);
  await conferirAssinatura(req.headers, corpo, SEGREDO_HMAC);
  const envio = lerEvento(comoJson(corpo));
  const r = await processar(chaveId, envio);
  const result = ["created", "updated", "deleted"].find((k) => r[k] > 0) ?? "ignored";
  return json({ event_id: envio.envio_id, status: r.duplicate ? "duplicate" : "processed", result });
}

async function listar(req: Request): Promise<Response> {
  const { desde, limit, offset } = lerConsulta(new URL(req.url).searchParams);
  let contagem = supabase.from("muse_atendimentos").select("id", { count: "exact", head: true });
  let consulta = supabase.from("muse_atendimentos").select(
    "source, external_id, corretor, cliente, interesse, etapa, proxima_acao, follow_up_at, last_contact_at, valor_estimado, observacoes, is_demo, source_updated_at",
  ).order("id").range(offset, offset + limit - 1);
  if (desde) {
    contagem = contagem.gte("source_updated_at", desde);
    consulta = consulta.gte("source_updated_at", desde);
  }
  const { count, error: erroTotal } = await contagem;
  if (erroTotal) throw erroTotal;
  if (offset >= (count ?? 0)) return json({ total: count ?? 0, items: [] });
  const { data, error } = await consulta;
  if (error) throw error;
  const iso = (d: string) => new Date(d).toISOString();
  return json({
    total: count,
    items: data.map(({ source_updated_at, ...a }) => ({
      ...a, follow_up_at: iso(a.follow_up_at), last_contact_at: iso(a.last_contact_at), updated_at: iso(source_updated_at),
    })),
  });
}

const ROTAS: Record<string, { metodo: string; tratar: (req: Request, chaveId: number) => Response | Promise<Response> }> = {
  "/api/v1/health": { metodo: "GET", tratar: () => json({ status: "ok", version: "1.0.0" }) },
  "/api/v1/integracoes/muse/atendimentos/sync": { metodo: "POST", tratar: sync },
  "/api/v1/integracoes/muse/eventos": { metodo: "POST", tratar: evento },
  "/api/v1/integracoes/muse/atendimentos": { metodo: "GET", tratar: listar },
};

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
  try {
    const chaveId = await autenticar(req);
    // No Supabase o caminho chega com o nome da function na frente.
    const caminho = new URL(req.url).pathname.replace(/^(\/functions\/v1)?\/muse-api(?=\/)/, "").replace(/\/$/, "");
    const rota = Object.hasOwn(ROTAS, caminho) ? ROTAS[caminho] : null;
    if (!rota) throw new ErroApi(404, "not_found", "caminho não existe");
    if (req.method !== rota.metodo) throw new ErroApi(405, "method_not_allowed", `use ${rota.metodo}`);
    return await rota.tratar(req, chaveId);
  } catch (e) {
    if (e instanceof ErroApi) {
      const extra: Record<string, string> = "esperar" in e ? { "Retry-After": String(e.esperar) } : {};
      return json({ error: { code: e.code, message: e.message, ...(e.field && { field: e.field }) } }, e.status, extra);
    }
    // Só código e mensagem: o conteúdo do atendimento não vai para o log.
    const { code, message } = e as { code?: string; message?: string };
    console.error("muse-api", code, message);
    return json({ error: { code: "internal_error", message: "erro interno, tente de novo" } }, 500);
  }
});
