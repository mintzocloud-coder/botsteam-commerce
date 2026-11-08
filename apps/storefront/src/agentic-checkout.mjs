// @botsteam-commerce/storefront — agent checkout completion.
//
// The ACP/UCP checkout session is created and validated in the core
// engine (agentic.mjs). Completing it runs the SAME chain a guest
// checkout runs — cart → quotes → placeOrder → priceCheckout — so an
// agent order is a real order with the same floor, tax, freight and
// idempotency rules. Nothing about the agent path re-prices or
// re-validates on its own.
//
// Order of operations inside the caller's transaction:
//   1. build the cart from the ACP session's validated lines;
//   2. createCheckoutForCart (quotes + checkout session + lines);
//   3. placeOrder with the agent-supplied shipping/contact values
//      (validated by the same validateCheckoutForm as guests);
//   4. core completeCheckoutSession — the delegated token is verified
//      against the ORDER's authoritative total, marked used, and the
//      session completes;
//   5. emit the signed order webhook — best-effort: without the
//      gateway signing secret the webhook stays un-emitted and the
//      response says so honestly (the order stands; the admin can
//      emit it later from the webhooks page).
import { createHash } from "node:crypto";
import { createCheckoutForCart } from "./cart.mjs";
import { getCheckoutDetail, validateCheckoutForm, placeOrder } from "./checkout.mjs";
import { getCheckoutSession, completeCheckoutSession, emitOrderWebhook } from "@botsteam-commerce/commerce-core";

export async function completeAgentCheckout(client, orgId, store, checkoutSession, { delegatedToken, shipping }) {
  // A retry must fail cleanly here — not on the cart's unique hash
  // after a half-built cart. The core re-checks inside complete,
  // but the cart is built first, so check up front.
  const fresh = await getCheckoutSession(client, orgId, checkoutSession.id);
  if (fresh.status !== "active") {
    const err = new Error(`a checkout session in ${fresh.status} cannot be completed`);
    err.code = "agentic_session_not_active";
    throw err;
  }
  const validation = validateCheckoutForm(new URLSearchParams({
    name: shipping?.name ?? "",
    email: shipping?.email ?? "",
    phone: shipping?.phone ?? "",
    line1: shipping?.line1 ?? "",
    line2: shipping?.line2 ?? "",
    city: shipping?.city ?? "",
    state: shipping?.state ?? "",
    postal_code: shipping?.postalCode ?? "",
    country: shipping?.country ?? "",
  }));
  if (!validation.ok) {
    const err = new Error(validation.errors.join(" "));
    err.code = "agentic_bad_shipping";
    throw err;
  }
  const cartHash = createHash("sha256").update(`agent:${checkoutSession.agent_session_id}:${checkoutSession.id}`).digest("hex");
  const { rows: [cart] } = await client.query(
    "INSERT INTO carts (store_id, session_token_hash, status, currency, expires_at) VALUES ($1, $2, 'active', $3, now() + interval '1 day') RETURNING id",
    [store.storeId, cartHash, checkoutSession.currency],
  );
  for (const line of checkoutSession.lines) {
    await client.query(
      "INSERT INTO cart_items (cart_id, variant_id, quantity, unit_price_minor, currency) VALUES ($1, $2, $3, $4, $5)",
      [cart.id, line.variantId, line.quantity, line.unitPriceMinor, line.currency],
    );
  }
  const checkout = await createCheckoutForCart(client, { ...cart, currency: checkoutSession.currency }, orgId);
  const detail = await getCheckoutDetail(client, store.storeId, checkout.id);
  const { order } = await placeOrder(client, orgId, detail, validation.values);
  const completed = await completeCheckoutSession(client, orgId, {
    sessionId: checkoutSession.id, delegatedToken, orderId: order.id,
  });
  let webhook = null;
  let webhookError = null;
  const signingSecret = process.env.AGENTIC_WEBHOOK_SECRET;
  try {
    webhook = await emitOrderWebhook(client, orgId, {
      orderId: order.id, event: "order.created",
      agentSessionId: checkoutSession.agent_session_id, signingSecret,
    });
  } catch (err) {
    webhookError = err.code ?? "agentic_webhook_failed";
  }
  return {
    order: { id: order.id, orderNumber: order.order_number },
    checkoutSession: completed,
    webhook: webhook ? { id: webhook.id, status: webhook.status } : null,
    webhookError,
  };
}
