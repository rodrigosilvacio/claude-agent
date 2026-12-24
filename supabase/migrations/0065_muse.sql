-- Muse (muse/): recebe dados enviados pela aplicação Muse e mostra na tela.
--
-- Escrita: só a edge function `muse-receber` (service role), que confere a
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

-- ---------- dados recebidos ----------

create table public.muse_eventos (
  id bigint generated always as identity primary key,
  chave_id bigint not null references public.muse_chaves (id),
  tipo text check (char_length(tipo) <= 80),
  payload jsonb not null,
  recebido_em timestamptz not null default now()
);
create index muse_eventos_recebido_em_idx on public.muse_eventos (recebido_em desc);
create index muse_eventos_chave_idx on public.muse_eventos (chave_id);

alter table public.muse_eventos enable row level security;
revoke all on public.muse_eventos from anon, authenticated;
grant select, delete on public.muse_eventos to authenticated;

create policy "muse_eventos leitura" on public.muse_eventos for select
  to authenticated using ((select public.muse_tem_acesso()));
create policy "muse_eventos exclusao" on public.muse_eventos for delete
  to authenticated using ((select public.muse_tem_acesso()));

-- Realtime: a tela assina os INSERTs desta tabela (respeita a RLS acima).
alter publication supabase_realtime add table public.muse_eventos;
