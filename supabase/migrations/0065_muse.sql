-- Muse (muse/): recebe os atendimentos do Espaço Corretores, enviados pelo
-- Muse, e mostra na tela.
--
-- Escrita: só a edge function `muse-api` (service role), que confere a
-- chave de API enviada pelo Muse. A chave é criada na própria tela, aparece
-- uma única vez e aqui fica apenas o hash SHA-256.
-- Leitura: só e-mails presentes em muse_acessos. O projeto tem cadastro aberto
-- por causa de outros apps, então estar logado não basta, e o conteúdo
-- enviado pode ter dados pessoais.

create table public.muse_acessos (
  email text primary key check (email = lower(email)),
  criado_em timestamptz not null default now()
);
alter table public.muse_acessos enable row level security;
revoke all on public.muse_acessos from anon, authenticated;

insert into public.muse_acessos (email)
select email from public.drive_acessos where admin;

create or replace function public.muse_tem_acesso()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (select 1 from public.muse_acessos where email = lower(auth.jwt() ->> 'email'));
$$;
revoke execute on function public.muse_tem_acesso() from public, anon;
grant execute on function public.muse_tem_acesso() to authenticated;

-- ---------- chaves de API ----------

create table public.muse_chaves (
  id bigint generated always as identity primary key,
  nome text not null check (char_length(nome) between 1 and 60),
  prefixo text not null,
  hash text not null unique,
  criado_em timestamptz not null default now(),
  ultimo_uso_em timestamptz,
  janela_inicio timestamptz not null default now(),
  janela_qtd integer not null default 0,
  revogada_em timestamptz
);
alter table public.muse_chaves enable row level security;
revoke all on public.muse_chaves from anon, authenticated;
-- O hash não é exposto nem para quem tem acesso.
grant select (id, nome, prefixo, criado_em, ultimo_uso_em, revogada_em)
  on public.muse_chaves to authenticated;

create policy "muse_chaves leitura" on public.muse_chaves for select
  to authenticated using ((select public.muse_tem_acesso()));

create or replace function public.muse_criar_chave(p_nome text)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_chave text;
begin
  if not public.muse_tem_acesso() then
    raise exception 'sem acesso' using errcode = '42501';
  end if;
  v_chave := 'muse_' || replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', '');
  insert into public.muse_chaves (nome, prefixo, hash)
  values (trim(p_nome), left(v_chave, 11),
          encode(sha256(convert_to(v_chave, 'UTF8')), 'hex'));
  return v_chave;
end;
$$;
revoke execute on function public.muse_criar_chave(text) from public, anon;
grant execute on function public.muse_criar_chave(text) to authenticated;

create or replace function public.muse_revogar_chave(p_id bigint)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  if not public.muse_tem_acesso() then
    raise exception 'sem acesso' using errcode = '42501';
  end if;
  update public.muse_chaves set revogada_em = now() where id = p_id and revogada_em is null;
end;
$$;
revoke execute on function public.muse_revogar_chave(bigint) from public, anon;
grant execute on function public.muse_revogar_chave(bigint) to authenticated;

-- Confere a chave e conta a chamada no limite de 120 por minuto.
-- Sem linha = chave inválida; esperar > 0 = limite excedido, em segundos.
create or replace function public.muse_autenticar(p_hash text)
returns table (chave_id bigint, esperar integer)
language sql
security definer
set search_path = ''
as $$
  update public.muse_chaves c set
    ultimo_uso_em = now(),
    janela_qtd = case when c.janela_inicio <= now() - interval '1 minute' then 1 else c.janela_qtd + 1 end,
    janela_inicio = case when c.janela_inicio <= now() - interval '1 minute' then now() else c.janela_inicio end
  where c.hash = p_hash and c.revogada_em is null
  returning c.id,
    case when c.janela_qtd > 120
      then greatest(1, ceil(extract(epoch from c.janela_inicio + interval '1 minute' - now()))::integer)
      else 0 end;
$$;
revoke execute on function public.muse_autenticar(text) from public, anon, authenticated;
grant execute on function public.muse_autenticar(text) to service_role;

-- ---------- atendimentos ----------

create table public.muse_atendimentos (
  id bigint generated always as identity primary key,
  source text not null,
  external_id text not null,
  corretor text not null,
  cliente text not null,
  interesse text not null default '',
  etapa text not null check (etapa in
    ('novo_lead', 'qualificacao', 'visita_agendada', 'proposta', 'negociacao', 'fechado', 'perdido')),
  proxima_acao text not null default '',
  follow_up_at timestamptz not null,
  last_contact_at timestamptz not null,
  valor_estimado bigint not null default 0 check (valor_estimado >= 0),
  observacoes text not null default '',
  is_demo boolean not null,
  source_updated_at timestamptz not null,
  received_at timestamptz not null default now(),
  unique (source, external_id)
);
create index muse_atendimentos_atualizado_idx on public.muse_atendimentos (source_updated_at);

-- Lembra o que foi excluído, para um envio atrasado não ressuscitar o registro.
create table public.muse_exclusoes (
  source text not null,
  external_id text not null,
  excluido_em timestamptz not null,
  primary key (source, external_id)
);

-- Um registro por sync ou evento processado: garante a idempotência e guarda
-- o conteúdo recebido para auditoria.
create table public.muse_envios (
  id bigint generated always as identity primary key,
  source text not null,
  envio_id text not null,
  tipo text not null,
  payload jsonb not null,
  resultado jsonb not null,
  chave_id bigint references public.muse_chaves (id),
  recebido_em timestamptz not null default now(),
  unique (source, envio_id)
);
create index muse_envios_chave_idx on public.muse_envios (chave_id);

alter table public.muse_atendimentos enable row level security;
alter table public.muse_exclusoes enable row level security;
alter table public.muse_envios enable row level security;
revoke all on public.muse_atendimentos, public.muse_exclusoes, public.muse_envios from anon, authenticated;
grant select on public.muse_atendimentos, public.muse_envios to authenticated;
grant select on public.muse_atendimentos to service_role;

create policy "muse_atendimentos leitura" on public.muse_atendimentos for select
  to authenticated using ((select public.muse_tem_acesso()));
create policy "muse_envios leitura" on public.muse_envios for select
  to authenticated using ((select public.muse_tem_acesso()));

-- Aplica um sync ou evento inteiro em uma única transação. Os itens já chegam
-- validados pela edge function; p_erros traz os recusados.
-- p_excluir: [{ external_id, updated_at }].
create or replace function public.muse_processar(
  p_chave_id bigint, p_source text, p_envio_id text, p_tipo text, p_payload jsonb,
  p_recebidos integer, p_itens jsonb, p_excluir jsonb, p_erros jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_resultado jsonb;
  v_item jsonb;
  v_ext text;
  v_em timestamptz;
  v_atual timestamptz;
  v_criados integer := 0;
  v_atualizados integer := 0;
  v_ignorados integer := 0;
  v_excluidos integer := 0;
begin
  -- Um envio por vez para cada origem: reenvios simultâneos não se atropelam.
  perform pg_advisory_xact_lock(hashtextextended('muse:' || p_source, 0));

  select resultado into v_resultado from public.muse_envios
  where source = p_source and envio_id = p_envio_id;
  if found then
    return v_resultado || jsonb_build_object('duplicate', true);
  end if;

  for v_item in select value from jsonb_array_elements(p_itens) loop
    v_ext := v_item ->> 'external_id';
    v_em := (v_item ->> 'updated_at')::timestamptz;
    select source_updated_at into v_atual from public.muse_atendimentos
    where source = p_source and external_id = v_ext;

    if v_em <= v_atual or exists (
      select 1 from public.muse_exclusoes
      where source = p_source and external_id = v_ext and excluido_em >= v_em
    ) then
      v_ignorados := v_ignorados + 1;
      continue;
    end if;

    insert into public.muse_atendimentos as a
      (source, external_id, corretor, cliente, interesse, etapa, proxima_acao, follow_up_at,
       last_contact_at, valor_estimado, observacoes, is_demo, source_updated_at)
    values
      (p_source, v_ext, v_item ->> 'corretor', v_item ->> 'cliente', v_item ->> 'interesse',
       v_item ->> 'etapa', v_item ->> 'proxima_acao', (v_item ->> 'follow_up_at')::timestamptz,
       (v_item ->> 'last_contact_at')::timestamptz, (v_item ->> 'valor_estimado')::bigint,
       v_item ->> 'observacoes', (v_item ->> 'is_demo')::boolean, v_em)
    on conflict (source, external_id) do update set
      corretor = excluded.corretor, cliente = excluded.cliente, interesse = excluded.interesse,
      etapa = excluded.etapa, proxima_acao = excluded.proxima_acao, follow_up_at = excluded.follow_up_at,
      last_contact_at = excluded.last_contact_at, valor_estimado = excluded.valor_estimado,
      observacoes = excluded.observacoes, is_demo = excluded.is_demo,
      source_updated_at = excluded.source_updated_at, received_at = now();
    delete from public.muse_exclusoes where source = p_source and external_id = v_ext;
    if v_atual is null then v_criados := v_criados + 1; else v_atualizados := v_atualizados + 1; end if;
  end loop;

  for v_item in select value from jsonb_array_elements(p_excluir) loop
    v_ext := v_item ->> 'external_id';
    v_em := (v_item ->> 'updated_at')::timestamptz;
    insert into public.muse_exclusoes as e (source, external_id, excluido_em) values (p_source, v_ext, v_em)
    on conflict (source, external_id) do update set excluido_em = greatest(e.excluido_em, excluded.excluido_em);
    delete from public.muse_atendimentos
    where source = p_source and external_id = v_ext and source_updated_at <= v_em;
    if found then v_excluidos := v_excluidos + 1; else v_ignorados := v_ignorados + 1; end if;
  end loop;

  v_resultado := jsonb_build_object('received', p_recebidos, 'created', v_criados, 'updated', v_atualizados,
    'ignored', v_ignorados, 'deleted', v_excluidos, 'errors', p_erros);
  insert into public.muse_envios (source, envio_id, tipo, payload, resultado, chave_id)
  values (p_source, p_envio_id, p_tipo, p_payload, v_resultado, p_chave_id);
  return v_resultado || jsonb_build_object('duplicate', false);
end;
$$;
revoke execute on function public.muse_processar(bigint, text, text, text, jsonb, integer, jsonb, jsonb, jsonb)
  from public, anon, authenticated;
grant execute on function public.muse_processar(bigint, text, text, text, jsonb, integer, jsonb, jsonb, jsonb)
  to service_role;

-- Realtime: cada envio gravado avisa a tela para recarregar (respeita a RLS).
alter publication supabase_realtime add table public.muse_envios;
