-- Muse: apaga o JSON original dos envios depois de 90 dias (LGPD).
-- O registro do envio continua, com identificador e resultado, porque é ele
-- que impede um reenvio antigo de ser processado de novo.

alter table public.muse_envios alter column payload drop not null;

-- Todo dia às 03:17 de São Paulo (06:17 UTC).
select cron.schedule(
  'muse-retencao-90-dias',
  '17 6 * * *',
  $$update public.muse_envios set payload = null
    where payload is not null and recebido_em < now() - interval '90 days'$$
);
