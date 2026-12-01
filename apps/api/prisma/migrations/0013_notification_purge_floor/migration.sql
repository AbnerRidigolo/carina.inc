-- 0013_notification_purge_floor — o expurgo global das notificações deixa de confiar no corte que
-- a aplicação passa.
--
-- * notification_purge_old(cutoff) (0012) apagava `created_at < cutoff` com o cutoff calculado pela
--   aplicação: um carina_app comprometido (ou com relógio errado) que passasse now() apagaria as
--   entregas de TODOS os tenants. Agora o corte efetivo é LEAST(cutoff, now() - 30 dias): a
--   aplicação pode apagar menos, nunca o que tem 30 dias ou menos.
-- * Mesma assinatura e o mesmo endurecimento de 0012 (CREATE OR REPLACE mantém dono e grants, mas
--   os repetimos para a migração se explicar sozinha): SECURITY DEFINER do carina_migrator,
--   search_path com pg_temp por último, tabela qualificada, EXECUTE só para carina_app. As
--   políticas de 0012 (notification_due_scan e notification_purge) continuam valendo.

CREATE OR REPLACE FUNCTION notification_purge_old(cutoff timestamptz)
  RETURNS bigint
  LANGUAGE sql VOLATILE SECURITY DEFINER
  SET search_path = public, pg_temp
AS $$
  WITH gone AS (
    DELETE FROM public.notification_delivery
     WHERE created_at < LEAST(cutoff, now() - interval '30 days')
    RETURNING 1
  )
  SELECT count(*) FROM gone
$$;
ALTER FUNCTION notification_purge_old(timestamptz) OWNER TO carina_migrator;
REVOKE ALL ON FUNCTION notification_purge_old(timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION notification_purge_old(timestamptz) TO carina_app;
