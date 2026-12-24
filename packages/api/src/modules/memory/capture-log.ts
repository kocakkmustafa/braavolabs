// These inputs may contain proposed text even when validation or consent
// fails. The tool audit must not become a second candidate store.
export function auditToolInput(name: string, input: unknown) {
  switch (name) {
    case "external_control":
    case "list_webhook_targets":
    case "list_external_automations":
    case "store_memory":
    case "generate_brand_voice":
    case "generate_icp":
      return { redacted: true };
    case "computer_action": {
      // The text may be private: only the phone that is asked and the computer that acts get it (BIL-02).
      const { action, app } = (typeof input === "object" && input !== null ? input : {}) as { action?: unknown; app?: unknown };
      return { redacted: true, ...(typeof action === "string" ? { action: action.slice(0, 20) } : {}), ...(typeof app === "string" ? { app: app.slice(0, 200) } : {}) };
    }
    default:
      return input;
  }
}
