import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * Check a ticket signed by the API and return the participant it names.
 * A ticket is base64url(JSON { sub, email, exp }) and its HMAC-SHA256 in base64url, joined by a dot. exp is in epoch milliseconds.
 * @param {unknown} ticket
 * @param {string} secret
 * @returns {{ sub: string, email: string }}
 */
export function verifyTicket(ticket, secret, now = Date.now()) {
  const [body = "", signature = ""] = typeof ticket === "string" ? ticket.split(".") : [];
  const expected = createHmac("sha256", secret).update(body).digest();
  const given = Buffer.from(signature, "base64url");
  if (!body || given.length !== expected.length || !timingSafeEqual(given, expected)) {
    throw new Error("the ticket is invalid");
  }
  const { sub, email, exp } = JSON.parse(Buffer.from(body, "base64url").toString());
  if (!(exp > now)) throw new Error("the ticket has expired");
  return { sub, email };
}
