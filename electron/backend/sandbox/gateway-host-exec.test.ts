import http from "node:http";
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { SandboxGateway, type HostExecResult, type HostExecSink, type SandboxGatewayOptions } from "./gateway.js";
import type { RegistryAudit } from "./registry-audit.js";

function post(port: number, path: string, body: string, method = "POST") {
  return new Promise<{ status: number; body: string; headers: http.IncomingHttpHeaders }>((resolve, reject) => {
    const req = http.request(
      { host: "127.0.0.1", port, method, path, headers: { "content-type": "application/json" } },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () =>
          resolve({ status: res.statusCode || 0, body: Buffer.concat(chunks).toString(), headers: res.headers }),
        );
      },
    );
    req.on("error", reject);
    req.end(body);
  });
}

describe("gateway host-exec route", () => {
  let gateway: SandboxGateway;
  let port: number;
  let capability: string;
  let finish: ReturnType<typeof vi.fn>;
  let begin: ReturnType<typeof vi.fn>;
  let run: Mock<NonNullable<SandboxGatewayOptions["runHostCommand"]>>;

  async function start(options: { withRunner?: boolean; maxBytes?: number } = {}) {
    finish = vi.fn();
    begin = vi.fn(() => finish);
    const audit = { begin: vi.fn(), end: vi.fn(), flush: vi.fn(), beginOperation: begin } as unknown as RegistryAudit;
    gateway = new SandboxGateway({
      audit,
      resolveRegistry: () => null,
      maxHostExecBodyBytes: options.maxBytes,
      ...(options.withRunner === false ? {} : { runHostCommand: (...args) => run(...args) }),
    });
    capability = gateway.registerSession({ sessionId: "s1", profileId: "default", workspaceId: "w1", brokers: {} });
    port = await gateway.listenTcp("127.0.0.1");
  }

  beforeEach(() => {
    run = vi.fn(async (_session, _body, _signal, sink: HostExecSink): Promise<HostExecResult> => {
      sink.write({ o: Buffer.from("hi").toString("base64") });
      sink.write({ exit: 0 });
      return { outcome: "exited", exitCode: 0, bytes: 2 };
    });
  });
  afterEach(() => gateway.close());

  it("streams NDJSON frames, passing the session and the parsed body, and finishes the audit row with the exit code", async () => {
    await start();
    const response = await post(port, `/broker/${capability}/host-exec`, JSON.stringify({ name: "admin", args: [] }));
    expect(response.status).toBe(200);
    expect(response.headers["content-type"]).toMatch(/application\/x-ndjson/u);
    expect(
      response.body
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line)),
    ).toEqual([{ o: "aGk=" }, { exit: 0 }]);
    expect(run.mock.calls[0][0]).toMatchObject({ sessionId: "s1", workspaceId: "w1" });
    expect(run.mock.calls[0][1]).toEqual({ name: "admin", args: [] });
    expect(begin).toHaveBeenCalledWith(
      expect.objectContaining({ route: "host-exec", method: "POST", workspaceId: "w1" }),
    );
    expect(finish).toHaveBeenCalledWith({ status: 200, bytes: 2, exitCode: 0 });
  });

  it("records the intent first and runs nothing when it cannot", async () => {
    await start();
    begin.mockReturnValueOnce(null);
    const response = await post(port, `/broker/${capability}/host-exec`, "{}");
    expect(response.status).toBe(503);
    expect(run).not.toHaveBeenCalled();
  });

  it("answers 404 to an unknown capability, extra path segments, or when no runner is wired", async () => {
    await start();
    expect((await post(port, "/broker/nope/host-exec", "{}")).status).toBe(404);
    expect((await post(port, `/broker/${capability}/host-exec/more`, "{}")).status).toBe(404);
    await gateway.close();
    await start({ withRunner: false });
    expect((await post(port, `/broker/${capability}/host-exec`, "{}")).status).toBe(404);
    expect(begin).not.toHaveBeenCalled();
  });

  it("allows POST only", async () => {
    await start();
    const response = await post(port, `/broker/${capability}/host-exec`, "", "GET");
    expect(response.status).toBe(405);
    expect(response.headers.allow).toBe("POST");
    expect(run).not.toHaveBeenCalled();
  });

  it("refuses a body over the cap and a body that is not JSON, running nothing", async () => {
    await start({ maxBytes: 64 });
    const big = await post(port, `/broker/${capability}/host-exec`, JSON.stringify({ stdin: "a".repeat(200) })).catch(
      (error: NodeJS.ErrnoException) => ({ status: error.code === "ECONNRESET" ? 413 : 0 }),
    );
    expect(big.status).toBe(413);
    expect((await post(port, `/broker/${capability}/host-exec`, "not json")).status).toBe(400);
    expect(run).not.toHaveBeenCalled();
    expect(finish).toHaveBeenCalledWith(expect.objectContaining({ status: 413 }));
    expect(finish).toHaveBeenCalledWith(expect.objectContaining({ status: 400 }));
  });

  it("maps a refusal to 403 and a failure to status 0 in the audit row", async () => {
    await start();
    run.mockImplementationOnce(async (_s, _b, _sig, sink: HostExecSink) => {
      sink.write({ error: "no" });
      return { outcome: "refused", exitCode: null, bytes: 0 };
    });
    await post(port, `/broker/${capability}/host-exec`, "{}");
    expect(finish).toHaveBeenLastCalledWith({ status: 403, bytes: 0, exitCode: null });
    run.mockImplementationOnce(async () => ({ outcome: "failed", exitCode: null, bytes: 1 }));
    await post(port, `/broker/${capability}/host-exec`, "{}");
    expect(finish).toHaveBeenLastCalledWith({ status: 0, bytes: 1, exitCode: null });
  });

  it("signals the runner when the client closes before the command ended", async () => {
    await start();
    let signalled: AbortSignal | undefined;
    const ended = new Promise<void>((resolve) => {
      run.mockImplementationOnce(async (_s, _b, signal: AbortSignal, sink: HostExecSink) => {
        signalled = signal;
        sink.write({ o: "AA==" });
        await new Promise<void>((done) => signal.addEventListener("abort", () => done(), { once: true }));
        resolve();
        return { outcome: "failed", exitCode: null, bytes: 1 };
      });
    });
    const req = http.request({ host: "127.0.0.1", port, method: "POST", path: `/broker/${capability}/host-exec` });
    req.on("error", () => undefined);
    req.on("response", (response) => {
      response.once("data", () => req.destroy());
    });
    req.end("{}");
    await ended;
    expect(signalled?.aborted).toBe(true);
    await vi.waitFor(() => expect(finish).toHaveBeenCalled());
  });

  it("does not leak a runner exception as output", async () => {
    await start();
    run.mockImplementationOnce(async () => {
      throw new Error("secret detail");
    });
    const response = await post(port, `/broker/${capability}/host-exec`, "{}");
    expect(response.body).not.toMatch(/secret detail/u);
    expect(JSON.parse(response.body.trim())).toEqual({ error: "The host command could not be run." });
    expect(finish).toHaveBeenCalledWith(expect.objectContaining({ status: 0 }));
  });
});
