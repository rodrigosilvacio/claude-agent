import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { test } from "node:test";
import {
  conferirAssinatura, ErroApi, extrairChave, lerConsulta, lerData, lerEvento, lerJson, lerSync, MAX_ITENS, validarAtendimento,
} from "./logica.ts";

const item = {
  external_id: "muse-espaco-corretores:1", corretor: "Marina", cliente: "Família Ribeiro", interesse: "Apto",
  etapa: "visita_agendada", proxima_acao: "Confirmar", follow_up_at: "2026-12-23T15:00:00.000Z",
  last_contact_at: "2026-12-20T15:00:00.000Z", valor_estimado: 850000, observacoes: "", is_demo: true,
  updated_at: "2026-12-24T22:54:00.000Z",
};
const lote = {
  sync_id: "s1", generated_at: "2026-12-24T23:05:00.000Z", source: "muse-espaco-corretores", mode: "full",
  items: [item], deleted_external_ids: [],
};
const evento = {
  event_id: "e1", event_type: "atendimento.updated", occurred_at: "2026-12-24T23:10:00.000Z", source: "muse", data: item,
};
const bytes = (t: string) => new TextEncoder().encode(t).buffer as ArrayBuffer;
const erro = (status: number, field?: string) => (e: unknown) =>
  e instanceof ErroApi && e.status === status && e.field === field;

test("atendimento válido passa igual; opcionais ausentes ganham padrão", () => {
  assert.deepEqual(validarAtendimento(item), item);
  const { interesse: _i, proxima_acao: _p, valor_estimado: _v, observacoes: _o, ...minimo } = item;
  const r = validarAtendimento(minimo);
  assert.deepEqual([r.interesse, r.proxima_acao, r.valor_estimado, r.observacoes], ["", "", 0, ""]);
});

test("400 para campo faltando, 422 para valor fora do domínio", () => {
  for (const c of ["external_id", "corretor", "cliente", "etapa", "follow_up_at", "last_contact_at", "is_demo", "updated_at"]) {
    assert.throws(() => validarAtendimento({ ...item, [c]: undefined }), erro(400, c), c);
  }
  const ruins = {
    etapa: "visitando", corretor: "x".repeat(81), cliente: "x".repeat(121), interesse: "x".repeat(161),
    proxima_acao: "x".repeat(201), observacoes: "x".repeat(601), follow_up_at: "amanhã", valor_estimado: -1, is_demo: "true",
  };
  for (const [c, v] of Object.entries(ruins)) assert.throws(() => validarAtendimento({ ...item, [c]: v }), erro(422, c), c);
  assert.throws(() => validarAtendimento({ ...item, valor_estimado: 1.5 }), erro(422, "valor_estimado"));
});

test("datas exigem fuso e existem no calendário", () => {
  assert.equal(lerData("2026-12-24T12:00:00-03:00"), "2026-12-24T15:00:00.000Z");
  for (const d of ["2026-12-24", "2026-12-24T12:00:00", "2026-02-30T00:00:00Z", "2026-13-01T00:00:00Z", "0000-01-01T00:00:00Z", 5]) {
    assert.equal(lerData(d), null, String(d));
  }
});

test("sync grava os válidos e lista os inválidos", () => {
  const r = lerSync({ ...lote, items: [item, { ...item, external_id: "x:2", etapa: "visitando" }, 7], deleted_external_ids: ["x:9", 3] });
  assert.equal(r.recebidos, 3);
  assert.equal(r.itens.length, 1);
  assert.deepEqual(r.excluir, [{ external_id: "x:9", updated_at: lote.generated_at }]);
  assert.deepEqual(r.erros.map((e) => [e.external_id, e.field]), [["x:2", "etapa"], [null, "items"], [null, "deleted_external_ids"]]);
});

test("sync com envelope inválido é recusado inteiro", () => {
  assert.throws(() => lerSync({ ...lote, sync_id: undefined }), erro(400, "sync_id"));
  assert.throws(() => lerSync({ ...lote, items: undefined }), erro(400, "items"));
  assert.throws(() => lerSync({ ...lote, mode: "x" }), erro(422, "mode"));
  assert.throws(() => lerSync({ ...lote, items: Array(MAX_ITENS + 1).fill(item) }), erro(413));
  for (const t of ["{", "[]", "null", ""]) assert.throws(() => lerJson(bytes(t)), erro(400), t);
  assert.throws(() => lerJson(new Uint8Array([123, 34, 97, 34, 58, 34, 255, 34, 125]).buffer), erro(400), "UTF-8 inválido");
});

test("evento: exclusão só pede external_id e updated_at", () => {
  assert.equal(lerEvento(evento).itens.length, 1);
  const alvo = { external_id: item.external_id, updated_at: item.updated_at };
  assert.deepEqual(lerEvento({ ...evento, event_type: "atendimento.deleted", data: alvo }).excluir, [alvo]);
  assert.throws(() => lerEvento({ ...evento, data: alvo }), ErroApi);
  assert.throws(() => lerEvento({ ...evento, event_type: "outro" }), erro(422, "event_type"));
});

test("consulta: padrões e limites", () => {
  assert.deepEqual(lerConsulta(new URLSearchParams()), { desde: null, limit: 100, offset: 0 });
  assert.throws(() => lerConsulta(new URLSearchParams("limit=0")), erro(422, "limit"));
  assert.throws(() => lerConsulta(new URLSearchParams("offset=-1")), erro(422, "offset"));
  assert.throws(() => lerConsulta(new URLSearchParams("updated_since=ontem")), erro(422, "updated_since"));
});

test("chave só pelo header Authorization", () => {
  const chave = "muse_" + "a1".repeat(32);
  assert.equal(extrairChave(new Headers({ authorization: `Bearer ${chave}` })), chave);
  assert.equal(extrairChave(new Headers({ authorization: chave })), null);
  assert.equal(extrairChave(new Headers()), null);
});

test("HMAC: opcional, mas se vier precisa conferir", async () => {
  const agora = Date.parse("2026-12-24T23:00:00Z");
  const corpo = new TextEncoder().encode('{"a":"é"}').buffer as ArrayBuffer;
  const assinatura = "sha256=" + createHmac("sha256", "seg").update('{"a":"é"}').digest("hex");
  const h = (ts: string, s = assinatura) => new Headers({ "x-muse-signature": s, "x-muse-timestamp": ts });
  await conferirAssinatura(new Headers(), corpo, "", agora);
  for (const ts of [String(agora / 1000), String(agora), "2026-12-24T23:04:00Z"]) await conferirAssinatura(h(ts), corpo, "seg", agora);
  await assert.rejects(conferirAssinatura(h("2026-12-24T23:06:00Z"), corpo, "seg", agora), erro(401));
  await assert.rejects(conferirAssinatura(h("x"), corpo, "seg", agora), erro(401));
  await assert.rejects(conferirAssinatura(h(String(agora)), corpo, "outro", agora), erro(401));
  await assert.rejects(conferirAssinatura(h(String(agora), "sha256=00"), corpo, "seg", agora), erro(401));
  await assert.rejects(conferirAssinatura(h(String(agora)), corpo, "", agora), erro(401));
});
