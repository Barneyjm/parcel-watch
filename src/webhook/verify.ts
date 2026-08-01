/**
 * Printify webhook signature verification. §5
 *
 * Confirmed against the live API reference (developers.printify.com,
 * "Securing your Webhooks"):
 *
 *   "This payload body signature is passed along with each request in the
 *    headers as X-Pfy-Signature. The signature format is: sha256={digest}"
 *
 * The digest is an HMAC-SHA256 hexdigest over the raw request body, keyed with
 * the shared secret configured on the webhook subscription.
 */
export const SIGNATURE_HEADER = "X-Pfy-Signature";
const SIGNATURE_PREFIX = "sha256=";

export function hex(buffer: ArrayBuffer): string {
  return [...new Uint8Array(buffer)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function signBody(rawBody: string, secret: string): Promise<string> {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const digest = await crypto.subtle.sign("HMAC", key, encoder.encode(rawBody));
  return `${SIGNATURE_PREFIX}${hex(digest)}`;
}

/** Length-independent, constant-time-ish comparison over the byte pairs. */
export function timingSafeEqual(a: string, b: string): boolean {
  const enc = new TextEncoder();
  const ab = enc.encode(a);
  const bb = enc.encode(b);
  // Comparing every byte of the longer input keeps the loop count tied to the
  // inputs rather than to the position of the first mismatch. The length
  // difference itself is not secret — the digest length is fixed and public.
  let diff = ab.length ^ bb.length;
  const len = Math.max(ab.length, bb.length);
  for (let i = 0; i < len; i++) {
    diff |= (ab[i] ?? 0) ^ (bb[i] ?? 0);
  }
  return diff === 0;
}

/**
 * True when `header` is a valid signature for `rawBody`.
 * A missing secret or a missing header is a failure, never a pass-through.
 */
export async function verifySignature(
  rawBody: string,
  header: string | null,
  secret: string | undefined,
): Promise<boolean> {
  if (!secret) return false;
  if (!header) return false;
  const expected = await signBody(rawBody, secret);
  // Tolerate a bare hexdigest as well as the documented `sha256=` form.
  const received = header.includes("=") ? header.trim() : `${SIGNATURE_PREFIX}${header.trim()}`;
  return timingSafeEqual(expected, received.toLowerCase());
}
