/**
 * Shared set-up for the `jira-manager*.test.ts` files: the connection fixture, credential store stub and auth header helper.
 */
import { type JiraConnection } from "../../electron/backend/jira/jira-manager.js";
import type { CredentialStore } from "../../electron/backend/shared/credential-store.js";

export const dc: JiraConnection = {
  id: "jira-a",
  profileId: "default",
  label: "DC",
  enabled: true,
  deployment: "data-center",
  webUrl: "https://jira.example.com",
  apiBaseUrl: "https://jira.example.com/jira",
  auth: { kind: "dc-pat", secretRef: "jira:jira-a:pat" },
  accountPurpose: "personal",
};
export const credentials = { getSecret: () => "secret-pat" } as unknown as CredentialStore;
