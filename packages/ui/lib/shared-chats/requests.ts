import { apiFetch } from "../api";
import type { RelayEvent, Written } from "./computer";
import type { RunMessage, RunPage } from "./run";

const session = (id: string) => `/relay/sessions/${encodeURIComponent(id)}`;
const chat = (runId: string) => `/runs/${encodeURIComponent(runId)}/chat`;
const post = (token: string, body: object) => ({ method: "POST", token, timeoutMs: 20_000, body: JSON.stringify(body) });
const read = (token: string, signal?: AbortSignal) => ({ token, signal, timeoutMs: 20_000, cache: "no-store" as const });

export const chatRequests = {
  sessions: (token: string, signal?: AbortSignal) => apiFetch<unknown>("/relay/sessions", read(token, signal)),
  events: (token: string, id: string, after: number, signal?: AbortSignal) =>
    apiFetch<{ events: RelayEvent[]; lastSeq: number; ended: boolean }>(`${session(id)}/events/poll?after=${after}&include=turn,command-receipt`, read(token, signal)),
  written: (token: string, id: string, signal?: AbortSignal) =>
    apiFetch<{ messages: Written[]; canWrite: boolean }>(`${session(id)}/messages`, read(token, signal)),
  say: (token: string, id: string, message: string, commandId: string) =>
    apiFetch<{ success: boolean; commandId?: string; duplicate?: boolean }>(`${session(id)}/commands`, post(token, { type: "steer", message, commandId })),
  stop: (token: string, id: string, commandId: string) => apiFetch<unknown>(`${session(id)}/commands`, post(token, { type: "kill", commandId })),

  runPage: (token: string, runId: string, cursor?: string, signal?: AbortSignal) =>
    apiFetch<RunPage>(`${chat(runId)}${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ""}`, read(token, signal)),
  runSay: (token: string, runId: string, content: string, clientId: string) =>
    apiFetch<{ message: RunMessage; queued: boolean; duplicate?: boolean }>(chat(runId), post(token, { content, clientId })),
  runEdit: (token: string, runId: string, message: RunMessage, content: string) =>
    apiFetch<{ messageId: string; revision: number }>(`${chat(runId)}/${encodeURIComponent(message.id)}`, { ...post(token, { content, revision: message.revision }), method: "PATCH" }),
};
