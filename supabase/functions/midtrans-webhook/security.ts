export async function verifyMidtransSignature(
  orderId: string,
  statusCode: string,
  grossAmount: string,
  signature: string,
  secret: string,
): Promise<boolean> {
  if (!secret || !/^[0-9a-f]{128}$/i.test(signature)) return false;
  const data = new TextEncoder().encode(orderId + statusCode + grossAmount + secret);
  const hash = await crypto.subtle.digest("SHA-512", data);
  const expected = Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, "0")).join("");
  const received = signature.toLowerCase();
  let difference = 0;
  for (let i = 0; i < expected.length; i++) difference |= expected.charCodeAt(i) ^ received.charCodeAt(i);
  return difference === 0;
}

export function matchesStoredPayment(orderId: string, grossAmount: string, stored: { id?: unknown; amount_idr?: unknown } | null): boolean {
  const paid = Number(grossAmount);
  return Boolean(stored && stored.id === orderId && Number.isSafeInteger(paid) && paid > 0 && paid === Number(stored.amount_idr));
}

export function isPaidNotification(statusCode: string, transactionStatus: string, fraudStatus?: string | null): boolean {
  return statusCode === "200" && (fraudStatus == null || fraudStatus === "accept") &&
    (transactionStatus === "settlement" || transactionStatus === "capture");
}
