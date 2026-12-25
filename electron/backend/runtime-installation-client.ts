import {
  type InstallationBindingState,
  parseInstallationBinding,
  type InstallationBindingMarker,
  newIdentityIsRefused,
} from "./account/account-binding.js";
import { createMobileRegistrationOnboarding } from "./mobile/registration-onboarding.js";
import type { AppState } from "../shared/types/state.js";
import { resolveMobileFirebaseConfig, type MobileFirebaseConfig } from "./mobile/mobile-firebase-config.js";
import { FUNCTIONS_REGION } from "./mobile/mobile-rtdb-paths.js";
import { bootstrapEnvironmentFor, BOOTSTRAP_ENV_VARS, bootstrapTrustSet } from "./mobile/bootstrap-trust.js";
import { bindDataDirToEnvironment } from "./mobile/data-dir-environment.js";
import type { BootstrapEnvironment } from "./mobile/control-plane-bootstrap.js";
import { createControlPlaneBootstrapClient, resolveBootstrapFirebaseConfig } from "./mobile/bootstrap-client.js";
import { createMobileFirebaseRestClient } from "./mobile/mobile-firebase-rest.js";
import type { RuntimeSharedState } from "./runtime-shared-state.js";
import { getLogger } from "./logger.js";

const log = getLogger("runtime");

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Untyped = any;

export interface RuntimeInstallationClientCtx {
  credentialStore: Untyped;
  mobileSecureStorageAvailable: () => boolean;
  store: Untyped;
  broadcastState: () => void;
  shared: RuntimeSharedState;
  reconfigureMobile: (state?: AppState) => Promise<void>;
  userDataPath: string;
}

export function createRuntimeInstallationClient(ctx: RuntimeInstallationClientCtx) {
  const {
    credentialStore,
    mobileSecureStorageAvailable,
    store,
    broadcastState,
    shared,
    reconfigureMobile,
    userDataPath,
  } = ctx;
  // The real, Firebase-backed transport (mobile-firebase-transport-rest.ts). Its configuration
  // comes from the environment — no project id, API key or database URL is compiled in — and an
  // install with none set still gets the real transport: it simply reports a
  // MobileFirebaseNotConfiguredError from connect(), which surfaces in Remote Access -> Mobile as
  // `lastError` alongside the exact variable names to set. The in-memory fake is a test double
  // only; tests inject it through `dependencies.createMobileFirebaseTransport`.
  //
  // The Auth refresh token is the one piece of session material that has to outlive the process
  // (Firebase Auth's own persistence does not work headlessly — strideterm-mobile ADR 0009), so
  // it goes into the same credential store as the device private key above, never onto disk in
  // the clear.
  const MOBILE_FIREBASE_REFRESH_TOKEN_REF = "mobile:firebase-refresh-token";
  /**
   * The DURABLE, LOCAL record that this installation is enrolled in an account.
   *
   * F12. `isAccountBound` used to read `accountManager.state().installationRegistered`, which starts
   * false and is only ever learned from the server overview — read with the very refresh token whose
   * validity is in question. On the one start-up that matters, the one where that token has been
   * rejected, the guard therefore answered "not bound" and the REST client signed in anonymously,
   * minting a NEW uid: the value the account's `installations` row, every pair membership and the
   * server's `accountByUid` index are keyed by. An ordinary network outage produced the same false
   * answer. Beside the credential it protects, in the same store, because that is the only place that
   * survives a restart without asking anybody.
   */
  const MOBILE_ACCOUNT_BINDING_REF = "mobile:account-binding";
  const MOBILE_REGISTRATION_ONBOARDING_REF = "mobile:relay-registration-configured";
  /**
   * The marker as a STATE, not a boolean (G13 — see `account-binding.ts`). A store that cannot be
   * read answers `unknown`, which the guard below treats exactly like `absent`: the identity is kept
   * and the recovery path is offered. The old read answered `false` here and called that conservative;
   * in the guard it consumes, `false` was the one answer that released the identity.
   */
  const readInstallationBinding = (): InstallationBindingState => {
    try {
      return parseInstallationBinding(credentialStore.getSecret(MOBILE_ACCOUNT_BINDING_REF));
    } catch {
      return "unknown";
    }
  };
  const registrationOnboarding = createMobileRegistrationOnboarding({
    readMarker: () => credentialStore.getSecret(MOBILE_REGISTRATION_ONBOARDING_REF),
    writeMarker: (value) => credentialStore.setSecret(MOBILE_REGISTRATION_ONBOARDING_REF, value),
    clearMarker: () => credentialStore.deleteSecret(MOBILE_REGISTRATION_ONBOARDING_REF),
    enable: async () => {
      if (!mobileSecureStorageAvailable()) {
        log.warn("mobile not enabled after account registration: secure storage is unavailable");
        return;
      }
      await store.mutate("mobile:registration-onboarding", (draft: AppState) => {
        draft.settings.integrations.mobile.enabled = true;
        draft.settings.integrations.mobile.relay.enabled = true;
      });
      broadcastState();
      if (shared.mobileRuntimeInitialized) {
        void reconfigureMobile().catch(() => {
          log.warn("could not reconfigure mobile after account registration", { reason: "reconfigure-failed" });
        });
      }
    },
  });
  const writeInstallationBinding = async (marker: InstallationBindingMarker): Promise<void> => {
    await credentialStore.setSecret(MOBILE_ACCOUNT_BINDING_REF, marker);
    if (marker === "none") {
      await registrationOnboarding.unbound();
    } else if (marker === "bound") {
      await registrationOnboarding.bound();
    }
  };
  const configuredFirebase = resolveMobileFirebaseConfig(process.env, FUNCTIONS_REGION);
  // THE SIGNED BOOTSTRAP (plan §8.1). An already-installed build has to be able to follow a recovery
  // into a different Firebase project without waiting for a new release, so a verified envelope wins
  // over what this build was configured with.
  //
  // ORDER, AND WHY IT IS THIS WAY ROUND. The envelope is signed by a key this build contains and
  // carries a monotonically increasing epoch, so it is the more authoritative of the two — an
  // operator who has published one is saying "the endpoints have moved", and an install that
  // preferred its own environment would be the one install that never got the message. A build with
  // no bootstrap configured, or one that has never accepted an envelope, is unchanged: it uses the
  // configuration it has, which is exactly today's behaviour.
  //
  // THE ENVIRONMENT IS DECLARED, NOT INFERRED FROM WHERE THE FILES ARE (F11). `bootstrapEnvironmentFor`
  // reads `STRIDETERM_ENV` and nothing else; it no longer answers `dev` merely because
  // `STRIDETERM_DATA_DIR` is set, which is a statement about this installation's own directory and not
  // about which remote backend it talks to, and it no longer derives anything from a project id.
  const declaredEnvironment = bootstrapEnvironmentFor(process.env);
  if (configuredFirebase.refusal) {
    // A COMPLETE AND CONTRADICTORY configuration (R06): nothing mobile is built on it, and a new
    // owner sign-in is unavailable with this as its reason. The line names the variables, not values.
    log.warn(`account: the mobile Firebase configuration is refused — ${configuredFirebase.refusal.detail}`);
  }
  if (declaredEnvironment === "unresolved") {
    log.warn(
      `account: ${BOOTSTRAP_ENV_VARS.environment} names an environment this build does not know; a new owner sign-in is unavailable and this desktop keeps whatever enrolment it already has`,
    );
  }
  // THE DATA DIRECTORY IS BOUND TO ONE ENVIRONMENT (plan §3.3). Checked only for a RESOLVED
  // declaration — `"unresolved"` is not a real environment, and binding a fresh directory to the
  // fail-closed prod substitute below over a transient misconfiguration would lock it there
  // permanently. See `data-dir-environment.ts` for why the binding is never healed automatically.
  const dataDirBinding =
    declaredEnvironment === "unresolved" ? null : bindDataDirToEnvironment(userDataPath, declaredEnvironment);
  const environmentMismatch = dataDirBinding?.mismatch ?? null;
  if (environmentMismatch) {
    log.warn(
      `account: this data directory is bound to '${environmentMismatch.boundTo}'; ${BOOTSTRAP_ENV_VARS.environment}='${declaredEnvironment}' is refused rather than reusing its bootstrap state or mobile credentials — use a separate --data-dir for a '${declaredEnvironment}' profile`,
    );
  }
  // AN UNRESOLVED DECLARATION IS TREATED AS PROD FOR THE TRUST SET, which is the strictest of the
  // four and the fail-closed direction: the prod trust set is the one that ignores the environment
  // entirely, so a misconfigured install cannot inject its own bootstrap keys. The auth broker is
  // refused outright (see `resolveAuthLinkConfig`), so nothing signs in either.
  const bootstrapEnvironment: BootstrapEnvironment =
    declaredEnvironment === "unresolved" ? "prod" : declaredEnvironment;
  const bootstrapTrust = bootstrapTrustSet(bootstrapEnvironment, process.env);
  // NO CLIENT AT ALL ON A MISMATCH. Constructing one would read `control-plane-bootstrap.json` —
  // the OTHER environment's epoch floor — from this very directory; skipping it entirely is what
  // makes "never inherits ... epoch floor" (plan §3.3) true by construction rather than by a check
  // somebody has to remember to add at every read site.
  const bootstrapClient = environmentMismatch
    ? null
    : createControlPlaneBootstrapClient({
        stateDir: userDataPath,
        environment: bootstrapEnvironment,
        url: bootstrapTrust.url,
        trust: bootstrapTrust,
      });
  // Re-verify local state at launch, without contacting the bootstrap host. A cache is local data,
  // not permission to start online services; the first fetch happens only when an online feature is
  // activated below.
  const bootstrapEnvelope = bootstrapClient?.currentVerified() ?? null;
  shared.mobileFirebase = environmentMismatch
    ? {
        config: null,
        missing: [] as string[],
        refusal: {
          reason: "environment-mismatch" as const,
          detail:
            `this data directory is bound to '${environmentMismatch.boundTo}', and ${BOOTSTRAP_ENV_VARS.environment} ` +
            `declares '${declaredEnvironment}' — a data directory holds one environment's state (plan §3.3). ` +
            `Use a separate data directory for a '${declaredEnvironment}' profile.`,
        },
      }
    : resolveBootstrapFirebaseConfig(configuredFirebase, bootstrapEnvelope, FUNCTIONS_REGION);
  /**
   * The installation's own Firebase session, created once and shared.
   *
   * IT IS NOT A MOBILE FEATURE, AND TYING IT TO ONE WAS A BUG. This client used to be born only
   * inside the pairing transport's lazy `createClient`, which the transport reaches on its first
   * real use — that is, when somebody turns Mobile ON. But `beginInstallationRegistration` and
   * `completeInstallationRegistration` authenticate as the INSTALLATION, never as the owner, so
   * registering this computer needed a session that only existed if an unrelated checkbox happened
   * to be ticked. With Mobile off, enrolment reached `installationIdToken()`, found `null`, and threw
   * a bare `Error` — which nothing maps, so the account flow reported `unknown` and the UI said
   * nothing at all.
   *
   * Memoised rather than eager: the account flow is what brings it up, on the first call that needs
   * it, so a desktop that never signs in still opens no Firebase session. The pairing transport gets
   * the SAME instance, because two anonymous sessions would be two uids for one machine — and that
   * uid is what the account's `installations` row and every pair membership are keyed by.
   */
  const ensureInstallationRestClient = (config: MobileFirebaseConfig) => {
    shared.installationRestClient ??= createMobileFirebaseRestClient({
      config,
      credentialStore,
      refreshTokenRef: MOBILE_FIREBASE_REFRESH_TOKEN_REF,
      // The guard on the anonymous fallback: an account-bound installation must not answer a
      // rejected refresh token by minting a new uid, because that uid is what the account's
      // `installations` row and every pair membership are keyed by.
      //
      // THE DURABLE MARKER FIRST (F12), AND IT FAILS CLOSED (G13). The manager's state starts false
      // and is learned from a server read that this very failure prevents, so on a cold start with a
      // rejected token it could only ever answer "not bound". The marker is the one answer that does
      // not depend on the credential being asked about — and only a marker that positively says
      // `none` (the server answered "not bound", or the machine was signed out) releases the
      // identity. An intent left by a crashed enrolment, a marker that could not be read, or one an
      // older build never wrote all KEEP it. See `account-binding.ts`.
      isAccountBound: () =>
        newIdentityIsRefused(
          readInstallationBinding(),
          shared.accountManagerRef?.state().installationRegistered === true,
        ),
      isPositivelyBound: () => {
        const binding = readInstallationBinding();
        return binding === "bound" || shared.accountManagerRef?.state().installationRegistered === true;
      },
    });
    shared.startInstallationTokenRefresh?.();
    return shared.installationRestClient;
  };

  return {
    ensureInstallationRestClient,
    declaredEnvironment,
    MOBILE_FIREBASE_REFRESH_TOKEN_REF,
    MOBILE_ACCOUNT_BINDING_REF,
    MOBILE_REGISTRATION_ONBOARDING_REF,
    readInstallationBinding,
    writeInstallationBinding,
    bootstrapTrust,
    environmentMismatch,
    bootstrapClient,
    configuredFirebase,
    registrationOnboarding,
  };
}
