import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

/** Segredo do webhook: `whsec_` + base64url de 32 bytes aleatórios (43 caracteres). */
export function generateWebhookSecret(): string {
  return `whsec_${randomBytes(32).toString("base64url")}`;
}

export interface SecretBox {
  seal(plain: string): string;
  open(sealed: string): string;
}

/** AES-256-GCM. Formato selado: `v1.<iv>.<tag>.<texto cifrado>`, tudo em base64url. */
export function createSecretBox(keyBase64: string): SecretBox {
  const key = Buffer.from(keyBase64, "base64");
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(keyBase64) || key.length !== 32)
    throw new Error("A chave de cifra precisa ter 32 bytes (base64)");
  return {
    seal(plain) {
      const iv = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", key, iv);
      const ct = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
      return ["v1", iv, cipher.getAuthTag(), ct]
        .map((p) => (typeof p === "string" ? p : p.toString("base64url")))
        .join(".");
    },
    open(sealed) {
      const parts = sealed.split(".");
      const [version, iv, tag, ct] = parts;
      if (parts.length !== 4 || version !== "v1" || !iv || !tag || ct === undefined) {
        throw new Error("Segredo selado em formato inválido");
      }
      const ivBytes = Buffer.from(iv, "base64url");
      const tagBytes = Buffer.from(tag, "base64url");
      if (ivBytes.length !== 12 || tagBytes.length !== 16) {
        throw new Error("Segredo selado em formato inválido");
      }
      const decipher = createDecipheriv("aes-256-gcm", key, ivBytes, { authTagLength: 16 });
      decipher.setAuthTag(tagBytes);
      return Buffer.concat([
        decipher.update(Buffer.from(ct, "base64url")),
        decipher.final(),
      ]).toString("utf8");
    },
  };
}
