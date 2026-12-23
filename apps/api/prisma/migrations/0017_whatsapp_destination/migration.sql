-- 0017_whatsapp_destination — destino de notificação por WhatsApp (spec 2026-12-23-whatsapp §4).
--
-- * phone: um número E.164 por destino (o envio é por número: numa lista, a falha de um reenviaria a
--   mensagem para quem já recebeu). opt_in_at: quando o tenant declarou ter o opt-in de quem recebe,
--   exigido pela Meta. As duas só em kind = whatsapp, que não tem url, segredo nem emails.
-- * Os CHECKs de kind, shape e last_error (0012) são recriados com o tipo e os códigos novos; os
--   destinos e entregas já gravados continuam válidos (o ADD CONSTRAINT confere todas as linhas).
-- * Sem GRANT de UPDATE nas colunas novas: como url e emails, o número não muda depois de criado. O
--   SELECT/INSERT/DELETE e a RLS da tabela (0012) já as cobrem.

ALTER TABLE notification_destination
  ADD COLUMN "phone" TEXT,
  ADD COLUMN "opt_in_at" TIMESTAMPTZ(6);

ALTER TABLE notification_destination
  DROP CONSTRAINT "notification_destination_kind_check",
  DROP CONSTRAINT "notification_destination_shape_check",
  ADD CONSTRAINT "notification_destination_kind_check"
    CHECK ("kind" IN ('webhook', 'email', 'whatsapp')),
  ADD CONSTRAINT "notification_destination_shape_check" CHECK (
    CASE "kind"
      WHEN 'webhook' THEN "url" IS NOT NULL AND "secret_ciphertext" IS NOT NULL
                          AND "emails" IS NULL AND "phone" IS NULL AND "opt_in_at" IS NULL
      WHEN 'email' THEN "emails" IS NOT NULL AND "url" IS NULL AND "secret_ciphertext" IS NULL
                        AND "phone" IS NULL AND "opt_in_at" IS NULL
      WHEN 'whatsapp' THEN "phone" IS NOT NULL AND "opt_in_at" IS NOT NULL AND "url" IS NULL
                           AND "secret_ciphertext" IS NULL AND "emails" IS NULL
    END
  ),
  ADD CONSTRAINT "notification_destination_phone_check"
    CHECK ("phone" ~ '^\+[1-9][0-9]{7,14}$');

-- Espelha o DeliveryErrorCodeSchema de @carina/shared (NULL passa).
ALTER TABLE notification_delivery
  DROP CONSTRAINT "notification_delivery_last_error_check",
  ADD CONSTRAINT "notification_delivery_last_error_check" CHECK ("last_error" IN (
    'timeout', 'network', 'http_4xx', 'http_5xx', 'blocked_address', 'smtp_error',
    'config_missing', 'destination_disabled', 'expired', 'provider_auth', 'template_rejected',
    'recipient_rejected', 'daily_limit'
  ));
