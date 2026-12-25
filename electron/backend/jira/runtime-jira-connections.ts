/* eslint-disable @typescript-eslint/no-explicit-any -- state-store mutations follow the runtime's existing typed-draft boundary. */
import { type JiraConnection } from "./jira-manager.js";
import type { getLogger } from "../logger.js";
import { JIRA_SIGN_IN_CODES } from "../../shared/jira-error-codes.js";
import {
  normalizeJiraAgentAttachmentLimits,
  type JiraAgentAttachmentLimits,
} from "../../shared/jira-agent-attachments.js";
import { normalizeJiraCommentAttribution, type JiraCommentAttribution } from "../../shared/jira-comment-attribution.js";
import { jiraErrorFields } from "./jira-request-error.js";
import { jiraFailureLog } from "./jira-failure-log.js";
import { cloudSiteOrigin, JiraRequestError } from "./jira-manager.js";
import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createSecureContext } from "node:tls";
import { jiraVerifyConnectionDtoSchema } from "../ipc-schemas.js";
import type { createJiraWorkspaceViews } from "./runtime-jira-workspace-views.js";

export interface JiraConnectionHandlersDeps extends Pick<
  ReturnType<typeof createJiraWorkspaceViews>,
  | "authModeFor"
  | "connections"
  | "get"
  | "getViewerProfileId"
  | "makeWorkspaceViewsState"
  | "viewStateKey"
  | "viewSyncStates"
> {
  ctx: any;
  log: ReturnType<typeof getLogger>;
  manager: any;
}

export function createJiraConnectionHandlers(deps: JiraConnectionHandlersDeps) {
  const {
    ctx,
    log,
    manager,
    authModeFor,
    connections,
    get,
    getViewerProfileId,
    makeWorkspaceViewsState,
    viewStateKey,
    viewSyncStates,
  } = deps;
  const logVerification = (
    level: "info" | "warn",
    event: string,
    {
      windowId,
      ...rest
    }: {
      requestId: string;
      operation: "draft-test" | "save" | "saved-verify";
      connectionId: string;
      profileId: string;
      authMode: string;
      stage: string;
      source?: "candidate" | "persisted";
      windowId?: string;
      outcome?: string;
      code?: string;
      statusCode?: number;
      gatewayKeyPresent?: boolean;
      clientCertificatePresent?: boolean;
      certificatePasswordPresent?: boolean;
      identityPresent?: boolean;
      persistedConnectionFound?: boolean;
      persistedAuthModeMatchesCandidate?: boolean;
      persistedKeyMatchesCandidate?: boolean;
      persistedPasswordMatchesCandidate?: boolean;
      persistedCertificatePathMatchesCandidate?: boolean;
      persistedHeaderMatchesCandidate?: boolean;
      persistedApiBaseUrlMatchesCandidate?: boolean;
    },
  ) =>
    log[level](event, {
      ...rest,
      ...(windowId ? { window: createHash("sha256").update(windowId).digest("hex").slice(0, 8) } : {}),
      routeFamily: "jira-rest-api",
      endpoint:
        rest.authMode === "cloud-api-token"
          ? "/rest/api/3/myself"
          : rest.authMode === "apim"
            ? "/rest/api/latest/myself"
            : "/rest/api/2/myself",
      method: "GET",
      resource: "myself",
    });
  return {
    async jiraSaveConnection(
      input: {
        id?: string;
        label: string;
        deployment: "data-center" | "cloud";
        webUrl: string;
        apiBaseUrl: string;
        email?: string;
        apiToken?: string;
        pat?: string;
        authMode?: "pat" | "apim";
        subscriptionKey?: string;
        subscriptionHeaderName?: string;
        clientCertificatePath?: string;
        clientCertificatePassword?: string;
        clearClientCertificatePassword?: boolean;
        profileId?: string;
        accountPurpose?: "personal" | "technical";
      },
      windowId: string,
    ) {
      const profileId = getViewerProfileId(windowId);
      if (input.profileId && input.profileId !== profileId)
        throw new Error("Jira connection profile does not match this window.");
      const existing = input.id ? connections().find((item) => item.id === input.id) : undefined;
      if (input.id && !existing) throw new Error("Jira connection was not found.");
      if (existing && existing.profileId !== profileId) throw new Error("Jira connection belongs to another profile.");
      if (input.deployment === "cloud") {
        const webUrl = cloudSiteOrigin(input.webUrl);
        const email = input.email?.trim();
        if (!email) throw new Error("Enter the email address of the Atlassian account.");
        if (!ctx.credentialStore.isEncryptionAvailable())
          throw new Error("Secure credential storage is unavailable; Jira connection was not saved.");
        const id = existing?.id || `jira-${randomUUID()}`;
        const secretRef = `jira:${id}:api-token`;
        const verificationSecretRef = `jira:${id}:verify:${randomUUID()}`;
        const savedToken =
          existing?.auth.kind === "cloud-api-token" && existing.auth.secretRef && existing.webUrl === webUrl
            ? ctx.credentialStore.getSecret(existing.auth.secretRef)
            : "";
        const token = input.apiToken?.trim() || savedToken;
        if (!token)
          throw new Error(
            existing?.auth.kind === "cloud-api-token" && existing.webUrl !== webUrl
              ? "Enter the API token again: the saved token is not sent to a different Jira site."
              : "Enter a Jira Cloud API token.",
          );
        const connection: JiraConnection = {
          id,
          profileId,
          label: input.label.trim() || "Jira Cloud",
          enabled: true,
          deployment: "cloud",
          webUrl,
          apiBaseUrl: webUrl,
          auth: { kind: "cloud-api-token", secretRef: verificationSecretRef, email },
          accountPurpose: input.accountPurpose || "personal",
        };
        const requestId = randomUUID();
        await ctx.credentialStore.setSecret(verificationSecretRef, token, { requireEncryptedStorage: true });
        const logContext = {
          requestId,
          operation: "save" as const,
          connectionId: id,
          profileId,
          authMode: "cloud-api-token",
          stage: "verification_http",
        };
        try {
          logVerification("info", "jira connection verification started", logContext);
          const { identity, cloudId } = await manager.verify(connection);
          connection.verifiedIdentity = identity;
          if (connection.accountPurpose === "personal") connection.ownIdentity = identity;
          if (cloudId) connection.cloudId = cloudId;
          logVerification("info", "jira connection verification completed", {
            ...logContext,
            stage: "complete",
            outcome: "verified",
            statusCode: 200,
          });
        } catch (error) {
          logVerification("warn", "jira connection verification failed", {
            ...logContext,
            outcome: "failed",
            code: error instanceof JiraRequestError ? error.code : "network",
            ...(error instanceof JiraRequestError && error.statusCode !== undefined
              ? { statusCode: error.statusCode }
              : {}),
          });
          await ctx.credentialStore.deleteSecret(verificationSecretRef);
          throw error;
        }
        const previousSecret = ctx.credentialStore.getSecret(secretRef);
        connection.auth.secretRef = secretRef;
        try {
          if (existing) manager.invalidate(id);
          await ctx.credentialStore.setSecret(secretRef, token, { requireEncryptedStorage: true });
          await ctx.store.mutate((draft: any) => {
            const list = draft.settings.integrations.jira.connections as JiraConnection[];
            const index = list.findIndex((item) => item.id === id);
            if (index >= 0) list[index] = connection;
            else list.push(connection);
          });
        } catch (error) {
          if (previousSecret)
            await ctx.credentialStore.setSecret(secretRef, previousSecret, { requireEncryptedStorage: true });
          else await ctx.credentialStore.deleteSecret(secretRef);
          await ctx.credentialStore.deleteSecret(verificationSecretRef);
          throw error;
        }
        await ctx.credentialStore.deleteSecret(verificationSecretRef);
        if (existing && existing.auth.kind !== "cloud-api-token") {
          if (existing.auth.secretRef) await ctx.credentialStore.deleteSecret(existing.auth.secretRef);
          if (existing.auth.passphraseRef) await ctx.credentialStore.deleteSecret(existing.auth.passphraseRef);
        }
        ctx.broadcastState?.();
        return { ok: true, connection: { ...connection, auth: { kind: "cloud-api-token", email } } };
      }
      if (input.authMode === "apim") {
        const certificatePath = input.clientCertificatePath?.trim() || undefined;
        if (certificatePath && !/\.(pfx|p12)$/i.test(certificatePath))
          throw new Error("Choose a .pfx or .p12 certificate file.");
        if (!certificatePath && input.clientCertificatePassword)
          throw new Error("Choose a client certificate before entering its password.");
        const headerName = (input.subscriptionHeaderName || "Ocp-Apim-Subscription-Key").trim();
        if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(headerName))
          throw new Error("Enter a valid subscription key header name.");
        if (!ctx.credentialStore.isEncryptionAvailable())
          throw new Error("Secure credential storage is unavailable; Jira connection was not saved.");
        const id = existing?.id || `jira-${randomUUID()}`;
        const requestId = randomUUID();
        const keyRef = `jira:${id}:apim-key`;
        const passRef = `jira:${id}:apim-passphrase`;
        const oldKey =
          existing?.auth.kind === "dc-apim" && existing.auth.secretRef
            ? ctx.credentialStore.getSecret(existing.auth.secretRef)
            : "";
        const key = input.subscriptionKey?.trim() || oldKey;
        if (!key) throw new Error("Enter the API gateway subscription key.");
        const sameCertificate = !!certificatePath && existing?.clientCertificatePath === certificatePath;
        const oldPass =
          existing?.auth.kind === "dc-apim" && existing.auth.passphraseRef
            ? ctx.credentialStore.getSecret(existing.auth.passphraseRef)
            : "";
        const passphrase =
          input.clientCertificatePassword !== undefined && input.clientCertificatePassword !== ""
            ? input.clientCertificatePassword
            : input.clearClientCertificatePassword
              ? ""
              : sameCertificate
                ? oldPass
                : "";
        const candidateContext = {
          requestId,
          operation: "save" as const,
          connectionId: id,
          profileId,
          windowId,
          authMode: "apim",
          source: "candidate" as const,
          gatewayKeyPresent: Boolean(key),
          clientCertificatePresent: Boolean(certificatePath),
          certificatePasswordPresent: Boolean(passphrase),
        };
        logVerification("info", "jira connection save started", {
          ...candidateContext,
          stage: "save-start",
          outcome: "started",
        });
        if (certificatePath) {
          logVerification("info", "jira client certificate validation started", {
            ...candidateContext,
            stage: "certificate-read-started",
          });
          let pfx: Buffer;
          try {
            pfx = await readFile(certificatePath);
          } catch {
            logVerification("warn", "jira client certificate validation failed", {
              ...candidateContext,
              stage: "certificate-read-failed",
              outcome: "failed",
              code: "certificate-read",
            });
            throw new Error("The selected client certificate could not be opened. Check the file and its password.");
          }
          logVerification("info", "jira client certificate read completed", {
            ...candidateContext,
            stage: "certificate-read-complete",
            outcome: "verified",
          });
          try {
            createSecureContext({ pfx, ...(passphrase ? { passphrase } : {}) });
          } catch {
            logVerification("warn", "jira client certificate validation failed", {
              ...candidateContext,
              stage: "certificate-parse-failed",
              outcome: "failed",
              code: "certificate-parse",
            });
            throw new Error("The selected client certificate could not be opened. Check the file and its password.");
          }
          logVerification("info", "jira client certificate validation completed", {
            ...candidateContext,
            stage: "certificate-parse-complete",
            outcome: "verified",
          });
        }
        const verifyKeyRef = `jira:${id}:verify-key:${randomUUID()}`;
        const verifyPassRef = passphrase ? `jira:${id}:verify-pass:${randomUUID()}` : undefined;
        const connection: JiraConnection = {
          id,
          profileId,
          label: input.label.trim() || "Jira",
          enabled: true,
          deployment: "data-center",
          webUrl: input.webUrl,
          apiBaseUrl: input.apiBaseUrl,
          subscriptionHeaderName: headerName,
          ...(certificatePath ? { clientCertificatePath: certificatePath } : {}),
          auth: {
            kind: "dc-apim",
            secretRef: verifyKeyRef,
            ...(verifyPassRef ? { passphraseRef: verifyPassRef } : {}),
          },
          accountPurpose: input.accountPurpose || "personal",
        };
        let verificationStarted = false;
        try {
          await ctx.credentialStore.setSecret(verifyKeyRef, key, { requireEncryptedStorage: true });
          if (verifyPassRef)
            await ctx.credentialStore.setSecret(verifyPassRef, passphrase, { requireEncryptedStorage: true });
          logVerification("info", "jira candidate credentials prepared", {
            ...candidateContext,
            stage: "candidate-credentials-stored",
            outcome: "verified",
          });
          logVerification("info", "jira connection verification started", {
            ...candidateContext,
            stage: "candidate-verification-started",
            outcome: "started",
          });
          verificationStarted = true;
          const { identity } = await manager.verify(connection);
          connection.verifiedIdentity = identity;
          if (connection.accountPurpose === "personal") connection.ownIdentity = identity;
          logVerification("info", "jira connection verification completed", {
            ...candidateContext,
            stage: "candidate-verification-complete",
            outcome: "verified",
            statusCode: 200,
            identityPresent:
              identity.kind === "cloud" ? Boolean(identity.accountId) : Boolean(identity.name || identity.key),
          });
        } catch (error) {
          if (verificationStarted)
            logVerification("warn", "jira connection verification failed", {
              ...candidateContext,
              stage: "candidate-verification-failed",
              outcome: "failed",
              code: error instanceof JiraRequestError ? error.code : "network",
              ...(error instanceof JiraRequestError && error.statusCode !== undefined
                ? { statusCode: error.statusCode }
                : {}),
            });
          await ctx.credentialStore.deleteSecret(verifyKeyRef);
          if (verifyPassRef) await ctx.credentialStore.deleteSecret(verifyPassRef);
          throw error;
        }
        const permanentPassRef = passphrase ? passRef : undefined;
        const oldAuth = existing?.auth;
        connection.auth = {
          kind: "dc-apim",
          secretRef: keyRef,
          ...(permanentPassRef ? { passphraseRef: passRef } : {}),
        };
        let stateCommitted = false;
        try {
          if (existing) manager.invalidate(id);
          await ctx.credentialStore.setSecret(keyRef, key, { requireEncryptedStorage: true });
          if (passphrase) await ctx.credentialStore.setSecret(passRef, passphrase, { requireEncryptedStorage: true });
          else await ctx.credentialStore.deleteSecret(passRef);
          logVerification("info", "jira connection credentials stored", {
            ...candidateContext,
            source: "candidate",
            stage: "permanent-credentials-stored",
            outcome: "committed",
            gatewayKeyPresent: true,
            clientCertificatePresent: Boolean(certificatePath),
            certificatePasswordPresent: Boolean(passphrase),
          });
          const committedState = await ctx.store.mutate((draft: any) => {
            const list = draft.settings.integrations.jira.connections as JiraConnection[];
            const index = list.findIndex((item) => item.id === id);
            if (index >= 0) list[index] = connection;
            else list.push(connection);
          });
          stateCommitted = true;
          const persistedConnection = (
            (committedState || ctx.getState()).settings.integrations.jira.connections || []
          ).find((item: JiraConnection) => item.id === id && item.profileId === profileId) as
            JiraConnection | undefined;
          const persistedKey =
            persistedConnection?.auth.kind === "dc-apim" && persistedConnection.auth.secretRef
              ? ctx.credentialStore.getSecret(persistedConnection.auth.secretRef)
              : "";
          const persistedPassphrase =
            persistedConnection?.auth.kind === "dc-apim" && persistedConnection.auth.passphraseRef
              ? ctx.credentialStore.getSecret(persistedConnection.auth.passphraseRef)
              : "";
          const readback = {
            persistedConnectionFound: Boolean(persistedConnection),
            persistedAuthModeMatchesCandidate: persistedConnection?.auth.kind === "dc-apim",
            persistedKeyMatchesCandidate: persistedKey === key,
            persistedPasswordMatchesCandidate: persistedPassphrase === passphrase,
            persistedCertificatePathMatchesCandidate: certificatePath
              ? persistedConnection?.clientCertificatePath === certificatePath
              : !persistedConnection?.clientCertificatePath,
            persistedHeaderMatchesCandidate: persistedConnection?.subscriptionHeaderName === headerName,
            persistedApiBaseUrlMatchesCandidate: persistedConnection?.apiBaseUrl === input.apiBaseUrl,
          };
          const readbackMatches = Object.values(readback).every(Boolean);
          logVerification("info", "jira connection persistence readback completed", {
            ...candidateContext,
            source: "persisted",
            stage: "persistence-readback",
            outcome: readbackMatches ? "readback-consistent" : "readback-mismatch",
            ...readback,
            gatewayKeyPresent: Boolean(persistedKey),
            clientCertificatePresent: Boolean(persistedConnection?.clientCertificatePath),
            certificatePasswordPresent: Boolean(persistedPassphrase),
          });
          if (!readbackMatches)
            throw new Error("Jira connection was verified but its saved settings could not be confirmed.");
        } catch (error) {
          if (stateCommitted) {
            await ctx.store.mutate((draft: any) => {
              const list = draft.settings.integrations.jira.connections as JiraConnection[];
              const index = list.findIndex((item) => item.id === id && item.profileId === profileId);
              if (existing && index >= 0) list[index] = existing;
              else if (index >= 0) list.splice(index, 1);
            });
          }
          if (oldAuth?.secretRef && oldKey)
            await ctx.credentialStore.setSecret(oldAuth.secretRef, oldKey, { requireEncryptedStorage: true });
          if (oldAuth?.passphraseRef && oldPass)
            await ctx.credentialStore.setSecret(oldAuth.passphraseRef, oldPass, { requireEncryptedStorage: true });
          if (!oldAuth?.secretRef || oldAuth.secretRef !== keyRef) await ctx.credentialStore.deleteSecret(keyRef);
          if (!oldAuth?.passphraseRef || oldAuth.passphraseRef !== passRef)
            await ctx.credentialStore.deleteSecret(passRef);
          await ctx.credentialStore.deleteSecret(verifyKeyRef);
          if (verifyPassRef) await ctx.credentialStore.deleteSecret(verifyPassRef);
          logVerification("warn", "jira connection save rolled back", {
            ...candidateContext,
            source: "persisted",
            stage: "save-rollback",
            outcome: "rolled-back",
            code: "persistence-failed",
          });
          throw error;
        }
        await ctx.credentialStore.deleteSecret(verifyKeyRef);
        if (verifyPassRef) await ctx.credentialStore.deleteSecret(verifyPassRef);
        if (oldAuth?.kind === "dc-apim") {
          if (oldAuth.secretRef && oldAuth.secretRef !== keyRef)
            await ctx.credentialStore.deleteSecret(oldAuth.secretRef);
          if (oldAuth.passphraseRef && oldAuth.passphraseRef !== passRef)
            await ctx.credentialStore.deleteSecret(oldAuth.passphraseRef);
        } else if (oldAuth?.kind === "dc-pat" && oldAuth.secretRef) {
          await ctx.credentialStore.deleteSecret(oldAuth.secretRef);
        }
        logVerification("info", "jira connection save completed", {
          ...candidateContext,
          source: "persisted",
          stage: "save-complete",
          outcome: "committed",
          gatewayKeyPresent: true,
          clientCertificatePresent: Boolean(certificatePath),
          certificatePasswordPresent: Boolean(passphrase),
        });
        ctx.broadcastState?.();
        return { ok: true, connection: { ...connection, auth: { kind: "dc-apim" } } };
      }
      if (!input.pat?.trim()) throw new Error("Enter a Jira Data Center personal access token.");
      if (!ctx.credentialStore.isEncryptionAvailable())
        throw new Error("Secure credential storage is unavailable; Jira connection was not saved.");
      const id = existing?.id || `jira-${randomUUID()}`;
      const secretRef = `jira:${id}:pat`;
      const verificationSecretRef = `jira:${id}:verify:${randomUUID()}`;
      const connection: JiraConnection = {
        id,
        profileId,
        label: input.label.trim() || "Jira",
        enabled: true,
        deployment: "data-center",
        webUrl: input.webUrl,
        apiBaseUrl: input.apiBaseUrl,
        auth: { kind: "dc-pat", secretRef: verificationSecretRef },
        accountPurpose: input.accountPurpose || "personal",
      };
      const requestId = randomUUID();
      // Verify under a temporary encrypted ref so failed reauthentication cannot destroy the
      // previously working secret for this connection.
      await ctx.credentialStore.setSecret(verificationSecretRef, input.pat, { requireEncryptedStorage: true });
      try {
        logVerification("info", "jira connection verification started", {
          requestId,
          operation: "save",
          connectionId: id,
          profileId,
          authMode: "pat",
          stage: "verification_http",
        });
        const { identity } = await manager.verify(connection);
        connection.verifiedIdentity = identity;
        if (connection.accountPurpose === "personal") connection.ownIdentity = identity;
        logVerification("info", "jira connection verification completed", {
          requestId,
          operation: "save",
          connectionId: id,
          profileId,
          authMode: "pat",
          stage: "complete",
          outcome: "verified",
          statusCode: 200,
        });
      } catch (error) {
        logVerification("warn", "jira connection verification failed", {
          requestId,
          operation: "save",
          connectionId: id,
          profileId,
          authMode: "pat",
          stage: "verification_http",
          outcome: "failed",
          code: error instanceof JiraRequestError ? error.code : "network",
          ...(error instanceof JiraRequestError && error.statusCode !== undefined
            ? { statusCode: error.statusCode }
            : {}),
        });
        await ctx.credentialStore.deleteSecret(verificationSecretRef);
        throw error;
      }
      const previousSecret = ctx.credentialStore.getSecret(secretRef);
      connection.auth.secretRef = secretRef;
      try {
        if (existing) manager.invalidate(id);
        await ctx.credentialStore.setSecret(secretRef, input.pat, { requireEncryptedStorage: true });
        await ctx.store.mutate((draft: any) => {
          const list = draft.settings.integrations.jira.connections as JiraConnection[];
          const index = list.findIndex((item) => item.id === id);
          if (index >= 0) list[index] = connection;
          else list.push(connection);
        });
      } catch (error) {
        if (previousSecret)
          await ctx.credentialStore.setSecret(secretRef, previousSecret, { requireEncryptedStorage: true });
        else await ctx.credentialStore.deleteSecret(secretRef);
        await ctx.credentialStore.deleteSecret(verificationSecretRef);
        throw error;
      }
      await ctx.credentialStore.deleteSecret(verificationSecretRef);
      if (existing?.auth.kind === "dc-apim") {
        if (existing.auth.secretRef) await ctx.credentialStore.deleteSecret(existing.auth.secretRef);
        if (existing.auth.passphraseRef) await ctx.credentialStore.deleteSecret(existing.auth.passphraseRef);
      }
      ctx.broadcastState?.();
      return { ok: true, connection: { ...connection, auth: { kind: "dc-pat" } } };
    },
    async jiraTestConnection(
      input: {
        id?: string;
        label: string;
        deployment: "data-center" | "cloud";
        webUrl: string;
        apiBaseUrl: string;
        email?: string;
        apiToken?: string;
        pat?: string;
        authMode?: "pat" | "apim";
        subscriptionKey?: string;
        subscriptionHeaderName?: string;
        clientCertificatePath?: string;
        clientCertificatePassword?: string;
        clearClientCertificatePassword?: boolean;
        profileId?: string;
        accountPurpose?: "personal" | "technical";
      },
      windowId: string,
    ) {
      const profileId = getViewerProfileId(windowId);
      if (input.profileId && input.profileId !== profileId)
        throw new Error("Jira connection profile does not match this window.");
      const existing = input.id ? connections().find((item) => item.id === input.id) : undefined;
      if (input.id && !existing) throw new Error("Jira connection was not found.");
      if (existing && existing.profileId !== profileId) throw new Error("Jira connection belongs to another profile.");
      if (!ctx.credentialStore.isEncryptionAvailable())
        throw new Error("Secure credential storage is unavailable; Jira connection was not tested.");

      const id = existing?.id || `jira-test-${randomUUID()}`;
      const requestId = randomUUID();
      const temporaryRefs: string[] = [];
      const checkedAt = new Date().toISOString();
      const authMode = input.deployment === "cloud" ? "cloud-api-token" : input.authMode === "apim" ? "apim" : "pat";
      let connection: JiraConnection;
      let gatewayKeyPresent = false;
      let clientCertificatePresent = false;
      let certificatePasswordPresent = false;
      let stage: "validate" | "certificate_read" | "certificate_parse" | "credentials" | "verification_http" =
        "validate";
      try {
        if (authMode === "cloud-api-token") {
          stage = "credentials";
          const webUrl = cloudSiteOrigin(input.webUrl);
          const email = input.email?.trim();
          if (!email) throw new Error("Enter the email address of the Atlassian account.");
          const savedToken =
            existing?.auth.kind === "cloud-api-token" && existing.auth.secretRef && existing.webUrl === webUrl
              ? ctx.credentialStore.getSecret(existing.auth.secretRef)
              : "";
          const token = input.apiToken?.trim() || savedToken;
          if (!token)
            throw new Error(
              existing?.auth.kind === "cloud-api-token" && existing.webUrl !== webUrl
                ? "Enter the API token again: the saved token is not sent to a different Jira site."
                : "Enter a Jira Cloud API token.",
            );
          const secretRef = `jira:${id}:test-api-token:${randomUUID()}`;
          temporaryRefs.push(secretRef);
          try {
            await ctx.credentialStore.setSecret(secretRef, token, { requireEncryptedStorage: true });
          } catch {
            throw new Error(
              "Secure credential storage could not prepare a temporary Jira test. No connection was saved.",
            );
          }
          connection = {
            id,
            profileId,
            label: input.label.trim() || "Jira Cloud",
            enabled: true,
            deployment: "cloud",
            webUrl,
            apiBaseUrl: webUrl,
            auth: { kind: "cloud-api-token", secretRef, email },
            accountPurpose: input.accountPurpose || "personal",
          };
        } else if (authMode === "apim") {
          const certificatePath = input.clientCertificatePath?.trim() || undefined;
          if (certificatePath && !/\.(pfx|p12)$/i.test(certificatePath))
            throw new Error("Choose a .pfx or .p12 client certificate file.");
          if (!certificatePath && input.clientCertificatePassword)
            throw new Error("Choose a client certificate before entering its password.");
          const headerName = (input.subscriptionHeaderName || "Ocp-Apim-Subscription-Key").trim();
          if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(headerName))
            throw new Error("Enter a valid subscription key header name.");
          const oldKey =
            existing?.auth.kind === "dc-apim" && existing.auth.secretRef
              ? ctx.credentialStore.getSecret(existing.auth.secretRef)
              : "";
          const key = input.subscriptionKey?.trim() || oldKey;
          if (!key) throw new Error("Enter the API gateway subscription key.");
          gatewayKeyPresent = authMode === "apim" && Boolean(key);
          clientCertificatePresent = Boolean(certificatePath);
          const sameCertificate = !!certificatePath && existing?.clientCertificatePath === certificatePath;
          const oldPass =
            existing?.auth.kind === "dc-apim" && existing.auth.passphraseRef
              ? ctx.credentialStore.getSecret(existing.auth.passphraseRef)
              : "";
          const passphrase =
            input.clientCertificatePassword !== undefined && input.clientCertificatePassword !== ""
              ? input.clientCertificatePassword
              : input.clearClientCertificatePassword
                ? ""
                : sameCertificate
                  ? oldPass
                  : "";
          certificatePasswordPresent = Boolean(passphrase);
          if (certificatePath) {
            stage = "certificate_read";
            let pfx: Buffer;
            try {
              pfx = await readFile(certificatePath);
            } catch {
              throw new Error(
                "Could not read the selected client certificate. Check that the file exists and is accessible.",
              );
            }
            try {
              stage = "certificate_parse";
              createSecureContext({ pfx, ...(passphrase ? { passphrase } : {}) });
            } catch {
              throw new Error(
                "The client certificate could not be opened. Check that it is a valid PFX/P12 file and that its password is correct.",
              );
            }
          }
          stage = "credentials";
          const keyRef = `jira:${id}:test-key:${randomUUID()}`;
          const passRef = passphrase ? `jira:${id}:test-pass:${randomUUID()}` : undefined;
          temporaryRefs.push(keyRef, ...(passRef ? [passRef] : []));
          try {
            await ctx.credentialStore.setSecret(keyRef, key, { requireEncryptedStorage: true });
            if (passRef) await ctx.credentialStore.setSecret(passRef, passphrase, { requireEncryptedStorage: true });
          } catch {
            throw new Error(
              "Secure credential storage could not prepare a temporary Jira test. No connection was saved.",
            );
          }
          connection = {
            id,
            profileId,
            label: input.label.trim() || "Jira",
            enabled: true,
            deployment: "data-center",
            webUrl: input.webUrl,
            apiBaseUrl: input.apiBaseUrl,
            subscriptionHeaderName: headerName,
            ...(certificatePath ? { clientCertificatePath: certificatePath } : {}),
            auth: { kind: "dc-apim", secretRef: keyRef, ...(passRef ? { passphraseRef: passRef } : {}) },
            accountPurpose: input.accountPurpose || "personal",
          };
        } else {
          stage = "credentials";
          const savedPat =
            existing?.auth.kind === "dc-pat" && existing.auth.secretRef
              ? ctx.credentialStore.getSecret(existing.auth.secretRef)
              : "";
          const pat = input.pat?.trim() || savedPat;
          if (!pat) throw new Error("Enter a Jira Data Center personal access token.");
          const secretRef = `jira:${id}:test-pat:${randomUUID()}`;
          temporaryRefs.push(secretRef);
          try {
            await ctx.credentialStore.setSecret(secretRef, pat, { requireEncryptedStorage: true });
          } catch {
            throw new Error(
              "Secure credential storage could not prepare a temporary Jira test. No connection was saved.",
            );
          }
          connection = {
            id,
            profileId,
            label: input.label.trim() || "Jira",
            enabled: true,
            deployment: "data-center",
            webUrl: input.webUrl,
            apiBaseUrl: input.apiBaseUrl,
            auth: { kind: "dc-pat", secretRef },
            accountPurpose: input.accountPurpose || "personal",
          };
        }

        stage = "verification_http";
        logVerification("info", "jira connection verification started", {
          requestId,
          operation: "draft-test",
          connectionId: id,
          profileId,
          authMode,
          source: "candidate",
          windowId,
          gatewayKeyPresent,
          clientCertificatePresent,
          certificatePasswordPresent,
          stage: "verification_http",
          outcome: "started",
        });
        const verified = await manager.verify(connection);
        const result = { identity: verified.identity, serverTitle: verified.serverTitle };
        const health = { state: "verified" as const, checkedAt };
        logVerification("info", "jira connection verification completed", {
          requestId,
          operation: "draft-test",
          connectionId: id,
          profileId,
          authMode,
          source: "candidate",
          windowId,
          gatewayKeyPresent,
          clientCertificatePresent,
          certificatePasswordPresent,
          stage: "complete",
          outcome: "verified",
          statusCode: 200,
          identityPresent:
            result.identity.kind === "cloud"
              ? Boolean(result.identity.accountId)
              : Boolean(result.identity.name || result.identity.key),
        });
        return jiraVerifyConnectionDtoSchema.parse({ ok: true, ...result, health });
      } catch (error) {
        const code =
          error instanceof JiraRequestError ? error.code : stage === "verification_http" ? "network" : "unknown";
        const message =
          error instanceof JiraRequestError
            ? error.message
            : stage === "verification_http"
              ? "Jira connection test failed. Check the Jira URL and network access, then try again."
              : error instanceof Error
                ? error.message
                : "Jira connection test failed.";
        logVerification("warn", "jira connection verification failed", {
          requestId,
          operation: "draft-test",
          connectionId: id,
          profileId,
          authMode,
          source: "candidate",
          windowId,
          gatewayKeyPresent,
          clientCertificatePresent,
          certificatePasswordPresent,
          stage,
          outcome: "failed",
          code,
          ...(error instanceof JiraRequestError && error.statusCode !== undefined
            ? { statusCode: error.statusCode }
            : {}),
        });
        return jiraVerifyConnectionDtoSchema.parse({
          ok: false,
          health: { state: code, checkedAt },
          error: { code, message: message.slice(0, 500) },
        });
      } finally {
        for (const ref of temporaryRefs) {
          try {
            await ctx.credentialStore.deleteSecret(ref);
          } catch {
            log.warn("jira connection test temporary credential cleanup failed", { connectionId: id });
          }
        }
      }
    },
    async jiraDeleteConnection(connectionId: string, windowId: string) {
      const connection = get(connectionId, windowId);
      const removedWorkspaces: any[] = [];
      await ctx.store.mutate((draft: any) => {
        const jira = draft.settings.integrations.jira;
        jira.connections = jira.connections.filter((item: JiraConnection) => item.id !== connectionId);
        jira.queries = jira.queries.filter((query: any) => query.connectionId !== connectionId);
        jira.repoBindings = (jira.repoBindings || []).filter((item: any) => item.jiraConnectionId !== connectionId);
        draft.workspaces = draft.workspaces.filter((workspace: any) => {
          if (workspace.kind !== "jira-board" || String(workspace.jiraBoard?.connectionId) !== connectionId)
            return true;
          removedWorkspaces.push({ id: workspace.id, profileId: workspace.profileId });
          return false;
        });
      });
      if (connection.auth.secretRef) await ctx.credentialStore.deleteSecret(connection.auth.secretRef);
      if (connection.auth.passphraseRef) await ctx.credentialStore.deleteSecret(connection.auth.passphraseRef);
      manager.invalidate(connectionId);
      jiraFailureLog().forget(connectionId);
      log.info("jira connection deleted", {
        connectionId,
        profileId: connection.profileId,
        authKind: connection.auth.kind,
      });
      try {
        await ctx.removeJiraPollingForConnection?.(connection.profileId, connectionId);
      } catch (error) {
        log.warn("jira connection removed but its polling watches could not be cleared", {
          connectionId,
          ...jiraErrorFields(error),
        });
      }
      ctx.jiraCache?.removeConnectionData?.(connectionId);
      await ctx.jiraAttachmentCache?.removeConnection(connectionId);
      for (const workspace of removedWorkspaces) {
        viewSyncStates.delete(viewStateKey(String(workspace.profileId || "default"), workspace.id));
        void ctx.finalizeWorkspaceRemoval?.(workspace);
      }
      for (const state of [...viewSyncStates.values()]) {
        if (state.profileId !== connection.profileId) continue;
        try {
          makeWorkspaceViewsState(state.workspaceId, state.profileId);
        } catch {
          viewSyncStates.delete(viewStateKey(state.profileId, state.workspaceId));
        }
      }
      ctx.broadcastState?.();
      return { ok: true };
    },
    async jiraVerifyConnection(connectionId: string, windowId: string) {
      const connection = get(connectionId, windowId);
      const checkedAt = new Date().toISOString();
      const requestId = randomUUID();
      const authMode = authModeFor(connection);
      const savedKey =
        connection.auth.kind === "dc-apim" && connection.auth.secretRef
          ? ctx.credentialStore.getSecret(connection.auth.secretRef)
          : "";
      const savedPassword =
        connection.auth.kind === "dc-apim" && connection.auth.passphraseRef
          ? ctx.credentialStore.getSecret(connection.auth.passphraseRef)
          : "";
      const persistedContext = {
        requestId,
        operation: "saved-verify" as const,
        connectionId: connection.id,
        profileId: connection.profileId,
        authMode,
        source: "persisted" as const,
        windowId,
        gatewayKeyPresent: Boolean(savedKey),
        clientCertificatePresent: Boolean(connection.clientCertificatePath),
        certificatePasswordPresent: Boolean(savedPassword),
      };
      logVerification("info", "jira connection verification started", {
        ...persistedContext,
        stage: "verification_http",
        outcome: "started",
      });
      try {
        const verified = await manager.verify(connection);
        const result = { identity: verified.identity, serverTitle: verified.serverTitle };
        const health = { state: "verified" as const, checkedAt };
        await ctx.store.mutate((draft: any) => {
          const current = draft.settings.integrations.jira.connections.find(
            (item: JiraConnection) => item.id === connection.id && item.profileId === connection.profileId,
          );
          if (current) {
            current.health = health;
            current.status = "connected";
            if (verified.cloudId && !current.cloudId) current.cloudId = verified.cloudId;
          }
        });
        ctx.broadcastState?.();
        logVerification("info", "jira connection verification completed", {
          ...persistedContext,
          stage: "complete",
          outcome: "verified",
          statusCode: 200,
          identityPresent:
            result.identity.kind === "cloud"
              ? Boolean(result.identity.accountId)
              : Boolean(result.identity.name || result.identity.key),
        });
        return jiraVerifyConnectionDtoSchema.parse({ ok: true, ...result, health });
      } catch (error) {
        const code = error instanceof JiraRequestError ? error.code : "network";
        const retryAfterMs = error instanceof JiraRequestError ? error.retryAfterMs : undefined;
        if (["auth-expired", "permission-denied", "not-found"].includes(code)) manager.invalidate(connection.id);
        const health = { state: code, checkedAt, ...(retryAfterMs !== undefined ? { retryAfterMs } : {}) };
        await ctx.store.mutate((draft: any) => {
          const current = draft.settings.integrations.jira.connections.find(
            (item: JiraConnection) => item.id === connection.id && item.profileId === connection.profileId,
          );
          if (current) {
            current.health = health;
            current.status = JIRA_SIGN_IN_CODES.has(code) ? "needs-login" : "unavailable";
          }
        });
        ctx.broadcastState?.();
        logVerification("warn", "jira connection verification failed", {
          ...persistedContext,
          stage: "verification_http",
          outcome: "failed",
          code,
          ...(error instanceof JiraRequestError && error.statusCode !== undefined
            ? { statusCode: error.statusCode }
            : {}),
        });
        return jiraVerifyConnectionDtoSchema.parse({
          ok: false,
          health,
          error: {
            code,
            message: error instanceof JiraRequestError ? error.message : "Jira connection check failed.",
            ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
          },
        });
      }
    },
    async jiraUpdateConnectionMetadata(
      input: {
        connectionId: string;
        label: string;
        accountPurpose: "personal" | "technical";
        issueKeyPrefixes: string[];
        defaultJql: string;
        projectKeys: string[];
        pollSeconds: number;
      },
      windowId: string,
    ) {
      const connection = get(input.connectionId, windowId);
      manager.invalidate(connection.id);
      await ctx.store.mutate((draft: any) => {
        const current = draft.settings.integrations.jira.connections.find(
          (item: JiraConnection) => item.id === connection.id,
        );
        if (!current || current.profileId !== connection.profileId)
          throw new Error("Jira connection changed before metadata was saved.");
        current.label = input.label.trim();
        current.accountPurpose = input.accountPurpose;
        current.issueKeyPrefixes = [...new Set(input.issueKeyPrefixes.map((prefix) => prefix.trim().toUpperCase()))];
        current.defaultJql = input.defaultJql.trim();
        current.projectKeys = [...new Set(input.projectKeys.map((key) => key.trim().toUpperCase()))];
        current.pollSeconds = input.pollSeconds;
      });
      ctx.broadcastState?.();
      return { ok: true };
    },
    async jiraSetCommentAttribution(input: Partial<JiraCommentAttribution>, windowId: string) {
      if (!windowId) throw new Error("Jira settings need a trusted desktop window context.");
      await ctx.store.mutate((draft: any) => {
        const jira = draft.settings.integrations.jira;
        jira.commentAttribution = normalizeJiraCommentAttribution({
          ...normalizeJiraCommentAttribution(jira.commentAttribution),
          ...input,
        });
      });
      ctx.broadcastState?.();
      return ctx.getState().settings.integrations.jira?.commentAttribution;
    },
    async jiraSetAgentAttachmentLimits(input: Partial<JiraAgentAttachmentLimits>, windowId: string) {
      if (!windowId) throw new Error("Jira settings need a trusted desktop window context.");
      await ctx.store.mutate((draft: any) => {
        const jira = draft.settings.integrations.jira;
        jira.agentAttachments = normalizeJiraAgentAttachmentLimits({
          ...normalizeJiraAgentAttachmentLimits(jira.agentAttachments),
          ...input,
        });
      });
      ctx.broadcastState?.();
      return ctx.getState().settings.integrations.jira?.agentAttachments;
    },
  };
}
