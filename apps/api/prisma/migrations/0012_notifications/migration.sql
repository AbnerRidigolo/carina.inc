-- 0012_notifications — destinos de notificação do tenant (webhook e e-mail), as entregas com novas
-- tentativas e a enumeração dos tenants com entrega vencida (spec §4.3, §4.7).
--
-- * notification_destination: pertence ao TENANT (sem client_id). CHECKs espelhando o
--   DestinationCreateSchema/DestinationSchema de @carina/shared: kind webhook|email; nome 1..120;
--   webhook tem url (http/https, até 2048) e segredo cifrado (AES-256-GCM, o texto selado
--   `v1.<iv>.<tag>.<ct>` — a cifra é da aplicação) e não tem emails; email tem 1..5 endereços e não
--   tem url nem segredo; events 1..3 sem repetição dentre monitor.alert, aop.finished e
--   action.executed (ping nunca é assinado). `https:` obrigatório em produção é regra da aplicação
--   (o banco aceita http para os testes locais). Arrays unidimensionais, base 1 e sem NULL.
-- * Limite de 10 destinos por tenant: imposto pela aplicação (NotificationsRepository) com
--   pg_advisory_xact_lock por tenant + contagem na mesma transação, como o builder (0010).
-- * notification_delivery: uma por (destino, evento) — o único cobre a reentrega do stream
--   (ON CONFLICT DO NOTHING). FK composta (tenant_id, destination_id) → destino com cascade:
--   remover o destino apaga as entregas, e uma entrega nunca aponta para destino de outro tenant.
--   event_type aceita também ping (teste do destino, gravado direto). CHECKs: status
--   pending|sent|failed; last_error só dos códigos fixos; sent ⇔ sent_at, e sem last_error; failed
--   sempre com código; last_status_code 100..599; payload é objeto. Índice parcial das pendentes
--   por next_attempt_at (reivindicação e notification_due_tenant_ids) e índices da lista do tenant.
-- * Tabelas novas NÃO herdam grants (ver 0002): GRANT, ENABLE + FORCE RLS e política explícitos.
--   Política só por tenant nas duas. carina_app: destino com SELECT, INSERT e DELETE, e UPDATE só
--   em name, events, enabled e secret_ciphertext (kind, url e emails não mudam depois de criados);
--   entrega com SELECT, INSERT e DELETE (expurgo de 30 dias), e UPDATE só nas colunas de estado
--   (o vínculo, o evento e o payload não mudam).
-- * notification_due_tenant_ids(): o job roda como carina_app (NOBYPASSRLS) e trata cada tenant
--   sob TenantContext; para saber QUAIS tenants têm entrega vencida precisa ler notification_delivery
--   de todos, o que a RLS proíbe. Mesmo desenho de 0011 (aop_tenant_ids): função SECURITY DEFINER do
--   carina_migrator que devolve só ids de tenants não suspensos com entrega pending vencida, e uma
--   política de SELECT que vale só quando current_user é carina_migrator e a sessão NÃO é. pg_temp
--   por último no search_path e tabelas qualificadas com public. tenant não tem FORCE (0002).
-- * notification_purge_old(cutoff): o expurgo de 30 dias vale para TODOS os tenants, inclusive os
--   suspensos e os que não têm pendente vencida (que o job nunca visita por
--   notification_due_tenant_ids). Mesmo endurecimento: SECURITY DEFINER do carina_migrator, política
--   de DELETE só para o migrator dentro da função (a de SELECT acima cobre o WHERE), devolve só a
--   contagem.

CREATE TABLE "notification_destination" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "tenant_id" UUID NOT NULL,
    "kind" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "url" TEXT,
    "secret_ciphertext" TEXT,
    "emails" TEXT[],
    "events" TEXT[] NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "notification_destination_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "notification_destination_kind_check" CHECK ("kind" IN ('webhook', 'email')),
    CONSTRAINT "notification_destination_name_check" CHECK (char_length("name") BETWEEN 1 AND 120),
    CONSTRAINT "notification_destination_shape_check" CHECK (
      CASE "kind"
        WHEN 'webhook' THEN "url" IS NOT NULL AND "secret_ciphertext" IS NOT NULL
                            AND "emails" IS NULL
        WHEN 'email' THEN "emails" IS NOT NULL AND "url" IS NULL AND "secret_ciphertext" IS NULL
      END
    ),
    CONSTRAINT "notification_destination_url_check"
      CHECK (char_length("url") <= 2048 AND "url" ~* '^https?://'),
    CONSTRAINT "notification_destination_emails_check" CHECK (
      array_ndims("emails") = 1
      AND array_lower("emails", 1) = 1
      AND cardinality("emails") BETWEEN 1 AND 5
      AND array_position("emails", NULL) IS NULL
    ),
    CONSTRAINT "notification_destination_events_check" CHECK (
      array_ndims("events") = 1
      AND array_lower("events", 1) = 1
      AND cardinality("events") BETWEEN 1 AND 3
      AND array_position("events", NULL) IS NULL
      AND "events" <@ ARRAY['monitor.alert', 'aop.finished', 'action.executed']::TEXT[]
      -- sem repetição (até 3 itens: compara os pares)
      AND "events"[1] IS DISTINCT FROM "events"[2]
      AND "events"[1] IS DISTINCT FROM "events"[3]
      AND ("events"[2] IS NULL OR "events"[2] IS DISTINCT FROM "events"[3])
    )
);

-- alvo da FK composta de notification_delivery
CREATE UNIQUE INDEX "notification_destination_tenant_id_id_key"
  ON "notification_destination"("tenant_id", "id");

CREATE INDEX "notification_destination_tenant_id_created_at_id_idx"
  ON "notification_destination"("tenant_id", "created_at" DESC, "id" DESC);

ALTER TABLE "notification_destination" ADD CONSTRAINT "notification_destination_tenant_id_fkey"
  FOREIGN KEY ("tenant_id") REFERENCES "tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "notification_delivery" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "tenant_id" UUID NOT NULL,
    "destination_id" UUID NOT NULL,
    "event_id" UUID NOT NULL,
    "event_type" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "next_attempt_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "last_error" TEXT,
    "last_status_code" INTEGER,
    "sent_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "notification_delivery_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "notification_delivery_event_type_check"
      CHECK ("event_type" IN ('monitor.alert', 'aop.finished', 'action.executed', 'ping')),
    CONSTRAINT "notification_delivery_payload_check" CHECK (jsonb_typeof("payload") = 'object'),
    CONSTRAINT "notification_delivery_status_check"
      CHECK ("status" IN ('pending', 'sent', 'failed')),
    CONSTRAINT "notification_delivery_attempts_check" CHECK ("attempts" >= 0),
    -- Espelha o DeliveryErrorCodeSchema de @carina/shared (NULL passa).
    CONSTRAINT "notification_delivery_last_error_check" CHECK ("last_error" IN (
      'timeout', 'network', 'http_4xx', 'http_5xx', 'blocked_address', 'smtp_error',
      'config_missing', 'destination_disabled', 'expired'
    )),
    CONSTRAINT "notification_delivery_last_status_code_check"
      CHECK ("last_status_code" BETWEEN 100 AND 599),
    CONSTRAINT "notification_delivery_outcome_check" CHECK (
      CASE "status"
        WHEN 'sent' THEN "sent_at" IS NOT NULL AND "last_error" IS NULL
        WHEN 'failed' THEN "sent_at" IS NULL AND "last_error" IS NOT NULL
        ELSE "sent_at" IS NULL
      END
    )
);

-- uma entrega por destino e evento (reentrega do stream não duplica)
CREATE UNIQUE INDEX "notification_delivery_once_key"
  ON "notification_delivery"("destination_id", "event_id");

-- pendentes por vencimento (reivindicação e notification_due_tenant_ids)
CREATE INDEX "notification_delivery_pending_next_attempt_at_idx"
  ON "notification_delivery"("next_attempt_at") WHERE "status" = 'pending';

-- lista do tenant, mais nova primeiro; expurgo por idade
CREATE INDEX "notification_delivery_tenant_id_created_at_id_idx"
  ON "notification_delivery"("tenant_id", "created_at" DESC, "id" DESC);

-- lista por destino e último ping
CREATE INDEX "notification_delivery_tenant_id_destination_id_created_at_i_idx"
  ON "notification_delivery"("tenant_id", "destination_id", "created_at" DESC, "id" DESC);

ALTER TABLE "notification_delivery" ADD CONSTRAINT "notification_delivery_tenant_id_destination_id_fkey"
  FOREIGN KEY ("tenant_id", "destination_id")
  REFERENCES "notification_destination"("tenant_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- ─── Grants e RLS ───────────────────────────────────────────────────────────
GRANT SELECT, INSERT, DELETE ON notification_destination TO carina_app;
GRANT UPDATE ("name", "events", "enabled", "secret_ciphertext") ON notification_destination
  TO carina_app;

ALTER TABLE notification_destination ENABLE ROW LEVEL SECURITY;
ALTER TABLE notification_destination FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_only ON notification_destination
  USING (tenant_id = app_tenant())
  WITH CHECK (tenant_id = app_tenant());

GRANT SELECT, INSERT, DELETE ON notification_delivery TO carina_app;
GRANT UPDATE ("status", "attempts", "next_attempt_at", "last_error", "last_status_code", "sent_at")
  ON notification_delivery TO carina_app;

ALTER TABLE notification_delivery ENABLE ROW LEVEL SECURITY;
ALTER TABLE notification_delivery FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_only ON notification_delivery
  USING (tenant_id = app_tenant())
  WITH CHECK (tenant_id = app_tenant());

-- ─── Tenants com entrega vencida ────────────────────────────────────────────
CREATE POLICY notification_due_scan ON notification_delivery FOR SELECT TO carina_migrator
  USING (current_user = 'carina_migrator' AND session_user <> 'carina_migrator');

CREATE FUNCTION notification_due_tenant_ids()
  RETURNS SETOF uuid
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = public, pg_temp
AS $$
  SELECT DISTINCT d.tenant_id
    FROM public.notification_delivery d
    JOIN public.tenant t ON t.id = d.tenant_id
   WHERE t.suspended_at IS NULL
     AND d.status = 'pending'
     AND d.next_attempt_at <= now()
$$;
ALTER FUNCTION notification_due_tenant_ids() OWNER TO carina_migrator;
REVOKE ALL ON FUNCTION notification_due_tenant_ids() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION notification_due_tenant_ids() TO carina_app;

-- ─── Expurgo global (> 30 dias, calculado pela aplicação) ───────────────────
CREATE POLICY notification_purge ON notification_delivery FOR DELETE TO carina_migrator
  USING (current_user = 'carina_migrator' AND session_user <> 'carina_migrator');

CREATE FUNCTION notification_purge_old(cutoff timestamptz)
  RETURNS bigint
  LANGUAGE sql VOLATILE SECURITY DEFINER
  SET search_path = public, pg_temp
AS $$
  WITH gone AS (
    DELETE FROM public.notification_delivery WHERE created_at < cutoff RETURNING 1
  )
  SELECT count(*) FROM gone
$$;
ALTER FUNCTION notification_purge_old(timestamptz) OWNER TO carina_migrator;
REVOKE ALL ON FUNCTION notification_purge_old(timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION notification_purge_old(timestamptz) TO carina_app;
