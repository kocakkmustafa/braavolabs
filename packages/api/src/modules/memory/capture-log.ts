// These inputs may contain proposed text even when validation or consent
// fails. The tool audit must not become a second candidate store.
export function auditToolInput(name: string, input: unknown) {
  switch (name) {
    case "external_control":
    case "list_webhook_targets":
    case "store_memory":
    case "generate_brand_voice":
    case "generate_icp":
      return { redacted: true };
    default:
      return input;
  }
}
