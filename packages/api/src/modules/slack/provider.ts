import { createHash, createCipheriv, createDecipheriv, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { z } from "zod";

export const installationContext = (app: string, tenantId: string, teamId: string) =>
  createHash("sha256").update(JSON.stringify([app, tenantId, teamId])).digest("hex");

export const scopes = ["app_mentions:read", "im:history", "chat:write"];
export const nonce = () => randomBytes(32).toString("hex");

export interface Settings {
  client: string;
  secret: string;
  signing: string;
  app: string;
  key: Buffer;
  callback: string;
}

// Bind every ciphertext to its purpose and installation. Never serialize the
// upstream response or throw an error containing Slack's response body.
export function seal(key: Buffer, context: string, value: string) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(context));
  const data = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), data]).toString("base64");
}

export function open(key: Buffer, context: string, value: string) {
  const data = Buffer.from(value, "base64");
  const cipher = createDecipheriv("aes-256-gcm", key, data.subarray(0, 12));
  cipher.setAAD(Buffer.from(context));
  cipher.setAuthTag(data.subarray(12, 28));
  return Buffer.concat([cipher.update(data.subarray(28)), cipher.final()]).toString();
}

export function signed(secret: string, timestamp: string, signature: string, raw: Buffer) {
  if (!/^\d{10}$/.test(timestamp) || Math.abs(Date.now() / 1000 - Number(timestamp)) > 300 ||
      !/^v0=[a-f0-9]{64}$/.test(signature)) return false;
  const mac = createHmac("sha256", secret).update("v0:" + timestamp + ":").update(raw).digest("hex");
  return timingSafeEqual(Buffer.from(signature), Buffer.from("v0=" + mac));
}

const grant = z.object({
  ok: z.literal(true), app_id: z.string(), token_type: z.literal("bot"),
  access_token: z.string().min(1), bot_user_id: z.string().regex(/^U[A-Z0-9]+$/),
  team: z.object({ id: z.string().regex(/^T[A-Z0-9]+$/), name: z.string().min(1).max(255) }),
  is_enterprise_install: z.literal(false), scope: z.string(),
  refresh_token: z.never().optional(), expires_in: z.never().optional(),
  authed_user: z.object({ access_token: z.never().optional() }).optional(),
});

export function provider(config: Settings, request = fetch) {
  async function call(method: string, authorization: string, body: URLSearchParams) {
    const response = await request("https://slack.com/api/" + method, {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(8000),
      headers: { authorization }, body,
    });
    if (!response.ok) throw new Error("Slack unavailable");
    return response.json();
  }
  return {
    async exchange(code: string) {
      const auth = Buffer.from(config.client + ":" + config.secret).toString("base64");
      const result = grant.parse(await call("oauth.v2.access", "Basic " + auth,
        new URLSearchParams({ code, redirect_uri: config.callback })));
      const granted = result.scope.split(",");
      if (result.app_id !== config.app || granted.length !== scopes.length ||
          !scopes.every(s => granted.includes(s))) throw new Error("Unexpected Slack grant");
      return result;
    },
    async revoke(token: string) {
      const result = z.object({ ok: z.boolean(), revoked: z.boolean().optional(), error: z.string().optional() })
        .parse(await call("auth.revoke", "Bearer " + token, new URLSearchParams()));
      return (result.ok === true && result.revoked === true) ||
        (result.ok === false && result.error === "token_revoked");
    },
  };
}
