# SmartRetry for Node (unofficial sample)

A typed Node client for the [SmartRetry](https://www.smartretry.com/docs) payments API. One file, no dependencies, Node 18 or later. Built from the public docs by Vivek Kumar Sulaniya. Not affiliated with SmartRetry.

```
npm install github:Vivek300705/SmartRetryNode
```

```js
import { SmartRetry, SmartRetryError } from "smartretry-node";

const smartretry = new SmartRetry({ apiSecret: process.env.SMARTRETRY_API_SECRET, terminalId: "ABC123" });

try {
  const payment = await smartretry.sale(
    {
      merchant_transaction_id: "order-1001",
      amount: 49.99,
      currency: "USD",
      order: {
        payment_instrument: { token: process.env.CARD_TOKEN },
        payer: { first_name: "Jane", last_name: "Doe", email: "jane.doe@example.com" },
      },
    },
    { idempotencyKey: "sale-order-1001" },
  );
  const { status, next_action } = await smartretry.waitFor(payment);
  if (next_action?.type === "hosted_page") console.log("Send the payer to", next_action.url);
  else console.log(status.status, status.reasonCode);
} catch (error) {
  if (!(error instanceof SmartRetryError)) throw error;
  console.log(error.status, error.code, error.message, error.idempotencyKey);
}
```

Webhooks need the raw body:

```js
import { createServer } from "node:http";
import { verifyWebhook } from "smartretry-node";

createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  try {
    const event = verifyWebhook(Buffer.concat(chunks), req.headers, process.env.SMARTRETRY_WEBHOOK_SECRET);
    console.log(event.webhook_id, event.data.object.status?.status);
    res.writeHead(200).end();
  } catch {
    res.writeHead(401).end();
  }
}).listen(3000);
```

Also there: `preauth`, `capture`, `refund`, `void`, `status`, `recurring.init/charge/pause/resume/cancel/status/update`, `upcoming.charge/cancel/status/update` and `signRequest`.

## What it handles for you

- **Signatures.** Every request is signed, and signed again for each retry, because an old signature is refused. `signRequest` gives the signature of the test vector in SmartRetry's docs.
- **No second charge.** Every POST has an idempotency key, yours or a new one, and keeps it when it is sent again. If all tries fail, the error has the key, so you can ask again later. SmartRetry keeps keys for 24 hours.
- **Updates.** SmartRetry ignores the key on updates, so those are not repeated after a lost answer.
- **3D Secure.** `waitFor` returns as soon as the payer has to do something, with the link.
- **Webhooks.** `verifyWebhook` checks the signature and refuses deliveries older than 5 minutes.

## Tests

`npm test` runs against a local stand-in server that checks each signature. The client has not been used with the real API or SmartRetry's sandbox yet: both need credentials. `npm run types` rebuilds `api.d.ts` when the API file changes. That file is SmartRetry's own description in TypeScript form.
