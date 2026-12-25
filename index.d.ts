import type { components, paths } from "./api.js";

export type Schemas = components["schemas"];
type Terminal = "/{terminal_friendly_id}";
type Json<T> = T extends { content: { "application/json": infer B } } ? B : never;
type Operation<P extends string, M extends string> = `/v1/payments/${P}${Terminal}` extends infer U extends keyof paths ? (M extends keyof paths[U] ? paths[U][M] : never) : never;
type Body<P extends string, M extends string = "post"> = Operation<P, M> extends { requestBody?: infer B } ? Json<NonNullable<B>> : never;
type Answer<P extends string, M extends string = "post"> = Operation<P, M> extends { responses: { 200: infer R } } ? Json<R> : never;

type StatusOperation = paths["/v1/payments/status/{terminal_friendly_id}/{order_id}/{transaction_id}"]["get"];
export type TransactionDetails = Json<StatusOperation["responses"][200]>;
type Include<O> = O extends { parameters: { query?: infer Q } } ? (NonNullable<Q> extends { include?: infer I } ? I : never) : never;

export class SmartRetryError extends Error {
  /** HTTP status. Undefined when there was no answer. */
  status?: number;
  /** SmartRetry's reason_code, or "no_answer", "not_json", "still_processing" or "invalid_signature". */
  code?: string;
  context?: Record<string, unknown>;
  /** The key of the failed POST. Send the same request with it, within 24 hours, to find out what became of it. */
  idempotencyKey?: string;
}

export interface ClientOptions {
  /** srk_live_... or srk_test_... It signs the requests and is never sent. */
  apiSecret: string;
  terminalId: string;
  baseUrl?: string;
  /** Milliseconds for one try. Default 30000. */
  timeout?: number;
  /** Default 3. */
  maxRetries?: number;
}
export interface PostOptions {
  /** Your own key, such as "sale-order-1001". Letters, numbers, _ and -. Without it every call gets a new one. */
  idempotencyKey?: string;
}

export class SmartRetry {
  constructor(options: ClientOptions);
  sale(payment: Body<"sale">, options?: PostOptions): Promise<Answer<"sale">>;
  preauth(payment: Body<"preauth">, options?: PostOptions): Promise<Answer<"preauth">>;
  capture(capture: Body<"capture">, options?: PostOptions): Promise<Answer<"capture">>;
  refund(refund: Body<"refund">, options?: PostOptions): Promise<Answer<"refund">>;
  void(transaction: Body<"void">, options?: PostOptions): Promise<Answer<"void">>;
  /** Where a transaction stands. Takes the answer of sale() or preauth(). */
  status(transaction: { order_id?: string; transaction_id: string }, options?: { include?: Include<StatusOperation> }): Promise<TransactionDetails>;
  /** Reads the status until it is final, or until the payer must act: then `next_action` is set. Defaults: every 3 seconds, for 2 minutes. */
  waitFor(transaction: { order_id?: string; transaction_id: string }, options?: { interval?: number; timeout?: number }): Promise<TransactionDetails>;
  recurring: {
    init(series: Body<"recurring/init">, options?: PostOptions): Promise<Answer<"recurring/init">>;
    charge(charge: Body<"recurring/charge">, options?: PostOptions): Promise<Answer<"recurring/charge">>;
    pause(recurringId: string, options?: PostOptions): Promise<Answer<"recurring/pause">>;
    resume(recurringId: string, options?: PostOptions): Promise<Answer<"recurring/resume">>;
    cancel(recurringId: string, options?: PostOptions): Promise<Answer<"recurring/cancel">>;
    status(recurringId: string, options?: { include?: Include<Operation<"recurring/status", "get">> }): Promise<Answer<"recurring/status", "get">>;
    /** Not repeated after a lost answer: SmartRetry has no idempotency for updates. */
    update(changes: Body<"recurring/update", "put">): Promise<Answer<"recurring/update", "put">>;
  };
  /** The planned payments of a series. */
  upcoming: {
    charge(payment: Body<"recurring/future-transactions/charge">, options?: PostOptions): Promise<Answer<"recurring/future-transactions/charge">>;
    cancel(payment: Body<"recurring/future-transactions/cancel">, options?: PostOptions): Promise<Answer<"recurring/future-transactions/cancel">>;
    status(payment: { recurring_id: string; future_transaction_id: string }): Promise<Answer<"recurring/future-transactions/status", "get">>;
    update(changes: Body<"recurring/future-transactions/update", "put">): Promise<Answer<"recurring/future-transactions/update", "put">>;
  };
}

/** The x-signature of a request, for calls you make yourself. `path` has the query string but not the host. */
export function signRequest(apiSecret: string, timestamp: string | number, method: string, path: string, body?: string): string;

export interface WebhookEvent {
  event: "transaction.completed" | (string & {});
  /** The same when a delivery is repeated. */
  webhook_id: string;
  api_version: string;
  created_at: string;
  data: {
    object: {
      transaction_id: string;
      transaction_reference?: string;
      status?: { status: Schemas["TransactionStatus"]; reason?: { code: string; title: string; description: string } };
      amount?: number;
      currency?: string;
      [field: string]: any;
    };
  };
}
/** Checks a webhook and returns its event. Throws a SmartRetryError with code "invalid_signature". */
export function verifyWebhook(rawBody: string | Uint8Array, headers: Headers | Record<string, string | string[] | undefined>, secret: string): WebhookEvent;
