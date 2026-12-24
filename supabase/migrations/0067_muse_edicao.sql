-- Muse: edição do atendimento na tela.
--
-- O Muse não aceita conexão de fora. A edição grava direto no registro com um
-- updated_at novo, e o Muse a encontra ao ler GET .../atendimentos (com
-- updated_since, só o que mudou). Vale a regra do contrato: o updated_at mais
-- recente vence, então um envio antigo do Muse não desfaz a edição.

alter table public.muse_atendimentos
  add column editado_em timestamptz, -- igual ao source_updated_at da edição
  add column editado_por text;

create or replace function public.muse_editar(p_id bigint, p_base timestamptz, p_campos jsonb)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v public.muse_atendimentos;
  n public.muse_atendimentos;
  v_em timestamptz;
begin
  if not public.muse_tem_acesso() then
    raise exception 'sem acesso' using errcode = '42501';
  end if;
  -- Mesma trava do recebimento: edição e sync simultâneos não se atropelam.
  perform pg_advisory_xact_lock(hashtextextended('muse:' || source, 0))
  from public.muse_atendimentos where id = p_id;
  select * into v from public.muse_atendimentos where id = p_id for update;
  if not found then
    raise exception 'este atendimento não existe mais' using errcode = 'P0002';
  end if;
  if v.source_updated_at is distinct from p_base then
    raise exception 'este atendimento mudou enquanto você editava. Abra de novo para ver a versão atual'
      using errcode = '22023';
  end if;
  if p_campos - array['corretor', 'cliente', 'interesse', 'etapa', 'proxima_acao', 'follow_up_at',
                      'last_contact_at', 'valor_estimado', 'observacoes'] <> '{}'::jsonb then
    raise exception 'campo não editável' using errcode = '22023';
  end if;

  -- Mesmos limites do contrato: o que sai daqui precisa ser aceito pelo Muse.
  n := jsonb_populate_record(v, p_campos);
  if coalesce(trim(n.corretor), '') = '' or char_length(n.corretor) > 80 then
    raise exception 'corretor é obrigatório e vai até 80 caracteres' using errcode = '22023';
  elsif coalesce(trim(n.cliente), '') = '' or char_length(n.cliente) > 120 then
    raise exception 'cliente é obrigatório e vai até 120 caracteres' using errcode = '22023';
  elsif n.interesse is null or char_length(n.interesse) > 160 then
    raise exception 'interesse vai até 160 caracteres' using errcode = '22023';
  elsif n.proxima_acao is null or char_length(n.proxima_acao) > 200 then
    raise exception 'próxima ação vai até 200 caracteres' using errcode = '22023';
  elsif n.observacoes is null or char_length(n.observacoes) > 600 then
    raise exception 'observações vão até 600 caracteres' using errcode = '22023';
  elsif n.etapa is null or n.etapa not in
    ('novo_lead', 'qualificacao', 'visita_agendada', 'proposta', 'negociacao', 'fechado', 'perdido') then
    raise exception 'etapa inválida' using errcode = '22023';
  elsif n.valor_estimado is null or n.valor_estimado not between 0 and 9007199254740991 then
    raise exception 'valor estimado deve ser um inteiro maior ou igual a 0' using errcode = '22023';
  elsif n.follow_up_at is null or n.last_contact_at is null
    or not isfinite(n.follow_up_at) or not isfinite(n.last_contact_at) then
    raise exception 'as datas são obrigatórias' using errcode = '22023';
  end if;

  -- Salvar sem mudar nada não gera versão nova.
  if n is not distinct from v then
    return;
  end if;

  -- Em milissegundos, como a API devolve, e sempre depois da versão anterior.
  v_em := greatest(date_trunc('milliseconds', clock_timestamp()),
                   date_trunc('milliseconds', v.source_updated_at) + interval '1 millisecond');
  update public.muse_atendimentos set
    corretor = n.corretor, cliente = n.cliente, interesse = n.interesse, etapa = n.etapa,
    proxima_acao = n.proxima_acao, follow_up_at = n.follow_up_at, last_contact_at = n.last_contact_at,
    valor_estimado = n.valor_estimado, observacoes = n.observacoes,
    source_updated_at = v_em, editado_em = v_em, editado_por = auth.jwt() ->> 'email'
  where id = p_id;
end;
$$;
revoke execute on function public.muse_editar(bigint, timestamptz, jsonb) from public, anon;
grant execute on function public.muse_editar(bigint, timestamptz, jsonb) to authenticated;
