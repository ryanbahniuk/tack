export const APPROVAL_ELICITATION_TIMEOUT_MS = 24 * 60 * 60 * 1000;

export function approvalForm(message: string) {
  return { message, requestedSchema: { type: "object" as const, properties: {} } };
}
