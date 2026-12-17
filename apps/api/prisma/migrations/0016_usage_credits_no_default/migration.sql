-- 0016_usage_credits_no_default — tira o DEFAULT 0 de usage_record.credits (spec
-- 2026-12-01-mensalidade §4.2).
--
-- O DEFAULT só existia para o ADD COLUMN NOT NULL da 0014 e o backfill pelos pesos que veio logo
-- depois. Mantido, um INSERT que esquecesse `credits` gravaria uma resolução de graça (0 crédito)
-- sem erro. Sem ele, o INSERT sem `credits` falha (23502, NOT NULL). Quem grava é só a aplicação
-- (`BillingService.record`, com o peso de CREDITS). Só metadado do catálogo: não reescreve a
-- tabela nem trava as linhas além do instante do ALTER.
ALTER TABLE "usage_record" ALTER COLUMN "credits" DROP DEFAULT;
