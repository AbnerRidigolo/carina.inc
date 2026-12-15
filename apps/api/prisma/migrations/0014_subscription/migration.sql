-- 0014_subscription — mensalidade com franquia de créditos e excedente (spec 2026-12-01-mensalidade,
-- §4 e §7): plano e contrato no tenant, créditos por resolução, início da cobrança e a fatura
-- fechada de cada mês.
--
-- * tenant.plan: só os três planos do catálogo (PLAN_IDS de @carina/shared). Valores fora dele são
--   migrados para `essencial` (o seed passa o `demo` para `profissional`), e `enterprise` sem
--   contrato completo também (não haveria como cobrá-lo); a migração lista quantos de cada caso,
--   em separado (NOTICE). contract_fee_brl, contract_credits e contract_overage_brl: obrigatórios
--   quando o plano é enterprise (os outros planos leem o catálogo e ignoram as colunas), nunca
--   negativos.
-- * Teto de excedente, fail-closed: overage_cap_brl (0 a 1.000.000,00) e overage_uncapped. Sem teto
--   só com overage_uncapped = true (decisão explícita, por seed/SQL; quem lê o teto trata
--   uncapped como NULL); CHECK (overage_cap_brl IS NOT NULL OR overage_uncapped). O padrão depende
--   do plano, então não cabe num DEFAULT de coluna: o trigger tenant_default_cap (BEFORE INSERT OR
--   UPDATE OF plan) preenche o teto padrão quando ele vem NULL sem uncapped — essencial 990,00,
--   profissional 2990,00, enterprise a mensalidade do contrato (limitada a 1.000.000,00). Teto já
--   gravado não muda com a troca de plano. Zerar o teto (NULL) num UPDATE sem trocar o plano nem
--   ligar uncapped cai no CHECK. Os tenants existentes recebem o padrão do plano.
-- * usage_record.credits: o peso vigente no INSERT (a aplicação grava; CREDITS da billing). As
--   linhas antigas recebem o peso da tabela §4.2, só para relatório (nenhuma fatura antes de
--   billing_config.start_month). usage_record tem FORCE RLS (0002): sem tenant fixado o próprio
--   dono não enxerga nenhuma linha, e o UPDATE do backfill não mudaria nada. Por isso o FORCE sai
--   só durante o backfill e volta logo depois, na mesma migração.
-- * billing_config: uma linha (singleton), com start_month = mês (em America/Sao_Paulo) seguinte ao
--   da migração. BILLING_START_MONTH da env, se definida, tem precedência (aplicação). carina_app só
--   lê; RLS com FORCE e política de leitura aberta (não é dado de tenant; a guarda de 0002 exige
--   RLS em toda tabela).
-- * invoice: a fatura fechada, congelada (plano e preços usados, totais e linhas por tipo; o
--   preço do excedente com até 6 casas, como o SubscriptionPlanSchema, para congelar sem
--   arredondar). Única por (tenant_id, month): o fechamento é idempotente (INSERT ... ON CONFLICT
--   DO NOTHING). CHECKs:
--   mês YYYY-MM, plano do catálogo, valores não negativos, excedente coerente com os créditos e o
--   total igual à soma dos componentes (a fatura fecha). Tabela nova NÃO herda grants (ver 0002):
--   GRANT, ENABLE + FORCE RLS e política explícitos; carina_app só SELECT e INSERT — imutável por
--   permissão. FK para tenant com ON DELETE RESTRICT: fatura fechada impede apagar o tenant (a
--   cobrança emitida não some com ele; suspender é o caminho).
-- * billing_tenants_to_close(upto_month): o fechamento roda como carina_app (NOBYPASSRLS) e trata
--   cada tenant sob TenantContext; para saber QUAIS tenants fechar precisa ler tenant de todos, o
--   que a RLS proíbe. Mesmo desenho de 0011 (aop_tenant_ids): função SECURITY DEFINER do
--   carina_migrator que devolve só (tenant_id, created_at) dos tenants criados até o fim de
--   upto_month (São Paulo), inclusive os suspensos (a mensalidade continua devida). tenant não tem
--   FORCE (0002), então o dono lê sem política extra. pg_temp por último no search_path e tabela
--   qualificada com public.

-- ─── tenant: plano, contrato e teto ─────────────────────────────────────────
ALTER TABLE "tenant"
  ADD COLUMN "contract_fee_brl" DECIMAL(18,2),
  ADD COLUMN "contract_credits" INTEGER,
  ADD COLUMN "contract_overage_brl" DECIMAL(18,2),
  ADD COLUMN "overage_cap_brl" DECIMAL(18,2),
  ADD COLUMN "overage_uncapped" BOOLEAN NOT NULL DEFAULT false;

DO $$
DECLARE
  outside integer;
  enterprise integer;
BEGIN
  UPDATE "tenant" SET "plan" = 'essencial'
   WHERE "plan" NOT IN ('essencial', 'profissional', 'enterprise');
  GET DIAGNOSTICS outside = ROW_COUNT;
  -- ninguém tinha contrato antes desta migração
  UPDATE "tenant" SET "plan" = 'essencial' WHERE "plan" = 'enterprise';
  GET DIAGNOSTICS enterprise = ROW_COUNT;
  RAISE NOTICE '0014_subscription: % tenant(s) com plano fora do catálogo migrado(s) para essencial',
    outside;
  RAISE NOTICE '0014_subscription: % tenant(s) enterprise sem contrato migrado(s) para essencial',
    enterprise;
END
$$;

UPDATE "tenant" SET "overage_cap_brl" = CASE "plan"
  WHEN 'essencial' THEN 990.00
  WHEN 'profissional' THEN 2990.00
END;

ALTER TABLE "tenant"
  ADD CONSTRAINT "tenant_plan_check" CHECK ("plan" IN ('essencial', 'profissional', 'enterprise')),
  ADD CONSTRAINT "tenant_contract_check" CHECK (
    "plan" <> 'enterprise'
    OR ("contract_fee_brl" IS NOT NULL AND "contract_credits" IS NOT NULL
        AND "contract_overage_brl" IS NOT NULL)
  ),
  ADD CONSTRAINT "tenant_contract_fee_brl_check" CHECK ("contract_fee_brl" >= 0),
  ADD CONSTRAINT "tenant_contract_credits_check" CHECK ("contract_credits" >= 0),
  ADD CONSTRAINT "tenant_contract_overage_brl_check" CHECK ("contract_overage_brl" >= 0),
  ADD CONSTRAINT "tenant_overage_cap_brl_check"
    CHECK ("overage_cap_brl" BETWEEN 0 AND 1000000.00),
  ADD CONSTRAINT "tenant_overage_cap_required_check"
    CHECK ("overage_cap_brl" IS NOT NULL OR "overage_uncapped");

-- Teto padrão do plano quando vem NULL sem uncapped (espelha planTerms().defaultCapBrl).
CREATE FUNCTION tenant_default_cap()
  RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = public, pg_temp
AS $$
BEGIN
  IF NEW.overage_cap_brl IS NULL AND NOT NEW.overage_uncapped THEN
    NEW.overage_cap_brl := CASE NEW.plan
      WHEN 'essencial' THEN 990.00
      WHEN 'profissional' THEN 2990.00
      WHEN 'enterprise' THEN LEAST(NEW.contract_fee_brl, 1000000.00)
    END;
  END IF;
  RETURN NEW;
END
$$;
ALTER FUNCTION tenant_default_cap() OWNER TO carina_migrator;
REVOKE ALL ON FUNCTION tenant_default_cap() FROM PUBLIC;

CREATE TRIGGER tenant_default_cap
  BEFORE INSERT OR UPDATE OF "plan" ON "tenant"
  FOR EACH ROW EXECUTE FUNCTION tenant_default_cap();

-- ─── usage_record: créditos por resolução ───────────────────────────────────
ALTER TABLE "usage_record" ADD COLUMN "credits" INTEGER NOT NULL DEFAULT 0;

ALTER TABLE "usage_record" NO FORCE ROW LEVEL SECURITY;
UPDATE "usage_record" SET "credits" = CASE "work_type"
  WHEN 'query' THEN 1
  WHEN 'analysis' THEN 3
  WHEN 'multi_agent_analysis' THEN 6
  WHEN 'optimization' THEN 6
  WHEN 'evaluation' THEN 2
  WHEN 'backtest' THEN 3
  WHEN 'execution' THEN 20
  ELSE 0  -- data_query, data_ingestion
END;
ALTER TABLE "usage_record" FORCE ROW LEVEL SECURITY;

ALTER TABLE "usage_record" ADD CONSTRAINT "usage_record_credits_check" CHECK ("credits" >= 0);

-- ─── billing_config: início da cobrança ─────────────────────────────────────
CREATE TABLE "billing_config" (
    "singleton" BOOLEAN NOT NULL DEFAULT true,
    "start_month" TEXT NOT NULL,

    CONSTRAINT "billing_config_pkey" PRIMARY KEY ("singleton"),
    CONSTRAINT "billing_config_singleton_check" CHECK ("singleton"),
    CONSTRAINT "billing_config_start_month_check"
      CHECK ("start_month" ~ '^[0-9]{4}-(0[1-9]|1[0-2])$')
);

INSERT INTO "billing_config" ("start_month")
VALUES (to_char(
  date_trunc('month', now() AT TIME ZONE 'America/Sao_Paulo') + interval '1 month', 'YYYY-MM'));

GRANT SELECT ON billing_config TO carina_app;

ALTER TABLE billing_config ENABLE ROW LEVEL SECURITY;
ALTER TABLE billing_config FORCE ROW LEVEL SECURITY;
CREATE POLICY read_all ON billing_config FOR SELECT USING (true);

-- ─── invoice: fatura fechada ────────────────────────────────────────────────
CREATE TABLE "invoice" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "tenant_id" UUID NOT NULL,
    "month" TEXT NOT NULL,
    "plan" TEXT NOT NULL,
    "monthly_fee_brl" DECIMAL(18,2) NOT NULL,
    "included_credits" INTEGER NOT NULL,
    "overage_price_brl" DECIMAL(18,6) NOT NULL,
    "credits_used" INTEGER NOT NULL,
    "overage_credits" INTEGER NOT NULL,
    "overage_brl" DECIMAL(18,2) NOT NULL,
    "execution_fees_brl" DECIMAL(18,2) NOT NULL,
    "total_brl" DECIMAL(18,2) NOT NULL,
    "lines" JSONB NOT NULL,
    "closed_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "invoice_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "invoice_month_check" CHECK ("month" ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
    CONSTRAINT "invoice_plan_check" CHECK ("plan" IN ('essencial', 'profissional', 'enterprise')),
    CONSTRAINT "invoice_amounts_check" CHECK (
      "monthly_fee_brl" >= 0 AND "overage_price_brl" >= 0 AND "overage_brl" >= 0
      AND "execution_fees_brl" >= 0
    ),
    CONSTRAINT "invoice_credits_check" CHECK ("included_credits" >= 0 AND "credits_used" >= 0),
    CONSTRAINT "invoice_overage_credits_check"
      CHECK ("overage_credits" = GREATEST(0, "credits_used" - "included_credits")),
    CONSTRAINT "invoice_total_check"
      CHECK ("total_brl" = "monthly_fee_brl" + "overage_brl" + "execution_fees_brl"),
    CONSTRAINT "invoice_lines_check" CHECK (jsonb_typeof("lines") = 'array')
);

-- uma fatura por tenant e mês (fechamento idempotente); lista do tenant por mês
CREATE UNIQUE INDEX "invoice_tenant_id_month_key" ON "invoice"("tenant_id", "month");

ALTER TABLE "invoice" ADD CONSTRAINT "invoice_tenant_id_fkey"
  FOREIGN KEY ("tenant_id") REFERENCES "tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

GRANT SELECT, INSERT ON invoice TO carina_app;

ALTER TABLE invoice ENABLE ROW LEVEL SECURITY;
ALTER TABLE invoice FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_only ON invoice
  USING (tenant_id = app_tenant())
  WITH CHECK (tenant_id = app_tenant());

-- ─── Tenants a fechar ───────────────────────────────────────────────────────
CREATE FUNCTION billing_tenants_to_close(upto_month text)
  RETURNS TABLE (tenant_id uuid, created_at timestamptz)
  LANGUAGE plpgsql STABLE SECURITY DEFINER
  SET search_path = public, pg_temp
AS $$
BEGIN
  IF upto_month IS NULL OR upto_month !~ '^[0-9]{4}-(0[1-9]|1[0-2])$' THEN
    RAISE EXCEPTION 'upto_month precisa estar no formato YYYY-MM' USING ERRCODE = '22023';
  END IF;
  RETURN QUERY
    SELECT t.id, t.created_at
      FROM public.tenant t
     WHERE t.created_at < ((to_date(upto_month, 'YYYY-MM') + interval '1 month')::timestamp
                           AT TIME ZONE 'America/Sao_Paulo');
END
$$;
ALTER FUNCTION billing_tenants_to_close(text) OWNER TO carina_migrator;
REVOKE ALL ON FUNCTION billing_tenants_to_close(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION billing_tenants_to_close(text) TO carina_app;
