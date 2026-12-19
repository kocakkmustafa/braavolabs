import type Redis from "ioredis";
import { createHash } from "node:crypto";
import { tenantTx } from "../../lib/db";
import { runWithoutTenant, runWithTenant } from "../../lib/tenant-context";
import { signed, type Settings } from "./provider";
import type { Request, Response } from "express";

export async function receive(config: Settings, req: Request, res: Response, cache: Pick<Redis, "set">) {
  if (!Buffer.isBuffer(req.body) || !signed(config.signing, req.get("x-slack-request-timestamp") ?? "",
      req.get("x-slack-signature") ?? "", req.body)) return res.sendStatus(401);
  const body = JSON.parse(req.body.toString());
  if (body?.type === "url_verification" && typeof body.challenge === "string") {
    return res.json({ challenge: body.challenge });
  }
  const { team_id: teamId, event, event_id: eventId, event_time: time } = body;
  if (body.type !== "event_callback" || body.api_app_id !== config.app ||
      typeof teamId !== "string" || !/^T[A-Z0-9]+$/.test(teamId) ||
      typeof eventId !== "string" || !/^Ev[A-Za-z0-9]+$/.test(eventId) ||
      !Number.isSafeInteger(time) || time > Math.ceil(Date.now() / 1000) ||
      body.is_ext_shared_channel || !event || (event.team && event.team !== teamId) ||
      (body.context_team_id && body.context_team_id !== teamId)) return res.sendStatus(204);

  const lifecycle = event.type === "app_uninstalled" || event.type === "tokens_revoked";
  const route = await runWithoutTenant("Slack signed team lookup", () => tenantTx(async tx => {
    if (lifecycle) {
      // Serialize against a grant not yet committed. If the event wins,
      // fence any code exchange still in flight for this team.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${teamId}, 53))`;
      await cache.set("slack:revoked:" + teamId, "1", "EX", 300);
    }
    return tx.slackInstallation.findUnique({ where: { teamId }, select: { tenantId: true, id: true } });
  }));
  if (!route) return res.sendStatus(204);
  const { tenantId, id } = route;
  await runWithTenant(tenantId, () => tenantTx(async tx => {
    const [row] = await tx.$queryRaw<Array<{ bot_user_id: string; revoking: boolean }>>`
      SELECT bot_user_id, revoking FROM slack_installations
      WHERE tenant_id = ${tenantId} AND id = ${id} AND app_id = ${config.app}
        AND team_id = ${teamId} AND created_at < to_timestamp(${time + (lifecycle ? 1 : 0)}) FOR UPDATE`;
    if (!row) return;
    const uninstall = event.type === "app_uninstalled" ||
      (event.type === "tokens_revoked" && Array.isArray(event.tokens?.bot) && event.tokens.bot.includes(row.bot_user_id));
    const mention = event.type === "app_mention";
    if (!uninstall) {
      if (row.revoking || (!mention && !(event.type === "message" && event.channel_type === "im")) ||
          event.subtype || event.bot_id || event.user === row.bot_user_id ||
          typeof event.user !== "string" || !/^U[A-Z0-9]+$/.test(event.user) ||
          !Array.isArray(body.authorizations) || body.authorizations.length !== 1) return;
      const auth = body.authorizations[0];
      if (auth?.team_id !== teamId || auth.user_id !== row.bot_user_id || auth.is_bot !== true) return;
    }
    // Metadata-only receipt. No message content, reply capability or task dispatch.
    const receipt = createHash("sha256").update(JSON.stringify([tenantId, id, eventId])).digest("hex");
    await tx.activityLog.createMany({ data: [{
      id: receipt, tenantId, actor: "system", resource: "slack", resourceId: id,
      action: uninstall ? "slack.revoked" : mention ? "slack.mention" : "slack.dm",
    }], skipDuplicates: true });
    if (uninstall) await tx.slackInstallation.deleteMany({ where: { tenantId, id } });
  }));
  return res.sendStatus(204);
}
