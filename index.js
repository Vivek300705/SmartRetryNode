import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";

export class SmartRetryError extends Error {
  constructor(message, { status, code, context, idempotencyKey, cause } = {}) {
    super(message, { cause });
    this.name = "SmartRetryError";
    this.status = status; // undefined when there was no answer
    this.code = code; // SmartRetry's reason_code, or "no_answer", "not_json", "still_processing", "invalid_signature"
    this.context = context;
    this.idempotencyKey = idempotencyKey; // send the same request with this key to find out what became of it
  }
}

const segment = (name, value) => {
  const text = String(value ?? "");
  if (!text || text === "." || text === "..") throw new TypeError(`"${name}" is missing or not usable in a path`);
  return encodeURIComponent(text);
};
const query = (values) => {
  const text = new URLSearchParams(Object.entries(values).filter(([, value]) => value !== undefined)).toString();
  return text && `?${text}`;
};

export class SmartRetry {
  #apiSecret;
  #terminalId;
  #options;

  constructor({ apiSecret, terminalId, ...options } = {}) {
    // A secret with a line break in it, for example from a badly pasted .env, would only give INVALID_SIGNATURE.
    if (typeof apiSecret !== "string" || !/^[\x21-\x7e]+$/.test(apiSecret)) throw new TypeError("SmartRetry needs an apiSecret without spaces or line breaks");
    this.#apiSecret = apiSecret;
    this.#terminalId = segment("terminalId", terminalId);
    this.#options = { baseUrl: "https://terminal.smartretry.com", timeout: 30_000, maxRetries: 3, ...options };
  }

  sale(payment, options) {
    return this.#post("sale", payment, options);
  }
  preauth(payment, options) {
    return this.#post("preauth", payment, options);
  }
  capture(capture, options) {
    return this.#post("capture", capture, options);
  }
  refund(refund, options) {
    return this.#post("refund", refund, options);
  }
  void(transaction, options) {
    return this.#post("void", transaction, options);
  }

  /** Where a transaction stands. Takes the answer of sale() or preauth(). */
  status({ order_id, transaction_id }, { include } = {}) {
    return this.#request("GET", `status/${this.#terminalId}/${segment("order_id", order_id)}/${segment("transaction_id", transaction_id)}${query({ include })}`);
  }

  /** Reads the status until it is final, or until the payer must act: then `next_action` is set. */
  async waitFor(transaction, { interval = 3000, timeout = 120_000 } = {}) {
    const end = Date.now() + timeout;
    for (;;) {
      const now = await this.status(transaction);
      if (now.status.status !== "PROCESSING" || now.next_action) return now;
      if (Date.now() + interval > end) throw new SmartRetryError("The payment is still processing. Do not send it again.", { code: "still_processing" });
      await sleep(interval);
    }
  }

  recurring = {
    init: (series, options) => this.#post("recurring/init", series, options),
    charge: (charge, options) => this.#post("recurring/charge", charge, options),
    pause: (recurring_id, options) => this.#post("recurring/pause", { recurring_id }, options),
    resume: (recurring_id, options) => this.#post("recurring/resume", { recurring_id }, options),
    cancel: (recurring_id, options) => this.#post("recurring/cancel", { recurring_id }, options),
    status: (recurring_id, { include } = {}) => this.#request("GET", `recurring/status/${this.#terminalId}${query({ recurring_id, include })}`),
    update: (changes) => this.#request("PUT", `recurring/update/${this.#terminalId}`, changes),
  };

  /** The planned payments of a series. */
  upcoming = {
    charge: (payment, options) => this.#post("recurring/future-transactions/charge", payment, options),
    cancel: (payment, options) => this.#post("recurring/future-transactions/cancel", payment, options),
    status: ({ recurring_id, future_transaction_id }) =>
      this.#request("GET", `recurring/future-transactions/status/${this.#terminalId}${query({ recurring_id, future_transaction_id })}`),
    update: (changes) => this.#request("PUT", `recurring/future-transactions/update/${this.#terminalId}`, changes),
  };

  #post(path, body, { idempotencyKey } = {}) {
    return this.#request("POST", `${path}/${this.#terminalId}`, body, idempotencyKey ?? randomUUID());
  }

  async #request(method, path, body, idempotencyKey) {
    const text = body === undefined ? "" : JSON.stringify(body);
    // Every POST has a key, so asking again gives the first answer instead of a second charge. A PUT ignores the key.
    const repeatable = method !== "PUT";
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.#once(method, `/v1/payments/${path}`, text, idempotencyKey);
      } catch (error) {
        const again = error.status === 429 || error.code === "ROUTING/RESOURCE_LOCKED" || (repeatable && (error.code === "no_answer" || error.status >= 500));
        if (!again || attempt >= this.#options.maxRetries) throw error;
        await sleep(error.retryAfter ?? 1000 * 2 ** attempt * (0.5 + Math.random()));
      }
    }
  }

  async #once(method, path, text, idempotencyKey) {
    // Signed again for every try: SmartRetry refuses a signature older than 5 minutes.
    const timestamp = String(Math.floor(Date.now() / 1000));
    const headers = { accept: "application/json", "x-timestamp": timestamp, "x-signature": signRequest(this.#apiSecret, timestamp, method, path, text) };
    if (text) headers["content-type"] = "application/json";
    if (idempotencyKey !== undefined) headers["idempotency-key"] = idempotencyKey;
    let response, answer;
    try {
      response = await fetch(this.#options.baseUrl + path, { method, headers, body: text || undefined, redirect: "error", signal: AbortSignal.timeout(this.#options.timeout) });
      answer = await response.text(); // read here, so an answer that breaks off counts as lost
    } catch (cause) {
      throw new SmartRetryError(`No answer from SmartRetry: ${cause.message}`, { code: "no_answer", idempotencyKey, cause });
    }
    const { status, ok } = response;
    let body;
    try {
      body = JSON.parse(answer);
    } catch (cause) {
      if (ok) throw new SmartRetryError("SmartRetry answered with something that is not JSON", { status, code: "not_json", idempotencyKey, cause });
    }
    if (ok) return body;
    const error = new SmartRetryError(body?.detail ?? body?.title ?? `SmartRetry answered ${status}`, { status, code: body?.reason_code, context: body?.context, idempotencyKey });
    const seconds = Number(response.headers.get("retry-after") ?? NaN);
    if (seconds >= 0) Object.defineProperty(error, "retryAfter", { value: Math.min(seconds, 60) * 1000 });
    throw error;
  }
}

/** The x-signature of a request, for calls you make yourself. `path` has the query string but not the host. */
export function signRequest(apiSecret, timestamp, method, path, body = "") {
  return createHmac("sha256", apiSecret).update(`${timestamp}.${method.toUpperCase()}.${path}.${body}`).digest("hex");
}

/** Checks a webhook and returns its event. Give it the raw body, not the parsed one, and the request headers. */
export function verifyWebhook(rawBody, headers, secret) {
  if (!secret) throw new TypeError("verifyWebhook needs your signing secret");
  const header = (name) => String((typeof headers.get === "function" ? headers.get(name) : headers[name]) ?? "");
  const timestamp = header("x-smartretry-timestamp");
  const expected = Buffer.from(`v1=${createHmac("sha256", secret).update(`${timestamp}.`).update(rawBody).digest("hex")}`);
  const given = Buffer.from(header("x-smartretry-signature"));
  const age = Math.abs(Date.now() / 1000 - Number(timestamp || NaN));
  if (given.length !== expected.length || !timingSafeEqual(given, expected) || !(age <= 300)) {
    throw new SmartRetryError("Not a valid SmartRetry webhook", { status: 401, code: "invalid_signature" });
  }
  return JSON.parse(Buffer.from(rawBody).toString());
}
