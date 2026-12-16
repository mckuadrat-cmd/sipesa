import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { isPaidNotification, matchesStoredPayment, verifyMidtransSignature } from "../supabase/functions/midtrans-webhook/security.ts";

test("Midtrans notification accepts its signature secret and rejects changed payment data", async () => {
  const orderId = "SIPESA-TX-123";
  const statusCode = "200";
  const amount = "150000.00";
  const secret = "signature-secret-is-separate-from-server-key";
  const signature = createHash("sha512").update(orderId + statusCode + amount + secret).digest("hex");

  assert.equal(await verifyMidtransSignature(orderId, statusCode, amount, signature, secret), true);
  assert.equal(await verifyMidtransSignature(orderId, statusCode, "250000.00", signature, secret), false);
  assert.equal(await verifyMidtransSignature(orderId, statusCode, amount, signature, "server-key"), false);
  assert.equal(await verifyMidtransSignature(orderId, statusCode, amount, "invalid", secret), false);
});

test("Midtrans credit requires the stored order, exact amount, and a paid status", () => {
  const stored = { id: "SIPESA-TX-123", amount_idr: 150000 };
  assert.equal(matchesStoredPayment(stored.id, "150000.00", stored), true);
  assert.equal(matchesStoredPayment(stored.id, "149999.00", stored), false);
  assert.equal(matchesStoredPayment("another-order", "150000.00", stored), false);
  assert.equal(isPaidNotification("200", "settlement", "accept"), true);
  assert.equal(isPaidNotification("200", "capture", "accept"), true);
  assert.equal(isPaidNotification("200", "capture"), true);
  assert.equal(isPaidNotification("200", "settlement"), true);
  assert.equal(isPaidNotification("200", "settlement", "challenge"), false);
  assert.equal(isPaidNotification("200", "pending", "accept"), false);
  assert.equal(isPaidNotification("200", "capture", "deny"), false);
  assert.equal(isPaidNotification("201", "settlement", "accept"), false);
});
