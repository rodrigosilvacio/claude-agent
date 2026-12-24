// Regras puras da API do Muse, sem rede nem banco (testadas em logica.test.ts).

export const MAX_BYTES = 5 * 1024 * 1024;
export const MAX_ITENS = 2000;
export const ETAPAS = ["novo_lead", "qualificacao", "visita_agendada", "proposta", "negociacao", "fechado", "perdido"];
export const EVENTOS = [
  "atendimento.created", "atendimento.updated", "atendimento.contact_registered", "atendimento.deleted",
];

type Objeto = Record<string, unknown>;

// Erro que vira a resposta { error: { code, message, field } }.
export class ErroApi extends Error {
  status: number;
  code: string;
  field?: string;
  constructor(status: number, code: string, message: string, field?: string) {
    super(message);
    this.status = status;
    this.code = code;
    this.field = field;
  }
}
// Contrato: 400 para campo faltando, 422 para valor fora do domínio.
const falta = (campo: string) => new ErroApi(400, "validation_error", `campo obrigatório: ${campo}`, campo);
const invalido = (campo: string, msg: string) => new ErroApi(422, "validation_error", msg, campo);

const ehObjeto = (v: unknown): v is Objeto => v !== null && typeof v === "object" && !Array.isArray(v);

function texto(o: Objeto, campo: string, max: number, obrigatorio: boolean): string {
  const v = o[campo];
  if (v === undefined || v === null || (typeof v === "string" && !v.trim())) {
    if (obrigatorio) throw falta(campo);
    return "";
  }
  if (typeof v !== "string") throw invalido(campo, `${campo} deve ser texto`);
  if ([...v].length > max) throw invalido(campo, `${campo} passa de ${max} caracteres`);
  return v;
}

function opcao(o: Objeto, campo: string, opcoes: string[]): string {
  const v = texto(o, campo, 1000, true);
  if (!opcoes.includes(v)) throw invalido(campo, `${campo} ${campo === "etapa" ? "inválida" : "inválido"}: '${v.slice(0, 60)}'`);
  return v;
}

// ISO 8601 com fuso. Devolve em UTC, ou null se não for uma data real.
export function lerData(v: unknown): string | null {
  const m = typeof v === "string" &&
    /^(\d{4})-(\d\d)-(\d\d)T\d\d:\d\d(:\d\d(\.\d{1,9})?)?(Z|[+-]\d\d:\d\d)$/.exec(v);
  if (!m || Number(m[1]) < 1900) return null;
  // O Date aceita 30 de fevereiro e avança o mês; aqui isso é erro.
  if (new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]))).getUTCDate() !== Number(m[3])) return null;
  const d = new Date(v as string);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

function data(o: Objeto, campo: string): string {
  if (o[campo] === undefined || o[campo] === null || o[campo] === "") throw falta(campo);
  const d = lerData(o[campo]);
  if (!d) throw invalido(campo, `${campo} deve ser uma data ISO 8601 com fuso`);
  return d;
}

export function validarAtendimento(v: unknown) {
  if (!ehObjeto(v)) throw invalido("items", "cada atendimento deve ser um objeto JSON");
  const valor = v.valor_estimado ?? 0;
  if (typeof valor !== "number" || !Number.isSafeInteger(valor) || valor < 0) {
    throw invalido("valor_estimado", "valor_estimado deve ser um inteiro maior ou igual a 0");
  }
  if (v.is_demo === undefined || v.is_demo === null) throw falta("is_demo");
  if (typeof v.is_demo !== "boolean") throw invalido("is_demo", "is_demo deve ser true ou false");
  return {
    external_id: texto(v, "external_id", 200, true),
    corretor: texto(v, "corretor", 80, true),
    cliente: texto(v, "cliente", 120, true),
    interesse: texto(v, "interesse", 160, false),
    etapa: opcao(v, "etapa", ETAPAS),
    proxima_acao: texto(v, "proxima_acao", 200, false),
    follow_up_at: data(v, "follow_up_at"),
    last_contact_at: data(v, "last_contact_at"),
    valor_estimado: valor,
    observacoes: texto(v, "observacoes", 600, false),
    is_demo: v.is_demo,
    updated_at: data(v, "updated_at"),
  };
}

export interface Envio {
  envio_id: string;
  source: string;
  tipo: string;
  payload: Objeto;
  recebidos: number;
  itens: ReturnType<typeof validarAtendimento>[];
  excluir: { external_id: string; updated_at: string }[];
  erros: { external_id: string | null; field: string | null; message: string }[];
}

export function lerJson(bruto: ArrayBuffer): Objeto {
  let corpo: unknown;
  try {
    // fatal: byte inválido é recusado, em vez de virar outro caractere.
    corpo = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bruto));
  } catch {
    throw new ErroApi(400, "invalid_json", "JSON malformado");
  }
  if (!ehObjeto(corpo)) throw new ErroApi(400, "invalid_json", "o corpo deve ser um objeto JSON");
  return corpo;
}

// Item inválido não derruba o lote: vai para `erros` e os demais seguem.
export function lerSync(corpo: Objeto): Envio {
  const envio_id = texto(corpo, "sync_id", 100, true);
  const source = texto(corpo, "source", 80, true);
  const gerado = data(corpo, "generated_at");
  opcao(corpo, "mode", ["full", "incremental"]);
  if (corpo.items === undefined || corpo.items === null) throw falta("items");
  if (!Array.isArray(corpo.items)) throw invalido("items", "items deve ser uma lista");
  const ids = corpo.deleted_external_ids ?? [];
  if (!Array.isArray(ids)) throw invalido("deleted_external_ids", "deleted_external_ids deve ser uma lista");
  if (corpo.items.length > MAX_ITENS || ids.length > MAX_ITENS) {
    throw new ErroApi(413, "payload_too_large", `envie até ${MAX_ITENS} registros por lote`);
  }

  const envio: Envio = {
    envio_id, source, tipo: "sync", payload: corpo, recebidos: corpo.items.length, itens: [], excluir: [], erros: [],
  };
  for (const item of corpo.items) {
    try {
      envio.itens.push(validarAtendimento(item));
    } catch (e) {
      if (!(e instanceof ErroApi)) throw e;
      const id = ehObjeto(item) && typeof item.external_id === "string" ? item.external_id : null;
      envio.erros.push({ external_id: id, field: e.field ?? null, message: e.message });
    }
  }
  for (const id of ids) {
    if (typeof id === "string" && id.trim() && [...id].length <= 200) envio.excluir.push({ external_id: id, updated_at: gerado });
    else {
      envio.erros.push({
        external_id: typeof id === "string" ? id : null, field: "deleted_external_ids", message: "external_id inválido",
      });
    }
  }
  return envio;
}

export function lerEvento(corpo: Objeto): Envio {
  const envio_id = texto(corpo, "event_id", 100, true);
  const tipo = opcao(corpo, "event_type", EVENTOS);
  data(corpo, "occurred_at");
  const source = texto(corpo, "source", 80, true);
  if (corpo.data === undefined || corpo.data === null) throw falta("data");
  if (!ehObjeto(corpo.data)) throw invalido("data", "data deve ser um objeto JSON");
  const base = { envio_id, source, tipo, payload: corpo, recebidos: 1, erros: [] };
  if (tipo === "atendimento.deleted") {
    const alvo = { external_id: texto(corpo.data, "external_id", 200, true), updated_at: data(corpo.data, "updated_at") };
    return { ...base, itens: [], excluir: [alvo] };
  }
  return { ...base, itens: [validarAtendimento(corpo.data)], excluir: [] };
}

export function lerConsulta(q: URLSearchParams): { desde: string | null; limit: number; offset: number } {
  const inteiro = (campo: string, padrao: number, min: number, max: number) => {
    const v = q.get(campo);
    if (v === null) return padrao;
    if (!/^\d{1,9}$/.test(v) || Number(v) < min || Number(v) > max) {
      throw invalido(campo, `${campo} deve ser um inteiro de ${min} a ${max}`);
    }
    return Number(v);
  };
  const bruto = q.get("updated_since");
  const desde = bruto === null ? null : lerData(bruto);
  if (bruto !== null && !desde) throw invalido("updated_since", "updated_since deve ser uma data ISO 8601 com fuso");
  return { desde, limit: inteiro("limit", 100, 1, 500), offset: inteiro("offset", 0, 0, 999_999_999) };
}

// ---------- autenticação ----------

export function extrairChave(headers: Headers): string | null {
  const chave = headers.get("authorization")?.match(/^Bearer\s+(\S+)$/i)?.[1] ?? "";
  return /^muse_[0-9a-f]{64}$/.test(chave) ? chave : null;
}

const hex = (b: ArrayBuffer) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");
const bytes = (s: string) => new TextEncoder().encode(s);

export async function hashChave(chave: string): Promise<string> {
  return hex(await crypto.subtle.digest("SHA-256", bytes(chave)));
}

// Assinatura opcional: se vier, precisa conferir. `corpo` são os bytes como chegaram.
export async function conferirAssinatura(headers: Headers, corpo: ArrayBuffer, segredo: string, agora = Date.now()) {
  const assinatura = headers.get("x-muse-signature");
  if (assinatura === null) return;
  const negar = (msg: string) => new ErroApi(401, "invalid_signature", msg);
  if (!segredo) throw negar("assinatura enviada, mas o segredo HMAC não está configurado neste servidor");

  const ts = headers.get("x-muse-timestamp")?.trim() ?? "";
  const quando = /^\d{10}$/.test(ts) ? Number(ts) * 1000 : /^\d{13}$/.test(ts) ? Number(ts) : Date.parse(lerData(ts) ?? "");
  if (Number.isNaN(quando)) throw negar("X-Muse-Timestamp ausente ou inválido");
  if (Math.abs(agora - quando) > 5 * 60_000) throw negar("X-Muse-Timestamp fora da janela de 5 minutos");

  const recebida = /^sha256=([0-9a-f]{64})$/i.exec(assinatura.trim())?.[1].toLowerCase();
  const chave = await crypto.subtle.importKey("raw", bytes(segredo), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const esperada = hex(await crypto.subtle.sign("HMAC", chave, corpo));
  let diff = recebida ? 0 : 1;
  for (let i = 0; i < esperada.length; i++) diff |= esperada.charCodeAt(i) ^ (recebida ?? esperada).charCodeAt(i);
  if (diff) throw negar("assinatura inválida");
}
