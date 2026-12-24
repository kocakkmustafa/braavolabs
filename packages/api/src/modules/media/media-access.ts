import type { Request } from "express";
import type { MediaProvider } from "@prisma/client";
import { AppError } from "../../middleware/error";
import { hasPersonalData, modelTextMaskingEnabled } from "../../lib/personal-data";
import { unsafeTemplateText } from "../templates/micro-app-manifest";

interface MediaTarget {
  provider: MediaProvider;
  model: string;
  voice?: string;
}

export interface MediaAuthority {
  tenantId: string;
  userId: string;
  applicationId: string;
  allowsModel(applicationId: string, target: Readonly<MediaTarget>): Promise<boolean>;
  // Trusted local screening only. Never forward or persist the input here.
  allowsInput(target: Readonly<MediaTarget>, text: string): Promise<boolean>;
}

// Only server middleware that independently authenticated the application
// and resolved its current policy may bind this request. No client fallback.
const bindings = new WeakMap<Request, { scope: MediaAuthority; consumed: boolean } | null>();
export function bindMediaAuthority(req: Request, authority: MediaAuthority): void {
  if (bindings.has(req)) {
    bindings.set(req, null);
    throw new AppError(403, "Conflicting media authority");
  }
  bindings.set(req, { scope: authority, consumed: false });
}

export async function requireMediaAccess(req: Request, target: MediaTarget, text: string) {
  const binding = bindings.get(req);
  const scope = binding && !binding.consumed ? binding.scope : null;
  if (binding) binding.consumed = true;
  try {
    if (scope && req.auth?.tenantId && req.auth.userId &&
        scope.tenantId === req.auth.tenantId && scope.userId === req.auth.userId &&
        typeof scope.applicationId === "string" && scope.applicationId.trim() &&
        text.trim() && !unsafeTemplateText(text) &&
        // EK1-06: with the masking switch on, also what a model would only get as a mark. A voice cannot speak a mark.
        !(modelTextMaskingEnabled() && hasPersonalData(text)) &&
        (!target.voice || !unsafeTemplateText(target.voice)) && !unsafeTemplateText(target.model) &&
        await scope.allowsModel(scope.applicationId, Object.freeze(target)) === true &&
        await scope.allowsInput(target, text) === true && bindings.get(req) === binding) return;
  } catch {
    // Do not expose policy diagnostics or private input.
  }
  throw new AppError(403, "Media access denied", undefined, "MEDIA_ACCESS_DENIED");
}
