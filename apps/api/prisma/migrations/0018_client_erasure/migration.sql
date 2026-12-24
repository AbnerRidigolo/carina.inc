-- 0018_client_erasure — exclusão dos dados de um cliente final (LGPD).
--
-- Apagar a linha de `client` já leva, por ON DELETE CASCADE, carteira, transações, importações,
-- conhecimento, aprovações, execuções, alertas e runs de AOP, e desliga (SET NULL) uso e auditoria.
-- `erase_client` cuida do que a cascata não alcança, na mesma transação:
--   * audit_event: o texto (`query`) e o digest da resposta saem; data, canal, agentes e flags ficam.
--     A trilha continua append-only para a aplicação: só esta função a altera, e só junto da
--     exclusão do cliente;
--   * langgraph.*: as conversas, achadas pelo prefixo `tenant:cliente:` do thread_id;
--   * notification_delivery: as entregas que citam o externalId;
--   * aop.client_ids: o externalId sai da lista; o AOP que só tinha esse cliente é apagado (o CHECK
--     exige ao menos um).
-- `client_erasure` guarda só ids e a data: é a prova da exclusão e o que permite refazê-la depois de
-- restaurar um backup anterior (deploy/restaurar.sh).

CREATE TABLE "client_erasure" (
    "tenant_id" UUID NOT NULL,
    -- uuid interno; sem FK, porque o cliente deixa de existir
    "client_id" UUID NOT NULL,
    "requested_by_key_id" UUID,
    "erased_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "client_erasure_pkey" PRIMARY KEY ("tenant_id", "client_id")
);
CREATE INDEX "client_erasure_erased_at_idx" ON "client_erasure"("erased_at");
ALTER TABLE "client_erasure" ADD CONSTRAINT "client_erasure_tenant_id_fkey"
  FOREIGN KEY ("tenant_id") REFERENCES "tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Só leitura para a aplicação: quem grava é erase_client.
GRANT SELECT ON client_erasure TO carina_app;
ALTER TABLE client_erasure ENABLE ROW LEVEL SECURITY;
ALTER TABLE client_erasure FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_only ON client_erasure
  USING (tenant_id = app_tenant())
  WITH CHECK (tenant_id = app_tenant());
CREATE POLICY client_erasure_scan ON client_erasure FOR SELECT TO carina_migrator
  USING (current_user = 'carina_migrator' AND session_user <> 'carina_migrator');

-- Busca por prefixo do thread_id, qualquer que seja o collation do banco.
CREATE INDEX "checkpoints_thread_prefix_idx"
  ON langgraph.checkpoints (thread_id text_pattern_ops);
CREATE INDEX "checkpoint_blobs_thread_prefix_idx"
  ON langgraph.checkpoint_blobs (thread_id text_pattern_ops);
CREATE INDEX "checkpoint_writes_thread_prefix_idx"
  ON langgraph.checkpoint_writes (thread_id text_pattern_ops);

-- Sem EXECUTE para a aplicação: só as duas funções abaixo a chamam. ';' é o caractere seguinte a ':',
-- então o intervalo [prefixo:, prefixo;) contém exatamente os threads do cliente.
CREATE FUNCTION erase_client_threads(p_tenant uuid, p_client uuid)
  RETURNS bigint
  LANGUAGE plpgsql
  SET search_path = public, pg_temp
AS $$
DECLARE
  v_from text := p_tenant::text || ':' || p_client::text || ':';
  v_to text := p_tenant::text || ':' || p_client::text || ';';
  v_count bigint;
  v_total bigint := 0;
BEGIN
  DELETE FROM langgraph.checkpoints WHERE thread_id ~>=~ v_from AND thread_id ~<~ v_to;
  GET DIAGNOSTICS v_count = ROW_COUNT; v_total := v_total + v_count;
  DELETE FROM langgraph.checkpoint_blobs WHERE thread_id ~>=~ v_from AND thread_id ~<~ v_to;
  GET DIAGNOSTICS v_count = ROW_COUNT; v_total := v_total + v_count;
  DELETE FROM langgraph.checkpoint_writes WHERE thread_id ~>=~ v_from AND thread_id ~<~ v_to;
  GET DIAGNOSTICS v_count = ROW_COUNT; v_total := v_total + v_count;
  RETURN v_total;
END
$$;
ALTER FUNCTION erase_client_threads(uuid, uuid) OWNER TO carina_migrator;
REVOKE ALL ON FUNCTION erase_client_threads(uuid, uuid) FROM PUBLIC;

-- Apaga o cliente do tenant FIXADO em app.tenant_id (as políticas de tenant valem também aqui, pelo
-- FORCE). Devolve 'erased', 'not_found' ou 'executing' (há ação sendo executada: nada é apagado).
-- p_replay (só a restauração usa): apaga mesmo com execução em curso, que na cópia é só um resto do
-- passado, e registra a exclusão ainda que o cliente não exista na cópia.
CREATE FUNCTION erase_client(p_client uuid, p_key uuid DEFAULT NULL, p_replay boolean DEFAULT false)
  RETURNS text
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER
  SET search_path = public, pg_temp
AS $$
DECLARE
  v_tenant uuid := public.app_tenant();
  v_external text;
BEGIN
  IF v_tenant IS NULL THEN
    RAISE EXCEPTION 'erase_client: app.tenant_id não fixado';
  END IF;
  -- O lock faz esperar (e depois falhar pela FK) toda gravação nova com este cliente.
  SELECT c.external_id INTO v_external FROM public.client c
   WHERE c.tenant_id = v_tenant AND c.id = p_client FOR UPDATE;
  IF NOT FOUND AND NOT p_replay THEN
    RETURN 'not_found';
  END IF;
  IF NOT p_replay AND EXISTS (
    SELECT FROM public.executed_action e
     WHERE e.tenant_id = v_tenant AND e.client_id = p_client AND e.status = 'started'
  ) THEN
    RETURN 'executing';
  END IF;

  UPDATE public.audit_event SET query = '[eliminado]', response_digest = NULL
   WHERE tenant_id = v_tenant AND client_id = p_client;
  DELETE FROM public.notification_delivery
   WHERE tenant_id = v_tenant AND payload->>'clientExternalId' = v_external;
  DELETE FROM public.aop
   WHERE tenant_id = v_tenant AND client_ids = ARRAY[v_external];
  UPDATE public.aop SET client_ids = array_remove(client_ids, v_external)
   WHERE tenant_id = v_tenant AND v_external = ANY (client_ids);
  PERFORM public.erase_client_threads(v_tenant, p_client);
  DELETE FROM public.client WHERE tenant_id = v_tenant AND id = p_client;
  INSERT INTO public.client_erasure (tenant_id, client_id, requested_by_key_id)
  VALUES (v_tenant, p_client, p_key)
  ON CONFLICT DO NOTHING;
  RETURN 'erased';
END
$$;
ALTER FUNCTION erase_client(uuid, uuid, boolean) OWNER TO carina_migrator;
REVOKE ALL ON FUNCTION erase_client(uuid, uuid, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION erase_client(uuid, uuid, boolean) TO carina_app;

-- Um turno de chat em andamento durante a exclusão ainda pode gravar checkpoint (sem FK para client).
-- O worker chama esta função de tempos em tempos para as exclusões recentes, de todos os tenants.
CREATE FUNCTION sweep_erased_threads(p_since timestamptz)
  RETURNS bigint
  LANGUAGE sql VOLATILE SECURITY DEFINER
  SET search_path = public, pg_temp
AS $$
  SELECT COALESCE(sum(public.erase_client_threads(e.tenant_id, e.client_id)), 0)::bigint
    FROM public.client_erasure e WHERE e.erased_at >= p_since
$$;
ALTER FUNCTION sweep_erased_threads(timestamptz) OWNER TO carina_migrator;
REVOKE ALL ON FUNCTION sweep_erased_threads(timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION sweep_erased_threads(timestamptz) TO carina_app;
