import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { after, before, beforeEach, test } from "node:test";
import { SmartRetry, signRequest, verifyWebhook } from "./index.js";

let calls, answers, server, client;
const SECRET = "srk_test_x";
before(async () => {
  server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks).toString();
    // What SmartRetry does: sign what arrived and compare.
    assert.equal(req.headers["x-signature"], createHmac("sha256", SECRET).update(`${req.headers["x-timestamp"]}.${req.method}.${req.url}.${body}`).digest("hex"));
    calls.push({ method: req.method, url: req.url, headers: req.headers, body: body && JSON.parse(body) });
    const next = answers.shift() ?? [200, {}];
    if (next === "lost") return req.socket.destroy();
    res.writeHead(next[0], next[2]).end(typeof next[1] === "string" ? next[1] : JSON.stringify(next[1]));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  client = new SmartRetry({ apiSecret: SECRET, terminalId: "ABC123", baseUrl: `http://127.0.0.1:${server.address().port}`, timeout: 5000 });
});
after(() => server.close());
beforeEach(() => {
  calls = [];
  answers = [];
});
const key = (call) => call.headers["idempotency-key"];
const sale = { merchant_transaction_id: "order-1", amount: 49.99, currency: "USD", order: { description: "Zoë" } };

test("the signature is the one in SmartRetry's docs", () => {
  const body = '{"merchant_transaction_id":"order-10042","amount":49.99,"currency":"USD"}';
  assert.equal(signRequest("srk_test_example_secret", 1700000000, "post", "/v1/payments/sale/ABC123", body), "a3572da91fd748adefe19333fed189d3e1f228dcd76c0556ec3e038bd7c33e17");
});

test("a sale is not made twice after a lost answer, also with an empty key", async () => {
  for (const options of [undefined, { idempotencyKey: undefined }, { idempotencyKey: null }]) {
    calls = [];
    answers = ["lost", [503, { reason_code: "ROUTING/RESOURCE_LOCKED" }, { "retry-after": "0" }], [200, { transaction_id: "TX8A3F2C" }]];
    assert.equal((await client.sale(sale, options)).transaction_id, "TX8A3F2C");
    assert.match(key(calls[0]), /^[0-9a-f-]{36}$/);
    assert.deepEqual([key(calls[1]), key(calls[2])], [key(calls[0]), key(calls[0])]);
    assert.deepEqual([calls[2].url, calls[2].body], ["/v1/payments/sale/ABC123", sale]);
  }
  await client.refund({ transaction_reference_id: "TX8A3F2C", order_reference_id: "OR7B9E1D" }, { idempotencyKey: "refund-1" });
  assert.equal(key(calls.at(-1)), "refund-1");
});

test("when nothing helps, the error has the key to ask again with", async () => {
  const once = new SmartRetry({ apiSecret: SECRET, terminalId: "ABC123", baseUrl: `http://127.0.0.1:${server.address().port}`, maxRetries: 0 });
  answers = ["lost", [409, { detail: "Other body", reason_code: "ROUTING/IDEMPOTENCY_CONFLICT", context: { a: 1 } }], [502, "<html>"]];
  await assert.rejects(once.sale(sale, { idempotencyKey: "k1" }), { code: "no_answer", status: undefined, idempotencyKey: "k1" });
  await assert.rejects(client.sale(sale, { idempotencyKey: "k1" }), { status: 409, code: "ROUTING/IDEMPOTENCY_CONFLICT", message: "Other body", context: { a: 1 } });
  await assert.rejects(once.sale(sale), { status: 502, message: "SmartRetry answered 502" });
  assert.equal(calls.length, 3);
});

test("an update is not repeated, a 429 waits", async () => {
  answers = ["lost"];
  await assert.rejects(client.recurring.update({ recurring_id: "RE123456", amount: 5 }), { code: "no_answer" });
  assert.deepEqual([calls.length, calls[0].method, key(calls[0])], [1, "PUT", undefined]);
  answers = [[429, { reason_code: "RATE_LIMIT_EXCEEDED" }, { "retry-after": "1" }]];
  const start = Date.now();
  await client.recurring.update({ recurring_id: "RE123456", amount: 5 });
  assert.ok(Date.now() - start >= 990);
});

test("waitFor() stops when the payer must act and when the status is final", async () => {
  const processing = [200, { status: { status: "PROCESSING" } }];
  const payment = { order_id: "OR7B9E1D", transaction_id: "TX8A3F2C" };
  answers = [processing, [200, { status: { status: "PROCESSING" }, next_action: { url: "https://x" } }], processing, [200, { status: { status: "DECLINED" } }], processing, processing];
  assert.equal((await client.waitFor(payment, { interval: 5 })).next_action.url, "https://x");
  assert.equal((await client.waitFor(payment, { interval: 5 })).status.status, "DECLINED");
  await assert.rejects(client.waitFor(payment, { interval: 50, timeout: 10 }), { code: "still_processing" });
  assert.equal(calls[0].url, "/v1/payments/status/ABC123/OR7B9E1D/TX8A3F2C");
  assert.equal(calls[0].headers["idempotency-key"], undefined);
  await client.recurring.status("RE123456");
  assert.equal(calls.at(-1).url, "/v1/payments/recurring/status/ABC123?recurring_id=RE123456");
  assert.throws(() => client.status({ transaction_id: "TX8A3F2C" }), TypeError);
});

test("verifyWebhook() refuses what is not signed or too old, and the secret stays out of errors", () => {
  const body = '{"event":"transaction.completed","data":{"object":{"transaction_id":"TX8A3F2C","name":"Zoë"}}}';
  const headers = (age, secret = "whsec_x") => {
    const time = String(Math.floor(Date.now() / 1000) - age);
    return { "x-smartretry-timestamp": time, "x-smartretry-signature": `v1=${createHmac("sha256", secret).update(`${time}.${body}`).digest("hex")}` };
  };
  assert.equal(verifyWebhook(body, headers(0), "whsec_x").event, "transaction.completed");
  assert.equal(verifyWebhook(Buffer.from(body), new Headers(headers(200)), "whsec_x").data.object.name, "Zoë");
  for (const bad of [headers(0, "other"), headers(400), headers(-400), {}]) assert.throws(() => verifyWebhook(body, bad, "whsec_x"), { code: "invalid_signature" });
  assert.throws(() => verifyWebhook(body, headers(0), ""), TypeError);
  assert.throws(() => new SmartRetry({ apiSecret: "SECRET\nX", terminalId: "A" }), (error) => error instanceof TypeError && !String(error.stack).includes("SECRET"));
});
