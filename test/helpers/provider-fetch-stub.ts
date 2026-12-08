/**
 * Routing `fetch` stub for the provider API tests (GitLab, and any provider that wants to drop its
 * private copy). A route matches by HTTP method and a URL regex; the first matching route answers.
 * Responses are real `Response` objects, so headers, `.json()`, `.text()` and streaming `.body` behave
 * as they do in production. Every call is recorded. A call that matches no route throws, so a test can
 * never pass because the code under test quietly asked for something nobody planned for.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export interface StubResponse {
  status?: number;
  headers?: Record<string, string>;
  /** Serialised as JSON (content-type: application/json). */
  json?: unknown;
  /** Raw body; wins over `json`. A `ReadableStream` / `Uint8Array` is passed through as-is. */
  body?: string | Uint8Array | ReadableStream<Uint8Array>;
}

export interface RecordedCall {
  url: string;
  method: string;
  /** Header names lower-cased. */
  headers: Record<string, string>;
  /** Parsed JSON when the body was JSON, the raw string otherwise, `undefined` for no body. */
  body: unknown;
  redirect?: RequestRedirect;
  signal?: AbortSignal | null;
}

export type StubHandler = (call: RecordedCall, match: RegExpMatchArray) => StubResponse | Promise<StubResponse>;

export interface StubRoute {
  /** Upper-case HTTP method; any when omitted. */
  method?: string;
  /** Tested against the full request URL. */
  match: RegExp;
  respond: StubResponse | StubHandler;
}

function toResponse(spec: StubResponse): Response {
  const status = spec.status ?? 200;
  const headers = new Headers(spec.headers);
  let payload: BodyInit | null = null;
  if (spec.body !== undefined) payload = spec.body as BodyInit;
  else if (spec.json !== undefined) {
    payload = JSON.stringify(spec.json);
    if (!headers.has("content-type")) headers.set("content-type", "application/json");
  }
  // 204/205/304 must not carry a body.
  if (status === 204 || status === 205 || status === 304) payload = null;
  return new Response(payload, { status, headers });
}

function headersToRecord(init: HeadersInit | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  new Headers(init).forEach((value, name) => {
    out[name.toLowerCase()] = value;
  });
  return out;
}

export function createProviderFetchStub(initialRoutes: StubRoute[] = []) {
  const routes: StubRoute[] = [...initialRoutes];
  const calls: RecordedCall[] = [];

  const fetchStub = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = input instanceof Request ? input.url : String(input);
    const method = (init?.method || (input instanceof Request ? input.method : "GET")).toUpperCase();
    let body: unknown;
    if (typeof init?.body === "string") {
      try {
        body = JSON.parse(init.body);
      } catch {
        body = init.body;
      }
    }
    const call: RecordedCall = {
      url,
      method,
      headers: headersToRecord(init?.headers),
      body,
      redirect: init?.redirect,
      signal: init?.signal,
    };
    calls.push(call);
    for (const route of routes) {
      if (route.method && route.method.toUpperCase() !== method) continue;
      const match = url.match(route.match);
      if (!match) continue;
      const spec = typeof route.respond === "function" ? await route.respond(call, match) : route.respond;
      return toResponse(spec);
    }
    throw new Error(`provider-fetch-stub: no route for ${method} ${url}`);
  }) as typeof globalThis.fetch;

  return {
    fetch: fetchStub,
    calls,
    /** Add a route; routes added later are tried after the earlier ones. */
    on(route: StubRoute) {
      routes.push(route);
      return this;
    },
    /** Add a route that is tried BEFORE all existing ones (override an earlier answer). */
    prepend(route: StubRoute) {
      routes.unshift(route);
      return this;
    },
    callsTo(match: RegExp, method?: string): RecordedCall[] {
      return calls.filter((c) => match.test(c.url) && (!method || c.method === method.toUpperCase()));
    },
  };
}

export type ProviderFetchStub = ReturnType<typeof createProviderFetchStub>;

const FIXTURE_DIR = new URL("../fixtures/gitlab-api/", import.meta.url);

/**
 * A GitLab API fixture's payload. Every file is `{ _source, _accessed, _label, data }`; `_label` says
 * whether it is `docs-derived` (shape from docs.gitlab.com, synthetic values) or recorded from a live instance.
 */
export function loadGitLabFixture<T = unknown>(name: string): T {
  const file = fileURLToPath(new URL(`${name}.json`, FIXTURE_DIR));
  const parsed = JSON.parse(readFileSync(file, "utf8")) as { data: T };
  return parsed.data;
}
