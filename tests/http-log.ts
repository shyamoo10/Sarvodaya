import type { Test } from 'supertest';

/**
 * Prints every HTTP request the test suite makes, with the data sent and the
 * response that came back. It is on by default so `npm test` shows what each
 * test actually did; set `TEST_HTTP_LOG=off` for the quiet output.
 */

/** Longest request/response body printed before it is cut short. */
const MAX_BODY_CHARS = 4_000;

/** The HTTP verbs supertest offers on its request agent. */
const METHODS = ['get', 'post', 'put', 'patch', 'delete', 'options', 'head'] as const;

export function isHttpLogEnabled(): boolean {
  const flag = (process.env.TEST_HTTP_LOG ?? 'on').trim().toLowerCase();
  return !['off', '0', 'false', 'no'].includes(flag);
}

/**
 * Wraps a supertest agent so every request made through it is logged, without
 * touching any test: `api()` in helpers.ts passes the agent through here.
 */
export function withHttpLog<T extends object>(agent: T): T {
  if (!isHttpLogEnabled()) return agent;

  for (const method of METHODS) {
    const original = (agent as Record<string, unknown>)[method];
    if (typeof original !== 'function') continue;
    (agent as Record<string, unknown>)[method] = (...args: unknown[]) => {
      const test = (original as (...a: unknown[]) => Test).apply(agent, args);
      return attachLog(test);
    };
  }

  return agent;
}

type Thenable = {
  then: (
    onFulfilled?: (response: unknown) => unknown,
    onRejected?: (error: unknown) => unknown,
  ) => Promise<unknown>;
};

/**
 * The request only runs when the test is awaited, so the log has to hook that
 * moment. It prints the response even when an assertion failed, because the
 * response is the most useful thing to see when a test goes red.
 */
function attachLog(test: Test): Test {
  const target = test as unknown as Thenable;
  const originalThen = target.then.bind(test);

  target.then = (onFulfilled, onRejected) =>
    originalThen(
      (response) => {
        printExchange(test, response);
        return onFulfilled ? onFulfilled(response) : response;
      },
      (error) => {
        const response = (error as { response?: unknown } | undefined)?.response;
        printExchange(test, response, error);
        if (onRejected) return onRejected(error);
        throw error;
      },
    );

  return test;
}

type LoggableResponse = {
  status: number;
  body?: unknown;
  headers?: Record<string, string | string[] | undefined>;
};

function printExchange(test: Test, response: unknown, error?: unknown): void {
  const request = test as unknown as {
    method?: string;
    url?: string;
    _data?: unknown;
    _header?: Record<string, string>;
    _query?: string[];
    _formData?: unknown;
  };

  const url = typeof request.url === 'string' ? request.url : '';
  let path = url;
  try {
    const parsed = new URL(url);
    path = `${parsed.pathname}${parsed.search}`;
  } catch {
    // Not a full URL yet: log it as it is.
  }

  const lines = [`HTTP -> ${(request.method ?? '').toUpperCase()} ${path}`];

  const headers = request._header;
  if (headers && Object.keys(headers).length > 0) {
    const pairs = Object.entries(headers).map(
      ([name, value]) => `${name}: ${shorten(String(value), 60)}`,
    );
    lines.push(`     headers: ${pairs.join('; ')}`);
  }

  const query = request._query;
  if (Array.isArray(query) && query.length > 0) {
    lines.push(`     query: ${query.join('&')}`);
  }

  if (request._formData) {
    lines.push('     body: <multipart/form-data upload>');
  } else {
    lines.push(`     body: ${describeValue(request._data)}`);
  }

  if (isResponse(response)) {
    lines.push(`HTTP <- ${response.status} ${describeResponse(response)}`);
  } else if (error) {
    lines.push(`HTTP <- ${error instanceof Error ? error.message : String(error)}`);
  }

  console.log(lines.join('\n'));
}

function isResponse(value: unknown): value is LoggableResponse {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { status?: unknown }).status === 'number'
  );
}

function describeValue(value: unknown): string {
  if (value === undefined) return '(none)';
  if (value === null) return 'null';
  if (Buffer.isBuffer(value)) return `<binary ${value.length} bytes>`;
  if (typeof value === 'string') return cut(value);
  try {
    return cut(JSON.stringify(value));
  } catch {
    return cut(String(value));
  }
}

function describeResponse(response: LoggableResponse): string {
  const body = response.body;
  if (body === undefined || body === null) return '(no body)';
  if (Buffer.isBuffer(body)) {
    const type = String(response.headers?.['content-type'] ?? '');
    const kind = type.includes('pdf') ? 'PDF' : 'binary';
    return `<${kind} ${body.length} bytes>`;
  }
  return describeValue(body);
}

/** Shortens long values such as bearer tokens. */
function shorten(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max)}...`;
}

function cut(text: string): string {
  if (text.length <= MAX_BODY_CHARS) return text;
  const hidden = text.length - MAX_BODY_CHARS;
  return `${text.slice(0, MAX_BODY_CHARS)}... (${hidden} more characters)`;
}
