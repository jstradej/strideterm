import { AccountCallableError, createAccountTransport } from "./account/account-transport.js";
import { createAccountClient } from "./account/account-client.js";
import { resolveAuthLinkConfig, normalizeAuthEmail } from "./account/authlink-config.js";
import { EmailSignInBroker, type SignInPurpose } from "./account/email-signin-broker.js";
import { type AccountManagerDeps, AccountManager, AccountManagerError } from "./account/account-manager.js";
import { billingHostsForBuild } from "./account/billing-url.js";
import { randomUUID } from "node:crypto";
import { REMEMBERED_OWNER_EMAIL_REF } from "./account/remembered-owner-email.js";
import os from "node:os";
import { packageVersion } from "./runtime-context.js";
import { isLocalBootstrapUrl, resolveBootstrapFirebaseConfig } from "./mobile/bootstrap-client.js";
import { type AccountUiState, signedOutState } from "./account/account-state.js";
import { createInstallationTokenRefreshListener } from "./account/installation-token-refresh.js";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { FUNCTIONS_REGION } from "./mobile/mobile-rtdb-paths.js";
import { applyEpochTransition } from "./mobile/epoch-transition.js";
import { bindingSaysEnrolled } from "./account/account-binding.js";
import type { createRuntimeInstallationClient } from "./runtime-installation-client.js";
import type { createRuntimeMobileIdentity } from "./runtime-mobile-identity.js";
import type { createRuntimeMobileManager } from "./runtime-mobile-manager.js";
import type { RelayInstallationIdentity } from "./mobile/mobile-relay-identity.js";
import type { RuntimeSharedState } from "./runtime-shared-state.js";
import type { AppState } from "../shared/types/state.js";
import { getLogger } from "./logger.js";

const log = getLogger("runtime");

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Untyped = any;

export interface RuntimeAccountCtx {
  shared: RuntimeSharedState;
  ensureInstallationRestClient: ReturnType<typeof createRuntimeInstallationClient>["ensureInstallationRestClient"];
  declaredEnvironment: ReturnType<typeof createRuntimeInstallationClient>["declaredEnvironment"];
  accountInstallationIdentity: RelayInstallationIdentity;
  mobileDeviceStore: ReturnType<typeof createRuntimeMobileIdentity>["mobileDeviceStore"];
  mobileManager: ReturnType<typeof createRuntimeMobileManager>["mobileManager"];
  credentialStore: Untyped;
  MOBILE_DEVICE_ID_REF: "mobile:desktop-device-id";
  MOBILE_FIREBASE_REFRESH_TOKEN_REF: string;
  MOBILE_ACCOUNT_BINDING_REF: string;
  MOBILE_REGISTRATION_ONBOARDING_REF: string;
  readInstallationBinding: ReturnType<typeof createRuntimeInstallationClient>["readInstallationBinding"];
  writeInstallationBinding: ReturnType<typeof createRuntimeInstallationClient>["writeInstallationBinding"];
  mobileAuditLogStore: ReturnType<typeof createRuntimeMobileIdentity>["mobileAuditLogStore"];
  bootstrapTrust: ReturnType<typeof createRuntimeInstallationClient>["bootstrapTrust"];
  environmentMismatch: ReturnType<typeof createRuntimeInstallationClient>["environmentMismatch"];
  getState: () => AppState;
  mobileSecureStorageAvailable: () => boolean;
  userDataPath: string;
  bootstrapClient: ReturnType<typeof createRuntimeInstallationClient>["bootstrapClient"];
  configuredFirebase: ReturnType<typeof createRuntimeInstallationClient>["configuredFirebase"];
  mobileTransportDeps: ReturnType<typeof createRuntimeMobileManager>["mobileTransportDeps"];
}

export function createRuntimeAccount(ctx: RuntimeAccountCtx) {
  const {
    shared,
    ensureInstallationRestClient,
    declaredEnvironment,
    accountInstallationIdentity,
    mobileDeviceStore,
    mobileManager,
    credentialStore,
    MOBILE_DEVICE_ID_REF,
    MOBILE_FIREBASE_REFRESH_TOKEN_REF,
    MOBILE_ACCOUNT_BINDING_REF,
    MOBILE_REGISTRATION_ONBOARDING_REF,
    readInstallationBinding,
    writeInstallationBinding,
    mobileAuditLogStore,
    bootstrapTrust,
    environmentMismatch,
    getState,
    mobileSecureStorageAvailable,
    userDataPath,
    bootstrapClient,
    configuredFirebase,
    mobileTransportDeps,
  } = ctx;
  // Injected by the IPC layer (setExternalUrlOpener), because `shell.openExternal` is Electron's
  // and the runtime is constructed before the IPC layer registers. Absent it, a checkout simply does
  // not open — which is what a headless test wants, and is never a silent success.
  let _externalUrlOpener: ((url: string) => Promise<void>) | null = null;
  // The installation session's own id token, for the ONE account call that must be made as the
  // installation rather than as the owner. It shares the persisted refresh token with the mobile
  // transport by construction: the two ARE the same identity, and a second refresh token would be a
  // second installation as far as the account cap is concerned.
  // THE SAME client the mobile transport uses — see the comment where it is created. A second one
  // over the same credential slot is a second state machine over one token, and on a cold start it is
  // a second anonymous uid.
  const installationIdToken = async (): Promise<string> => {
    // A NAMED REFUSAL, NOT A BARE `Error`. `codeOf` in `account-manager.ts` maps exactly three error
    // types and answers `unknown` for everything else — so a plain `Error` here surfaced as the one
    // code the UI has no sentence for, on the one screen where the person is waiting to be told what
    // to do. `not-configured` is a real code with real copy: this build has no hosted control plane.
    const config = shared.mobileFirebase.config;
    if (!config) throw new AccountCallableError("not-configured", 0);
    return (await ensureInstallationRestClient(config).currentSession()).idToken;
  };
  // ONE account client, shared by the manager and the sign-in broker. The broker asks Firebase to
  // SEND the link; the manager redeems it. Two clients over one configuration would be two places to
  // change when the configuration moves.
  let accountClient: ReturnType<typeof createAccountClient> | null = null;
  /**
   * Where this build's sign-in links come back to.
   *
   * The environment is `bootstrapEnvironmentFor`'s answer — the same one the bootstrap trust set is
   * chosen with, DECLARED by `STRIDETERM_ENV` and otherwise derived from the configured Firebase
   * project — so the broker origin and the Firebase project cannot come from two different decisions.
   * A build with no answer, or with a contradictory one, gets NO broker, which blocks a new owner
   * sign-in and touches nothing else: an enrolled desktop keeps its installation credential, its
   * pairings and its device list.
   */
  let authLink = resolveAuthLinkConfig({
    firebase: shared.mobileFirebase.config ?? null,
    // THE DECLARED answer, not the fail-closed substitute above: an unresolved declaration must
    // REFUSE a sign-in, and handing this `production` would have started one against the production
    // broker — the exact fallback F11 forbids.
    environment: declaredEnvironment,
    env: process.env,
    firebaseRefusal: shared.mobileFirebase.refusal,
  });
  if (authLink.config === null && shared.mobileFirebase.config) {
    log.warn(
      `account: passwordless sign-in is unavailable (${authLink.refusal}); this desktop keeps whatever enrolment it already has`,
    );
  }
  /**
   * The broker, holding an IMMUTABLE SNAPSHOT of the configuration it was built with.
   *
   * An attempt started against one Firebase project and one broker origin must not finish against
   * another, so the snapshot is the unit: when the configuration changes, the runtime disposes the
   * manager (which cancels the attempt) rather than mutating what the attempt is working against.
   *
   * NOT SHARED WITH THE RELAY TRANSPORT and not shared between instances: it is constructed here, per
   * runtime, and a second data directory gets its own.
   */
  let emailSignInBroker: EmailSignInBroker | null = null;
  const accountManagerDeps: AccountManagerDeps = {
    client: null,
    broker: null,
    authLinkRefusal: authLink.refusal,
    transport: null,
    identity: {
      get installationId() {
        return shared.mobileDeviceId;
      },
      publicKeyBase64Url: accountInstallationIdentity.publicKeyBase64Url,
      signChallenge: (transcript: Buffer) => accountInstallationIdentity.signChallenge(transcript),
    },
    openExternal: async (url: string) => {
      await _externalUrlOpener?.(url);
    },
    // THE SIGNED ALLOWLIST, read at the moment a URL is about to be opened rather than captured at
    // construction: a recovery can replace the envelope while this process is running, and an
    // allowlist captured once would be the old merchant's.
    billingHosts: () => billingHostsForBuild(declaredEnvironment, shared.mobileFirebase.config),
    // The pairs this machine already has, as adoption LOCATORS for an enrolment. The server proves
    // ownership from each pair's own `publicMeta.desktopUid`; a hint is not evidence. Without them a
    // desktop that paired before it had an account enrolled with its phones left behind.
    knownPairIds: () => [
      ...new Set(
        mobileDeviceStore
          .listDevices()
          .filter((device) => !device.revoked)
          .map((device) => device.pairId),
      ),
    ],
    // Invariant 12: the credential goes only AFTER the server revocation has completed. The manager
    // owns the ordering; this is the one thing it cannot do itself, because it must not own a
    // credential store.
    forgetInstallationCredential: async () => {
      shared.mobileIdentityTransition = true;
      shared.mobileReconfigureGeneration += 1;
      installationTokenRefresh?.stop();
      installationTokenRefresh = null;
      await mobileManager.stop();
      await shared.mobileRelayManager?.stop();
      const retiredDeviceId = shared.mobileDeviceId;
      const nextDeviceId = randomUUID();
      const persistIdentity = async () => {
        if (!credentialStore.updateSecrets) throw new Error("Atomic credential updates are required for sign-out");
        await credentialStore.updateSecrets({
          [MOBILE_DEVICE_ID_REF]: nextDeviceId,
          "mobile:retired-desktop-device-id": retiredDeviceId,
          [MOBILE_FIREBASE_REFRESH_TOKEN_REF]: null,
          [MOBILE_ACCOUNT_BINDING_REF]: "none",
          [MOBILE_REGISTRATION_ONBOARDING_REF]: null,
        });
      };
      if (shared.installationRestClient) await shared.installationRestClient.forgetSession(persistIdentity);
      else await persistIdentity();
      shared.mobileDeviceId = nextDeviceId;
      accountInstallationIdentity.installationId = nextDeviceId;
      await mobileManager.switchInstallationIdentity(nextDeviceId, retiredDeviceId);
      await shared.mobileRelayManager?.switchInstallationIdentity(nextDeviceId);
      await credentialStore.deleteSecret("mobile:retired-desktop-device-id");
      shared.mobileIdentityTransition = false;
    },
    refreshInstallationToken: async () => {
      await shared.installationRestClient?.refreshSession();
    },
    // The durable local binding marker — see `MOBILE_ACCOUNT_BINDING_REF`. A seam rather than a
    // credential-store import for the same reason `forgetInstallationCredential` is one: the manager
    // owns the ORDERING and must not own the store.
    readInstallationBinding,
    writeInstallationBinding,
    // The last verified login address, so the account page can show it after the owner session is
    // gone. Encrypted where secure storage exists; not `mobile:`, so a keyring-less machine falls back
    // to `plain:` like `cred:*` rather than refusing. Read failures surface as a notice in the manager.
    readRememberedOwnerEmail: () => credentialStore.getSecret(REMEMBERED_OWNER_EMAIL_REF),
    writeRememberedOwnerEmail: (raw) =>
      raw === null
        ? credentialStore.deleteSecret(REMEMBERED_OWNER_EMAIL_REF)
        : credentialStore.setSecret(REMEMBERED_OWNER_EMAIL_REF, raw),
    installationLabel: os.hostname() || "strIDEterm Desktop",
    // The mobile subsystem's own bounded rows, so a report about "my phone will not pair" carries
    // the pairing attempts and not only the account calls. Read through a seam rather than imported,
    // because the account module must not reach into a SQLite store.
    //
    // SUFFIXES, not ids: eight characters is enough for support to match a row against the device
    // list the account page already shows by suffix, and it is not a copy of the identifier graph.
    // `detail` is a fixed code from the mobile subsystem's own vocabulary, never payload text — the
    // store has no column that could hold one.
    collectExtraDiagnostics: () => {
      try {
        return mobileAuditLogStore.query({ limit: 200 }).entries.map((row) => ({
          at: Date.parse(String(row.timestamp)) || 0,
          event: `mobile.${String(row.action)}`,
          status: String(row.status),
          level: String(row.status) === "failure" ? "error" : "info",
          fields: {
            ...(row.detail ? { detail: String(row.detail) } : {}),
            ...(row.deviceId ? { device: String(row.deviceId).slice(-8) } : {}),
            ...(row.pairId ? { pair: String(row.pairId).slice(-8) } : {}),
            actor: String(row.actor),
          },
        }));
      } catch {
        // A diagnostics report must not fail because the diagnostics store did.
        return [];
      }
    },
    appInfo: {
      versionName: packageVersion,
      platform: process.platform,
      osVersion: os.release(),
      // Which data directory this is, which is what actually separates dev from prod here — see
      // `dev.ps1`. A report from the dev instance must not be read as one from the shipped app.
      buildMode: process.env.STRIDETERM_DATA_DIR ? "development" : "release",
    },
  };
  const accountManager: AccountManager = new AccountManager(accountManagerDeps);
  shared.accountManagerRef = accountManager;
  let onlineServicesReady = false;
  let onlinePreparation: Promise<boolean> | null = null;
  let onlinePreparationController: AbortController | null = null;
  let onlinePreparationGeneration = 0;
  let pendingSignInIntent: {
    readonly email: string;
    readonly purpose: SignInPurpose;
    readonly offerId?: string;
    readonly confirmationPhrase?: string;
    readonly ownerWindowId: string | null;
  } | null = null;
  let activeSignInIntent: {
    readonly email: string;
    readonly purpose: SignInPurpose;
    readonly offerId?: string;
    readonly confirmationPhrase?: string;
    readonly ownerWindowId: string | null;
  } | null = null;
  let signInPreparationGeneration = 0;
  const productionBootstrapUrl = (() => {
    try {
      const url = bootstrapTrust.url ? new URL(bootstrapTrust.url) : null;
      if (!url || url.username || url.password || url.search || url.hash) return "";
      if (url.protocol !== "https:" && !isLocalBootstrapUrl(bootstrapTrust.url!)) return "";
      return `${url.protocol}//${url.host}${url.pathname}`;
    } catch {
      return "";
    }
  })();
  function accountUiState(): AccountUiState {
    const state = accountManager.state();
    const canPrepare =
      !environmentMismatch &&
      declaredEnvironment !== "unresolved" &&
      !(shared.mobileFirebase.config && authLink.config === null) &&
      ((bootstrapTrust.url && bootstrapTrust.keys.size > 0) ||
        (declaredEnvironment !== "prod" && shared.mobileFirebase.config !== null));
    if (!onlineServicesReady && canPrepare && state.phase === "unconfigured") {
      return {
        ...signedOutState(),
        signInAvailable: true,
        authEnvironment: declaredEnvironment as "local" | "dev" | "qa" | "prod",
        onlineBootstrap: shared.onlineBootstrapState,
      };
    }
    return { ...state, onlineBootstrap: shared.onlineBootstrapState };
  }
  function publishAccountState(): void {
    shared.events.emit("account:updated", accountUiState());
  }
  accountManager.on("state", (_state: AccountUiState) => {
    // One event, one payload, every window. The renderer subscribes to this and computes nothing.
    shared.events.emit("account:updated", accountUiState());
  });
  function setOnlineBootstrapState(next: NonNullable<AccountUiState["onlineBootstrap"]>): void {
    shared.onlineBootstrapState = next;
    publishAccountState();
  }
  // THE SERVER-SIDE TOKEN-REFRESH LISTENER (plan §6.4). `v2/tokenRefresh/{uid}` is the issuer saying
  // "your claims changed, ask again now", and until now nothing in the desktop was subscribed to it:
  // an IPC method a renderer could call is not a listener, so the only thing that ever picked up a
  // claim change was the next token expiry — up to an hour of a paid account being refused, and up to
  // an hour of a revoked one still being served on its long-lived RTDB stream.
  let installationTokenRefresh: ReturnType<typeof createInstallationTokenRefreshListener> | null = null;
  shared.startInstallationTokenRefresh = () => {
    if (
      shared.mobileIdentityTransition ||
      readInstallationBinding() === "none" ||
      installationTokenRefresh ||
      !shared.installationRestClient
    )
      return;
    installationTokenRefresh = createInstallationTokenRefreshListener({
      client: shared.installationRestClient,
      // A stream authenticates ONCE, at connect. Refreshing the token and leaving the stream up is
      // the half-fix that looks like it worked, so the manager's streams are torn down and re-opened.
      restartStreams: async () => {
        await mobileManager.stop();
        if (
          !shared.mobileIdentityTransition &&
          readInstallationBinding() !== "none" &&
          getState().settings.integrations.mobile.enabled &&
          !getState().settings.remoteAccess.paused &&
          mobileSecureStorageAvailable()
        )
          mobileManager.start();
      },
      refreshAccount: () => accountManager.onClaimsChanged(),
      // Survives a process restart, so the marker RTDB re-sends on every (re)connect is only news
      // when it differs from the one last acted on (2026-10-05: an hourly restart of the manager).
      loadAppliedMarker: async () => {
        try {
          return await readFile(path.join(userDataPath, "token-refresh-marker.txt"), "utf-8");
        } catch {
          return null;
        }
      },
      saveAppliedMarker: (marker) => writeFile(path.join(userDataPath, "token-refresh-marker.txt"), marker, "utf-8"),
      onError: (error) => {
        log.warn("installation token-refresh listener failed", { error: String(error) });
      },
    });
    void installationTokenRefresh.start().catch((error: unknown) => {
      // A listener that cannot subscribe is a staler client, not a broken one: the token still expires
      // on its own hour, and every foreground action re-reads. Never a failed launch.
      log.warn("could not subscribe to the installation token-refresh marker", { error: String(error) });
    });
  };
  async function ensureOnlineServicesReady(
    options: {
      readonly signal?: AbortSignal;
      readonly purpose?: "sign-in" | "refresh";
    } = {},
  ): Promise<boolean> {
    if (onlineServicesReady) return true;
    if (
      shared.onlineBootstrapState.phase === "failed" &&
      shared.onlineBootstrapState.retryAt !== undefined &&
      Date.now() < shared.onlineBootstrapState.retryAt
    )
      return false;
    if (onlinePreparation) return onlinePreparation;
    const generation = ++onlinePreparationGeneration;
    const publishPreparationState = (next: NonNullable<AccountUiState["onlineBootstrap"]>) => {
      if (generation === onlinePreparationGeneration) setOnlineBootstrapState(next);
    };
    const controller = new AbortController();
    onlinePreparationController = controller;
    const abort = () => controller.abort();
    options.signal?.addEventListener("abort", abort, { once: true });
    if (options.signal?.aborted) controller.abort();
    const preparation = Promise.resolve().then(async () => {
      const purpose = options.purpose ?? "refresh";
      publishPreparationState({ phase: "downloading", purpose, url: productionBootstrapUrl });
      try {
        if (declaredEnvironment === "unresolved" || environmentMismatch) {
          const refusal: import("./mobile/bootstrap-client.js").BootstrapError = {
            stage: "verify",
            category: "verification",
            code: environmentMismatch ? "ENVIRONMENT_MISMATCH" : "ENVIRONMENT_UNRESOLVED",
            ...(productionBootstrapUrl ? { url: productionBootstrapUrl } : {}),
            message: environmentMismatch
              ? "This data directory belongs to a different environment. Use a separate data directory."
              : "This version was started with an unsupported environment name.",
          };
          publishPreparationState({ phase: "failed", purpose, url: productionBootstrapUrl, error: refusal });
          return false;
        }
        const refreshed = await bootstrapClient?.refresh({ signal: controller.signal });
        if (controller.signal.aborted) {
          publishPreparationState({ phase: "idle" });
          return false;
        }
        if (refreshed?.changed) {
          log.info(`control-plane bootstrap: adopted epoch ${refreshed.envelope?.payload.configEpoch}`);
        }
        const envelope = bootstrapClient?.currentVerified() ?? null;
        const resolved = environmentMismatch
          ? shared.mobileFirebase
          : resolveBootstrapFirebaseConfig(configuredFirebase, envelope, FUNCTIONS_REGION);
        const requiresSignedBootstrap = declaredEnvironment === "prod";
        const usingVerifiedCache = envelope !== null;
        const error = refreshed?.error;
        if ((!resolved.config || (requiresSignedBootstrap && !usingVerifiedCache)) && error) {
          const retryAt = error.retryAfterMs === undefined ? undefined : Date.now() + error.retryAfterMs;
          publishPreparationState({
            phase: "failed",
            purpose,
            url: productionBootstrapUrl,
            error,
            ...(retryAt === undefined ? {} : { retryAt }),
          });
          return false;
        }
        if (!resolved.config || (requiresSignedBootstrap && !usingVerifiedCache)) {
          const missing: import("./mobile/bootstrap-client.js").BootstrapError = {
            stage: "fetch",
            category: "not-configured",
            refusal: "not-configured",
            ...(productionBootstrapUrl ? { url: productionBootstrapUrl } : {}),
            message: "This version has no configured online service bootstrap.",
          };
          publishPreparationState({ phase: "failed", purpose, url: productionBootstrapUrl, error: missing });
          return false;
        }

        // A cached config is useful offline only after it was re-verified above. A failed refresh is
        // visible, but does not block an already usable configuration.
        const pendingTransition = bootstrapClient?.pendingTransition(configuredFirebase.config?.projectId) ?? null;
        if (pendingTransition && bootstrapClient && resolved.config) {
          await applyEpochTransition(pendingTransition, {
            credentialStore,
            refreshTokenRef: MOBILE_FIREBASE_REFRESH_TOKEN_REF,
            bindingRef: MOBILE_ACCOUNT_BINDING_REF,
            deviceStore: mobileDeviceStore,
            markApplied: (epoch, projectId) => bootstrapClient.markEpochApplied(epoch, projectId),
            log,
          });
        }
        if (controller.signal.aborted) {
          publishPreparationState({ phase: "idle" });
          return false;
        }
        shared.mobileFirebase = resolved;
        mobileTransportDeps.config = shared.mobileFirebase.config;
        mobileTransportDeps.missingConfig = shared.mobileFirebase.missing;
        mobileTransportDeps.configRefusal = shared.mobileFirebase.refusal;
        if (shared.mobileFirebase.config) {
          accountClient = createAccountClient({ config: shared.mobileFirebase.config });
          authLink = resolveAuthLinkConfig({
            firebase: shared.mobileFirebase.config,
            environment: declaredEnvironment,
            env: process.env,
            firebaseRefusal: shared.mobileFirebase.refusal,
          });
          emailSignInBroker =
            authLink.config && accountClient
              ? new EmailSignInBroker({ authlink: authLink.config, client: accountClient })
              : null;
          const transport = createAccountTransport({
            config: shared.mobileFirebase.config,
            tokenFor: async (kind, signal): Promise<string> => {
              if (kind === "owner") return accountManager.tokenFor("owner", signal);
              return installationIdToken();
            },
          });
          accountManager.setOnlineServices({
            client: accountClient,
            transport,
            broker: emailSignInBroker,
            authLinkRefusal: authLink.refusal,
          });
        }
        onlineServicesReady = true;
        shared.startInstallationTokenRefresh?.();
        if (bindingSaysEnrolled(readInstallationBinding())) {
          // The local marker is positive evidence that this installation was previously enrolled.
          // Cache presence alone never starts Firebase or mints an anonymous identity.
          void accountManager.restoreFromInstallation();
        }
        if (error && usingVerifiedCache) {
          const retryAt = error.retryAfterMs === undefined ? undefined : Date.now() + error.retryAfterMs;
          publishPreparationState({
            phase: "cache-warning",
            purpose,
            url: productionBootstrapUrl,
            error,
            ...(retryAt === undefined ? {} : { retryAt }),
          });
        } else {
          publishPreparationState({ phase: "idle" });
        }
        return true;
      } catch (error) {
        if (controller.signal.aborted) {
          publishPreparationState({ phase: "idle" });
          return false;
        }
        const rawCode = (error as { code?: unknown } | null)?.code;
        const code = typeof rawCode === "string" && /^[A-Z0-9_]{2,32}$/.test(rawCode) ? rawCode : undefined;
        const storageFailure = code !== undefined && ["EACCES", "EPERM", "ENOSPC", "EROFS"].includes(code);
        log.warn("online service preparation failed", { code: code ?? "PREPARE_FAILED" });
        const failure: import("./mobile/bootstrap-client.js").BootstrapError = {
          stage: storageFailure ? "persist" : "verify",
          category: storageFailure ? "storage" : "verification",
          code: code ?? "PREPARE_FAILED",
          url: productionBootstrapUrl,
          message: storageFailure
            ? "The configuration could not be saved."
            : "The online service configuration could not be applied safely.",
        };
        publishPreparationState({
          phase: "failed",
          purpose: options.purpose ?? "refresh",
          url: productionBootstrapUrl,
          error: failure,
        });
        return false;
      } finally {
        options.signal?.removeEventListener("abort", abort);
        if (onlinePreparation === preparation) {
          onlinePreparation = null;
          onlinePreparationController = null;
        }
      }
    });
    onlinePreparation = preparation;
    return preparation;
  }
  let signInStartInFlight = false;
  function startCapturedSignIn(intent: NonNullable<typeof pendingSignInIntent>): void {
    signInPreparationGeneration += 1;
    const generation = signInPreparationGeneration;
    pendingSignInIntent = intent;
    shared.signInOwnerWindowId = intent.ownerWindowId;
    const controller = new AbortController();
    onlinePreparationController?.abort();
    // Detach the cancelled initialization immediately. Its late finally block is identity-checked
    // and cannot clear this newer promise.
    onlinePreparation = null;
    onlinePreparationController = controller;
    signInStartInFlight = true;
    void ensureOnlineServicesReady({ signal: controller.signal, purpose: "sign-in" })
      .then(async (ready) => {
        if (
          !ready ||
          controller.signal.aborted ||
          generation !== signInPreparationGeneration ||
          pendingSignInIntent !== intent ||
          shared.signInOwnerWindowId !== intent.ownerWindowId
        )
          return;
        // Consume before the first account/Firebase await. A retry after this point refreshes only the
        // config and can never send the same email twice.
        pendingSignInIntent = null;
        activeSignInIntent = intent;
        await accountManager.beginEmailSignIn(intent.email, intent.purpose, intent.offerId, intent.confirmationPhrase);
      })
      .catch((error: unknown) => {
        log.warn("could not start passwordless sign-in", {
          code: (error as { code?: string } | null)?.code ?? "SIGN_IN_START_FAILED",
        });
      })
      .finally(() => {
        if (generation === signInPreparationGeneration) {
          signInStartInFlight = false;
          activeSignInIntent = null;
        }
      });
  }
  function cancelOnlineBootstrap(): void {
    signInPreparationGeneration += 1;
    onlinePreparationGeneration += 1;
    onlinePreparationController?.abort();
    onlinePreparation = null;
    onlinePreparationController = null;
    pendingSignInIntent = null;
    signInStartInFlight = false;
    setOnlineBootstrapState({ phase: "idle" });
  }
  async function retryOnlineBootstrap(windowId?: string): Promise<void> {
    if (pendingSignInIntent) {
      if (pendingSignInIntent.ownerWindowId !== null && pendingSignInIntent.ownerWindowId !== windowId) return;
      const intent = pendingSignInIntent;
      startCapturedSignIn(intent);
      return;
    }
    if (!onlineServicesReady) {
      await ensureOnlineServicesReady({ purpose: "refresh" });
      return;
    }
    if (accountManager.state().auth !== undefined) return;
    if (
      (shared.onlineBootstrapState.phase === "failed" || shared.onlineBootstrapState.phase === "cache-warning") &&
      shared.onlineBootstrapState.retryAt !== undefined &&
      Date.now() < shared.onlineBootstrapState.retryAt
    )
      return;
    if (declaredEnvironment === "unresolved" || environmentMismatch) {
      await ensureOnlineServicesReady({ purpose: "refresh" });
      return;
    }
    // A cache-warning retry is an update check only. It never replays an email send or changes the
    // clients already serving this runtime; an accepted newer epoch is picked up at the next safe
    // activation (after restart).
    const controller = new AbortController();
    onlinePreparationController?.abort();
    onlinePreparationController = controller;
    const purpose = "refresh" as const;
    setOnlineBootstrapState({ phase: "downloading", purpose, url: productionBootstrapUrl });
    try {
      const result = await bootstrapClient?.refresh({ signal: controller.signal });
      if (controller.signal.aborted) return;
      const error = result?.error;
      if (error) {
        const retryAt = error.retryAfterMs === undefined ? undefined : Date.now() + error.retryAfterMs;
        setOnlineBootstrapState({
          phase: "cache-warning",
          purpose,
          url: productionBootstrapUrl,
          error,
          ...(retryAt === undefined ? {} : { retryAt }),
        });
      } else {
        setOnlineBootstrapState({ phase: "idle" });
      }
    } finally {
      if (onlinePreparationController === controller) onlinePreparationController = null;
    }
  }

  function startTokenRefresh(): void {
    shared.startInstallationTokenRefresh!();
  }

  return {
    cancelOnlineBootstrap,
    accountManager,
    ensureOnlineServicesReady,
    startTokenRefresh,
    stopTokenRefresh(): void {
      installationTokenRefresh?.stop();
      emailSignInBroker?.dispose();
    },
    api: {
      /** Wired by the IPC layer, which owns Electron's `shell`. See `_externalUrlOpener`. */
      setExternalUrlOpener(fn: (url: string) => Promise<void>): void {
        _externalUrlOpener = fn;
      },
      // --- account (plan §8.1) ---------------------------------------------------------------------
      //
      // Thin: every decision is the AccountManager's, and every one of these returns either nothing or
      // a small, already-safe value. Notably NOT among them: anything that returns a URL, a token or a
      // password.
      getAccountState() {
        return accountUiState();
      },
      /** QA bootstrap evidence only: claim presence and the already-sanitized account summary. */
      async accountBootstrapDiagnostics(refresh = false) {
        if (process.env.STRIDETERM_ENV !== "qa" || process.env.STRIDETERM_QA_HEADLESS_ACCOUNT_BOOTSTRAP !== "1") {
          throw new Error("QA bootstrap diagnostics are disabled");
        }
        const state = accountManager.state();
        let entitlementIdPresent = false;
        let issuerPresent = false;
        let notAfterValid = false;
        const config = shared.mobileFirebase.config;
        if (config) {
          try {
            if (refresh) await ensureInstallationRestClient(config).refreshSession();
            const token = (await ensureInstallationRestClient(config).currentSession()).idToken;
            const payload = JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf8")) as {
              entitlementId?: unknown;
              entitlementIssuer?: unknown;
              entitlementNotAfter?: unknown;
            };
            entitlementIdPresent = typeof payload.entitlementId === "string" && payload.entitlementId.length > 0;
            issuerPresent = typeof payload.entitlementIssuer === "string" && payload.entitlementIssuer.length > 0;
            notAfterValid =
              typeof payload.entitlementNotAfter === "number" &&
              Number.isInteger(payload.entitlementNotAfter) &&
              payload.entitlementNotAfter > Date.now();
          } catch {
            // The response remains a fixed false/absent shape; token parsing failures expose no text.
          }
        }
        return {
          phase: state.phase,
          lastError: state.lastError ?? null,
          installationRegistered: state.installationRegistered,
          entitlementState: state.entitlement?.state ?? null,
          entitlementSource: state.entitlement?.source ?? null,
          entitlementNotAfterPresent: typeof state.entitlement?.notAfter === "number",
          entitlementIdPresent,
          issuerPresent,
          notAfterValid,
          entitlementClaimsUsable: entitlementIdPresent && issuerPresent && notAfterValid,
        };
      },
      /**
       * Starts a passwordless sign-in and RETURNS QUICKLY.
       *
       * Deliberately not a long-running IPC call that resolves when the person opens the link (plan §8,
       * Fáze 3): a call held open for fifteen minutes cannot be cancelled, cannot be resent, and dies
       * with the window that made it. What continues the flow is the account-state event every window
       * already subscribes to.
       */
      accountBeginSignIn(
        email: string,
        purpose: SignInPurpose,
        offerId?: string,
        windowId?: string,
        confirmationPhrase?: string,
      ) {
        if (!normalizeAuthEmail(email)) return Promise.reject(new AccountManagerError("invalid-email"));
        const sameIntent = (intent: NonNullable<typeof pendingSignInIntent>) =>
          normalizeAuthEmail(intent.email) === normalizeAuthEmail(email) &&
          intent.purpose === purpose &&
          intent.offerId === offerId &&
          intent.confirmationPhrase === confirmationPhrase;
        if (signInStartInFlight && activeSignInIntent && sameIntent(activeSignInIntent)) return Promise.resolve();
        if (pendingSignInIntent && sameIntent(pendingSignInIntent)) {
          if (shared.onlineBootstrapState.phase !== "failed") return Promise.resolve();
          startCapturedSignIn(pendingSignInIntent);
          return Promise.resolve();
        }
        if (pendingSignInIntent || onlinePreparationController) cancelOnlineBootstrap();
        // The owner is recorded BEFORE the attempt starts, so a window that closes while the request is
        // still in flight is still recognised as the one that owns it.
        startCapturedSignIn({
          email,
          purpose,
          ...(offerId === undefined ? {} : { offerId }),
          ...(confirmationPhrase === undefined ? {} : { confirmationPhrase }),
          ownerWindowId: windowId ?? null,
        });
        return Promise.resolve();
      },
      accountRetryOnlineBootstrap(windowId?: string) {
        return retryOnlineBootstrap(windowId);
      },
      accountCancelOnlineBootstrap(windowId?: string) {
        if (
          pendingSignInIntent &&
          pendingSignInIntent.ownerWindowId !== null &&
          pendingSignInIntent.ownerWindowId !== windowId
        )
          return;
        cancelOnlineBootstrap();
      },
      accountConfirmSignIn() {
        return accountManager.confirmEmailSignIn();
      },
      accountResendSignIn() {
        return accountManager.resendEmailSignIn();
      },
      accountCancelSignIn() {
        cancelOnlineBootstrap();
        shared.signInOwnerWindowId = null;
        accountManager.cancelEmailSignIn();
      },
      /**
       * The OWNING account panel has been closed — end its flow, and nobody else's (F09).
       *
       * Distinct from `accountCancelSignIn` because the two are different acts by different parties.
       * A cancel is a person pressing a button and is about whatever is on screen; this is a dialog
       * going away, and it must only end the flow that dialog STARTED. Every window renders the same
       * attempt, so closing a second window — or a panel that never began a sign-in — leaves the link
       * somebody may be about to open on their phone exactly where it was.
       *
       * The window id is the ownership key, the same one `removeWindowSlot` compares: only one account
       * panel exists per window, so its closing and the window's closing name the same owner.
       */
      accountReleaseSignInFlow(windowId?: string) {
        if (shared.signInOwnerWindowId === null || windowId === undefined || shared.signInOwnerWindowId !== windowId)
          return;
        if (pendingSignInIntent && pendingSignInIntent.ownerWindowId === windowId) {
          cancelOnlineBootstrap();
          shared.signInOwnerWindowId = null;
          return;
        }
        // THE OWNERSHIP IS NOT CONSUMED WHEN A LINK IS STILL WAITING. It used to be cleared here
        // unconditionally, which was right while this call ended the flow: the flow was over, so there
        // was nothing left to own. Now that a waiting attempt survives the panel, clearing it would
        // mean the panel could be reopened and closed again without ever releasing the retention that
        // the eventual confirmation creates — the one thing F09 is for.
        if (accountManager.state().auth === undefined) shared.signInOwnerWindowId = null;
        // `releaseSignInPanel` releases the retention and every in-flight operation, and KEEPS an
        // attempt that is still waiting for somebody to open its link. Reading the link means leaving
        // this dialog, so cancelling here made the flow unfinishable by doing what it asks.
        accountManager.releaseSignInPanel();
      },
      /**
       * The manual fallback. The link text reaches this ONE method and goes no further: it is not
       * broadcast, not persisted and not logged (see `logger.ts`'s redaction, which covers it in case
       * something else ever passes it on).
       */
      accountSubmitSignInLink(link: string) {
        accountManager.submitSignInLink(link);
      },
      async accountBootstrapExternalSignIn(email: string, link: string) {
        if (!(await ensureOnlineServicesReady({ purpose: "sign-in" }))) return;
        return accountManager.bootstrapExternalSignIn(email, link);
      },
      async accountBootstrapExternalDeletion(email: string, link: string, confirmationPhrase: string) {
        if (!(await ensureOnlineServicesReady({ purpose: "sign-in" }))) return;
        return accountManager.bootstrapExternalDeletion(email, link, confirmationPhrase);
      },
      accountChangeLoginEmail(email: string) {
        return accountManager.requestLoginEmailChange(email);
      },
      accountClearPendingEmailChange() {
        accountManager.clearPendingEmailChange();
      },
      accountDismissOwnerEmailNotice() {
        accountManager.dismissOwnerEmailNotice();
      },
      accountDismissRecoveryRefused(answer: "register" | "back") {
        accountManager.dismissRecoveryRefused(answer);
      },
      accountEnrolInstallation(mode: "register" | "recover-uid", pairHints: string[]) {
        return accountManager.enrolThisInstallation(mode, pairHints);
      },
      accountStartTrial() {
        return accountManager.startTrial();
      },
      accountRefreshOverview() {
        return accountManager.refreshOverview();
      },
      /** Answers only whether it opened or is pending — never the URL it opened. */
      accountOpenCheckout(offerId: string) {
        return accountManager.openCheckout(offerId);
      },
      /** Main-process IPC uses this only to copy the still-valid link; it never crosses into a renderer. */
      accountCheckoutUrlForCopy(offerId: string) {
        return accountManager.checkoutUrlForCopy(offerId);
      },
      accountOpenBillingPortal() {
        return accountManager.openBillingPortal();
      },
      accountRevoke(kind: "installation" | "mobile-device" | "pair" | "account-wide", targetId?: string) {
        return accountManager.revoke(kind, targetId);
      },
      accountAcknowledgeNotice(noticeId: string) {
        return accountManager.acknowledgeNotice(noticeId);
      },
      accountSignOutInstallation(disconnect: boolean) {
        return accountManager.signOutInstallation({ disconnect });
      },
      accountDelete(confirmationPhrase: string) {
        return accountManager.deleteAccount(confirmationPhrase);
      },
      /** Opt-in. Answers with the reference to quote; the report itself never comes back. */
      accountSubmitDiagnostics(note?: string) {
        return accountManager.submitDiagnostics(note);
      },
      /**
       * The same document, for when the upload is not available: no account bound yet, no network, or
       * a refusal. The renderer saves it through the existing native save dialog.
       */
      accountExportDiagnostics(note?: string) {
        return accountManager.exportDiagnostics(note);
      },
      /** Called when the server's token-refresh marker moves: new token, then re-read the page. */
      accountClaimsChanged() {
        return accountManager.onClaimsChanged();
      },
    },
  };
}
