import { afterEach, describe, expect, test, vi } from "vitest";

const mount = vi.fn();
const createTransport = vi.fn(() => ({}));
const store = () => ({ init: vi.fn(), attach: vi.fn(), refreshState: () => Promise.resolve() });

vi.mock("vue", async (importOriginal) => ({
  ...(await importOriginal<typeof import("vue")>()),
  createApp: () => ({ use: vi.fn(), provide: vi.fn(), mount }),
}));
vi.mock("./App.vue", () => ({ default: {} }));
vi.mock("./transport.js", () => ({ createTransport }));
vi.mock("./stores/app.js", () => ({ useAppStore: store }));
vi.mock("./stores/terminal.js", () => ({ useTerminalStore: store }));
vi.mock("./stores/git-ui.js", () => ({ useGitUiStore: store }));
vi.mock("./stores/azure-pipelines.js", () => ({ useAzurePipelinesStore: store }));
vi.mock("./stores/account.js", () => ({ useAccountStore: store }));
vi.mock("./stores/notifications.js", () => ({ useNotificationStore: vi.fn() }));
vi.mock("./lib/vue-error-handler.js", () => ({ installVueErrorHandler: vi.fn() }));
vi.mock("./lib/form-validation.js", () => ({ installFormValidationFeedback: vi.fn() }));
vi.mock("./lib/canvas-font-shim.js", () => ({ installCanvasFontShim: vi.fn() }));

async function boot(status: number) {
  window.location.hash = "#mobileTicket=abc&mobileSecret=s3cr3t";
  let answer!: (_: Response) => void;
  const fetchSpy = vi.fn(() => new Promise<Response>((resolve) => (answer = resolve)));
  vi.stubGlobal("fetch", fetchSpy);
  vi.resetModules();
  // A computed specifier keeps the entry point, with its CSS import, out of the test typecheck project.
  const entry = "./main.js";
  await import(/* @vite-ignore */ entry);
  expect(fetchSpy).toHaveBeenCalledTimes(1);
  // Nothing that could talk to the server exists before the exchange has answered.
  expect(createTransport).not.toHaveBeenCalled();
  answer({ ok: status < 300, status } as Response);
}

describe("main.ts after a mobile ticket exchange", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.clearAllMocks();
    window.location.hash = "";
    delete window.StridetermHost;
  });

  test("mounts the app in the same document once the cookie is set", async () => {
    await boot(204);

    await vi.waitFor(() => expect(mount).toHaveBeenCalledWith("#app"));
    expect(createTransport).toHaveBeenCalledTimes(1);
    expect(window.location.hash).toBe("");
  });

  test("does not mount when the exchange is refused", async () => {
    const postMessage = vi.fn();
    window.StridetermHost = { postMessage };

    await boot(401);

    await vi.waitFor(() => expect(postMessage).toHaveBeenCalled());
    expect(createTransport).not.toHaveBeenCalled();
    expect(mount).not.toHaveBeenCalled();
  });
});
