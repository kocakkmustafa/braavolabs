/**
 * SOH-03: the chat of the person's own computer, read from another place (the web). Switch SHARED_CHATS, default OFF.
 *
 * The computer does not repeat what a person wrote to it, so each place knew only its own words. The relay still holds them
 * in the command queue of the session (at most 250, one hour after the newest): this reads them back, redacted as they were
 * queued, for the one person who owns the session. Nothing is stored for it and nothing in the contract changes.
 * Rule for two places that write: docs/shared-chats.md.
 */
import { relayCommandReceiptsEnabled, type ControlCommandMessage } from "./protocol";

export const sharedChatsEnabled = (): boolean => process.env.SHARED_CHATS === "true";

export interface WrittenMessage { seq: number; at: string; text: string; commandId?: string }

/** Only what a person wrote: a Stop and an answer to an approval are no messages. */
export function writtenMessages(commands: readonly ControlCommandMessage[]): WrittenMessage[] {
  return commands.flatMap(cmd => cmd.type === "steer" && typeof cmd.message === "string"
    ? [{ seq: cmd.seq, at: cmd.ts, text: cmd.message, ...(cmd.commandId ? { commandId: cmd.commandId } : {}) }] : []);
}

/** `canWrite`: without receipts a second writer could not tell a refused message from a taken one, so it only reads. */
export const sharedChat = (commands: readonly ControlCommandMessage[]) =>
  ({ messages: writtenMessages(commands), canWrite: relayCommandReceiptsEnabled() });
