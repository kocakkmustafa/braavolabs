/**
 * SOH-03: the same chats on the web (docs/shared-chats.md). Same switch as the API (`SHARED_CHATS`, only the literal `true`), OFF by
 * default; the web server needs the same value. OFF: `/chats` answers 404, the page of a run is unchanged and nothing is requested.
 * Read on the server per request.
 */
export const sharedChatsEnabled = (env: Record<string, string | undefined> = process.env): boolean => env.SHARED_CHATS === "true";
