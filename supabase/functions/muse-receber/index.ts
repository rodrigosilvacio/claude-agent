// Recebe dados da aplicação Muse e grava em public.muse_eventos, que a tela
// muse/ acompanha via Realtime.
//
// Autenticação própria (deploy com --no-verify-jwt): chave de API criada na
// tela, em `Authorization: Bearer <chave>` ou `x-api-key`.
//   GET  confere se a chave funciona, sem gravar nada
//   POST grava um objeto JSON, ou uma lista com até 100 objetos
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.110.5";
import { extrairChave, hashChave, lerCorpo, MAX_BYTES } from "./logica.ts";

const supabase = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "authorization, x-api-key, content-type",
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json" } });
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
  if (req.method !== "GET" && req.method !== "POST") return json({ erro: "use POST" }, 405);

  const chave = extrairChave(req.headers);
  if (!chave) return json({ erro: "chave de API ausente ou inválida" }, 401);
  const { data: registro, error: erroChave } = await supabase
    .from("muse_chaves").select("id").eq("hash", await hashChave(chave)).is("revogada_em", null).maybeSingle();
  if (erroChave) {
    console.error("muse-receber: consulta da chave", erroChave.message);
    return json({ erro: "falha interna, tente de novo" }, 500);
  }
  if (!registro) return json({ erro: "chave de API ausente ou inválida" }, 401);

  if (req.method === "GET") return json({ ok: true, mensagem: "chave válida, envie os dados com POST" });

  if (Number(req.headers.get("content-length") ?? 0) > MAX_BYTES) return json({ erro: "corpo acima de 256 KB" }, 413);
  const bytes = await req.arrayBuffer();
  if (bytes.byteLength > MAX_BYTES) return json({ erro: "corpo acima de 256 KB" }, 413);

  const lido = lerCorpo(new TextDecoder().decode(bytes));
  if ("erro" in lido) return json({ erro: lido.erro }, 400);

  const { data, error } = await supabase
    .from("muse_eventos").insert(lido.eventos.map((e) => ({ ...e, chave_id: registro.id }))).select("id");
  if (error) {
    // Classe 22: conteúdo que o jsonb não aceita (ex.: \u0000). Reenviar não resolve.
    if (error.code?.startsWith("22")) return json({ erro: "JSON com caracteres não suportados" }, 400);
    console.error("muse-receber: gravação", error.code, error.message);
    return json({ erro: "falha interna, tente de novo" }, 500);
  }
  const { error: erroUso } = await supabase
    .from("muse_chaves").update({ ultimo_uso_em: new Date().toISOString() }).eq("id", registro.id);
  if (erroUso) console.error("muse-receber: último uso", erroUso.message);

  return json({ ok: true, recebidos: data.length, ids: data.map((d) => d.id) }, 201);
});
