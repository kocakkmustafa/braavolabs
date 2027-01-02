/**
 * BRA-UX-API-05 — iş sohbeti: `GET/POST /runs/:id/chat`.
 *
 * Model: JobMessage (tenantId, runId, role USER|ASSISTANT|SYSTEM, content, authorUserId, createdAt). Yalnız kullanıcının
 * kendi yazdığı ve asistanın ürettiği metin saklanır; ekran/UI olayı/faaliyet izi YOK.
 * POST: kullanıcı mesajını kaydeder ve koşu canlıysa MEVCUT steer kanalına (SteeringMessage STEER) iletir — ajan döngüsü
 * bir sonraki turun başında tüketir (agent/claude.ts drainSteeringText). Sohbet ASLA araç/para/dış eylem tetiklemez:
 * ajanın eylemleri kendi mevcut onay/maliyet/kota kapılarından geçer; bu uç onay atlamaz, yeni LLM çağrısı açmaz.
 * Yetki (KASITLI, /steer ile aynı): yalnız router düzeyi authMiddleware; MEMBER yazabilir, aynı kiracının herkesi okur. rbac.ts'e yeni eylem yok.
 * GET en yeni mesaj başta döner (createdAt desc, id desc); istemci görüntülerken ters çevirir.
 * `queued`: mesaj steer kuyruğuna girdi (PENDING/RUNNING/PAUSED/WAITING_APPROVAL). PAUSED/WAITING_APPROVAL'da ajan çalışana dek
 * tüketilmez — "iletildi/okundu" DEĞİL. Bitmiş koşuda queued:false. Durum, yazım transaction'ı İÇİNDE yeniden okunur
 * ve koşu satırının kilidi kayıt tamamlanana kadar tutulur.
 * Asistan yanıtı üretimi bu işte YOK (ENGEL/KARAR): ajan döngüsü yanıtlarını sohbete yazmaz; ayrı iş.
 */
import { lockRunForSteering, refuseDuringSignedStep } from "./steering";
import { createHash } from "node:crypto";
import { z } from "zod";
import { AppError } from "../../middleware/error";
import { afterCursorWhere, decodeCursor, encodeCursor, LIST_ORDER, parseLimit } from "./list-cursor";

export const CHAT_DEFAULT_LIMIT = 50;
export const CHAT_MAX_LIMIT = 100;
export const CHAT_MAX_CONTENT = 4000;
/** Run başına saklanan en fazla mesaj (retention). Aşılırsa 409 chat_limit. */
export const CHAT_MAX_MESSAGES_PER_RUN = 500;
/** Bu koşunun tüketilmemiş STEER kuyruğu tavanı (agent turu başına enjekte edilen yığın sınırlı kalsın). Kaynak ayrımı yok → /steer mesajları da sayılır. */
export const CHAT_MAX_PENDING_STEER = 20;
export const CHAT_MAX_PENDING_STEER_CHARS = 20_000;
export const CHAT_RATE_LIMIT = {
  windowMs: 60_000,
  maxRequests: 30,
  keyPrefix: "rl:run:chat",
  // tenantId:userId — tek üye tüm kiracının sohbetini kilitlemesin.
  identify: (req: { auth?: { tenantId: string; userId: string } }) => (req.auth ? `${req.auth.tenantId}:${req.auth.userId}` : undefined),
} as const;
export { STEERABLE_STATUSES } from "./steering";

const contentSchema = z.object({ content: z.string().trim().min(1).max(CHAT_MAX_CONTENT) }).strict();
/** `clientId`: made by the writer, one per message it wrote. The same message sent again carries the same one. */
export const chatBodySchema = contentSchema.extend({ clientId: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/).optional() });

/**
 * SOH-03, several places write into one chat: the row id of a message comes from its `clientId`, so the same message sent
 * again (its answer was lost, a second tab, a double press) finds the row it already has. Bound to workspace, run and
 * person: nobody meets somebody else's message with a guessed id. Needs no column of its own.
 */
export function chatMessageId(scope: { tenantId: string; runId: string; userId: string; clientId: string }): string {
  return `cm_${createHash("sha256").update(JSON.stringify([scope.tenantId, scope.runId, scope.userId, scope.clientId])).digest("hex").slice(0, 40)}`;
}

/**
 * Ham sır/anahtar süzgeci: eşleşirse mesaj REDDEDİLİR (sessizce maskelemek anlamı bozar, sır yine de DB'ye girmesin).
 * Repoda yeniden kullanılabilir bir içerik-redact yardımcısı yok (lib/sentry yalnız olay yükü süzer) → kalıplar burada.
 * Hata yanıtı ve loglar içeriği YANKILAMAZ (sabit mesaj).
 */
const JWT = /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/;
const PEM = /-----BEGIN [A-Z ]*PRIVATE KEY-----/;
const URL_LOGIN = /\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@]+:[^\s@/]+@/i; // URL içi kimlik (postgres://u:pass@h)
/** Only for texts with a limit, as here. lib/export-mask.ts has its own form of these for long ones. */
export const LONG_TEXT_UNSAFE: readonly RegExp[] = [JWT, PEM, URL_LOGIN];
export const SECRET_PATTERNS: readonly RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{16,}/,                                   // OpenAI/Anthropic tarzı
  /\bsk_(?:live|test)_[A-Za-z0-9]{8,}/,                        // Stripe
  /\b(?:rk|pk)_(?:live|test)_[A-Za-z0-9]{8,}/,
  /\bwhsec_[A-Za-z0-9]{8,}/,                                   // Stripe webhook
  /\bglpat-[A-Za-z0-9_-]{10,}/,                                // GitLab
  /\bnpm_[A-Za-z0-9]{20,}/,                                    // npm
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}/,                // GitHub
  /\bgithub_pat_[A-Za-z0-9_]{20,}/,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/,                            // Slack
  /\bAKIA[0-9A-Z]{16}\b/,                                      // AWS
  /\bAIza[0-9A-Za-z_-]{30,}/,                                  // Google
  JWT,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/i,                       // Authorization başlığı
  PEM,
  URL_LOGIN,
  // key=val / "key": "val". `\b` `_`'yi kelime sayar → DB_PASSWORD/client_secret kaçardı; bu yüzden öne sınırlı önek
  // (en çok 40 karakter, iç içe nicelik yok → ReDoS'suz; girdi zaten 4000 karakterle sınırlı). BİLİNEN YANLIŞ POZİTİF:
  // `const token = getTokenFromRequest(req)` gibi kod satırları bloklanabilir; 400 mesajı açık, kullanıcı değeri çıkarıp tekrar gönderir.
  /(?<![A-Za-z0-9])["']?[A-Za-z0-9_-]{0,40}(?:api[_-]?key|secret|token|password|passwd)[A-Za-z0-9_-]{0,20}["']?\s*[:=]\s*["']?[^\s"',}]{8,}/i,
];
export function containsRawSecret(text: string): boolean {
  return SECRET_PATTERNS.some((re) => re.test(text));
}

export interface ChatMessageDto { id: string; role: "USER" | "ASSISTANT" | "SYSTEM"; content: string; createdAt: string; mine: boolean; revision: number }
export interface ChatPage { messages: ChatMessageDto[]; nextCursor: string | null }

/** authorUserId yanıta GİRMEZ (kimlik sızıntısı yok); yalnız `mine`. */
export function toChatDto(m: { id: string; role: "USER" | "ASSISTANT" | "SYSTEM"; content: string; createdAt: Date; authorUserId: string | null; revision: bigint; editedContent: string | null }, userId: string): ChatMessageDto {
  return { id: m.id, role: m.role, content: m.editedContent ?? m.content, revision: Number(m.revision), createdAt: m.createdAt.toISOString(), mine: m.role === "USER" && m.authorUserId === userId };
}

/* eslint-disable @typescript-eslint/no-explicit-any */
export async function loadChat(db: any, input: { tenantId: string; userId: string; runId: string; limitRaw: unknown; cursorRaw: unknown }): Promise<ChatPage> {
  const limit = parseLimit(input.limitRaw, CHAT_DEFAULT_LIMIT, CHAT_MAX_LIMIT);
  if (limit === null) throw new AppError(400, `Invalid limit. Use an integer between 1 and ${CHAT_MAX_LIMIT}.`);
  const cursor = input.cursorRaw === undefined ? undefined : decodeCursor(input.cursorRaw);
  if (cursor === null) throw new AppError(400, "Invalid cursor.");
  const { tenantId, runId } = input;
  const run = await db.run.findFirst({ where: { id: runId, pipeline: { company: { tenantId } } }, select: { id: true } });
  if (!run) throw new AppError(404, "Run not found");
  const rows = await db.jobMessage.findMany({
    where: { AND: [{ tenantId, runId: run.id }, ...(cursor ? [afterCursorWhere(cursor)] : [])] },
    orderBy: LIST_ORDER,
    take: limit + 1,
    select: { id: true, role: true, content: true, createdAt: true, authorUserId: true, revision: true, editedContent: true },
  });
  const page = rows.slice(0, limit);
  return {
    messages: page.map((m: any) => toChatDto(m, input.userId)),
    nextCursor: rows.length > limit ? encodeCursor(page[page.length - 1]) : null,
  };
}

export async function postChat(db: any, input: { tenantId: string; userId: string; runId: string; body: unknown }): Promise<{ message: ChatMessageDto; queued: boolean; duplicate?: true }> {
  const parsed = chatBodySchema.safeParse(input.body);
  if (!parsed.success) throw new AppError(400, `content is required (1-${CHAT_MAX_CONTENT} characters), with an optional clientId and no other fields.`);
  const { content, clientId } = parsed.data;
  if (containsRawSecret(content)) throw new AppError(400, "Message looks like it contains a secret or API key. Remove it and send again.");
  const { tenantId, userId } = input;

  return db.$transaction(async (tx: any) => {
    const run = await lockRunForSteering(tx, tenantId, input.runId);
    const id = clientId ? chatMessageId({ tenantId, runId: run.id, userId, clientId }) : undefined;
    if (id) {
      // Under the lock of the run, so of two requests at once the second finds the row of the first. Before every limit: a
      // message that is already there is never refused. Compared with the words as sent, not with a later edit.
      const before = await tx.jobMessage.findFirst({ where: { id, tenantId, runId: run.id, authorUserId: userId } });
      if (before && before.content !== content) throw new AppError(409, "This clientId was already used for another message.", undefined, "chat_client_id_used");
      if (before) {
        const sent = await tx.activityLog.findFirst({
          where: { tenantId, action: "run.chat.send", resourceId: run.id, details: { path: ["messageId"], equals: id } }, select: { details: true },
        });
        return { message: toChatDto(before, userId), queued: (sent?.details as { queued?: unknown } | null | undefined)?.queued === true, duplicate: true as const };
      }
    }
    const count = await tx.jobMessage.count({ where: { tenantId, runId: run.id } });
    if (count >= CHAT_MAX_MESSAGES_PER_RUN) throw new AppError(409, "Chat message limit reached for this job.", undefined, "chat_limit");
    const queued = run.steerable;
    if (queued) {
      await refuseDuringSignedStep(tx, tenantId, run.id);
      const pending: Array<{ content: string }> = await tx.steeringMessage.findMany({
        where: { runId: run.id, kind: "STEER", consumedAt: null },
        select: { content: true },
        take: CHAT_MAX_PENDING_STEER + 1,
      });
      const chars = pending.reduce((n, m) => n + m.content.length, 0) + content.length;
      if (pending.length >= CHAT_MAX_PENDING_STEER || chars > CHAT_MAX_PENDING_STEER_CHARS) {
        throw new AppError(409, "Too many messages are waiting for the agent. Wait for it to pick them up.", undefined, "chat_backlog");
      }
    }
    const created = await tx.jobMessage.create({
      data: { ...(id ? { id } : {}), tenantId, runId: run.id, role: "USER", content, authorUserId: userId },
    });
    if (queued) {
      await tx.steeringMessage.create({ data: { runId: run.id, kind: "STEER", content, targetAgentId: null, createdBy: userId } });
    }
    await tx.activityLog.create({
      data: { tenantId, actor: userId, action: "run.chat.send", resource: "run", resourceId: run.id, details: { messageId: created.id, queued } },
    });
    return { message: toChatDto(created, userId), queued };
  });
}

const editSchema = contentSchema.extend({ revision: z.number().int().positive().max(Number.MAX_SAFE_INTEGER - 1) });

// Transcript only. Keep the original for steering/reply correlation (chat-reply.ts).
// An edit neither replays instructions nor changes what the agent received.
export async function editChat(
  tenantTx: typeof import("../../lib/db").tenantTx,
  input: { tenantId: string; userId: string; runId: string; messageId: string; body: unknown },
) {
  const parsed = editSchema.safeParse(input.body);
  if (!parsed.success || containsRawSecret(parsed.data.content) || parsed.data.content.includes("\0")) {
    throw new AppError(400, "Invalid chat edit. Supply a revision and non-sensitive text.");
  }
  const { tenantId, userId, runId, messageId } = input;
  const { revision, content } = parsed.data;
  const scope = {
    tenantId, runId, id: messageId, role: "USER" as const, authorUserId: userId,
    author: { tenantId }, run: { pipeline: { company: { tenantId } } },
  };
  return tenantTx(async (tx) => {
    const result = await tx.jobMessage.updateMany({
      where: { ...scope, revision: BigInt(revision) },
      data: { editedContent: content, revision: { increment: 1 } },
    });
    if (!result.count) {
      const own = await tx.jobMessage.findFirst({ where: scope, select: { id: true } });
      if (!own) throw new AppError(404, "Message not found");
      throw new AppError(409, "Message changed. Reload before editing again.", undefined, "chat_conflict");
    }
    const next = revision + 1;
    await tx.activityLog.create({
      data: { tenantId, actor: userId, action: "run.chat.edit", resource: "run", resourceId: runId, details: { messageId, revision: next } },
    });
    return { messageId, revision: next };
  });
}
