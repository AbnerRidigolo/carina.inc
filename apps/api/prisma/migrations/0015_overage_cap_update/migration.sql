-- 0015_overage_cap_update — o tenant ajusta o próprio teto de excedente pela API (spec
-- 2026-12-01-mensalidade §4.5 e §7, item 5: chave com escopo `admin`, de 0 a 1.000.000,00).
--
-- * `tenant` só tem política de LEITURA para o carina_app (0002): um UPDATE dele não acha linha. Em
--   vez de abrir uma política de escrita (que deixaria mudar plano, limites ou suspensão), a única
--   escrita permitida é esta função SECURITY DEFINER do carina_migrator, no mesmo desenho das outras
--   (search_path fixo, EXECUTE só para o carina_app). Ela muda só `overage_cap_brl` e
--   `overage_uncapped` (→ false: o teto informado passa a valer) do tenant FIXADO na transação
--   (`app_tenant()`); sem tenant fixado → 42501. Valor NULL, negativo, acima de 1.000.000,00 ou com
--   mais de 2 casas → 22023 (a API já valida; esta é a última barreira). "Sem teto" continua só por
--   seed/SQL.
-- * Devolve o teto anterior (e se era sem teto), lido com a linha travada (FOR UPDATE): duas
--   mudanças simultâneas ficam em série e cada uma vê a anterior de verdade, para a auditoria.
CREATE FUNCTION set_overage_cap(new_cap numeric)
  RETURNS TABLE (previous_cap text, previous_uncapped boolean)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER
  SET search_path = public, pg_temp
AS $$
DECLARE
  tid uuid := public.app_tenant();
  old_cap numeric;
  old_uncapped boolean;
BEGIN
  IF tid IS NULL THEN
    RAISE EXCEPTION 'set_overage_cap exige o tenant fixado' USING ERRCODE = '42501';
  END IF;
  IF new_cap IS NULL OR new_cap < 0 OR new_cap > 1000000.00 OR new_cap <> round(new_cap, 2) THEN
    RAISE EXCEPTION 'teto de excedente precisa estar entre 0 e 1000000.00, com até 2 casas'
      USING ERRCODE = '22023';
  END IF;
  SELECT t.overage_cap_brl, t.overage_uncapped INTO old_cap, old_uncapped
    FROM public.tenant t WHERE t.id = tid FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'tenant não encontrado' USING ERRCODE = 'P0002';
  END IF;
  UPDATE public.tenant
     SET overage_cap_brl = round(new_cap, 2), overage_uncapped = false
   WHERE id = tid;
  RETURN QUERY SELECT old_cap::numeric(18,2)::text, old_uncapped;
END
$$;
ALTER FUNCTION set_overage_cap(numeric) OWNER TO carina_migrator;
REVOKE ALL ON FUNCTION set_overage_cap(numeric) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION set_overage_cap(numeric) TO carina_app;
