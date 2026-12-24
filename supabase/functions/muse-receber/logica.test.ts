import assert from "node:assert/strict";
import { test } from "node:test";
import { descobrirTipo, extrairChave, hashChave, lerCorpo, MAX_LOTE } from "./logica.ts";

const CHAVE = "muse_" + "a1".repeat(32);

test("lê a chave dos dois headers e recusa formatos estranhos", () => {
  assert.equal(extrairChave(new Headers({ authorization: `Bearer ${CHAVE}` })), CHAVE);
  assert.equal(extrairChave(new Headers({ "x-api-key": CHAVE })), CHAVE);
  assert.equal(extrairChave(new Headers()), null);
  assert.equal(extrairChave(new Headers({ "x-api-key": "outra" })), null);
});

test("hash é SHA-256 em hexadecimal", async () => {
  assert.equal(await hashChave("abc"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
});

test("objeto vira um evento e o payload não muda", () => {
  assert.deepEqual(lerCorpo('{"type":"sessao","valor":1}'), {
    eventos: [{ tipo: "sessao", payload: { type: "sessao", valor: 1 } }],
  });
});

test("lista vira um evento por item, com limite", () => {
  const r = lerCorpo('[{"a":1},{"evento":"x"}]');
  assert.ok("eventos" in r && r.eventos.length === 2 && r.eventos[1].tipo === "x");
  assert.ok("erro" in lerCorpo("[]"));
  assert.ok("erro" in lerCorpo(JSON.stringify(Array(MAX_LOTE + 1).fill({}))));
});

test("recusa JSON quebrado, valores soltos e itens que não são objeto", () => {
  for (const t of ["", "{", "null", "3", '"oi"', "[1]", "[null]", "[[]]"]) assert.ok("erro" in lerCorpo(t), t);
});

test("tipo é opcional e limitado a 80 caracteres", () => {
  assert.equal(descobrirTipo({ tipo: 5 }), null);
  assert.equal(descobrirTipo({ tipo: "x".repeat(200) })?.length, 80);
});
