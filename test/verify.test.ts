import { describe, expect, it } from "vitest";
import { signBody, timingSafeEqual, verifySignature } from "../src/webhook/verify.js";

const SECRET = "7afa37fd47d7a52ea644382e04962a83c16aef62";

describe("printify signature verification", () => {
  it("produces the documented sha256={digest} format", async () => {
    const sig = await signBody('{"hello":"world"}', SECRET);
    expect(sig).toMatch(/^sha256=[0-9a-f]{64}$/);
  });

  it("matches a known HMAC-SHA256 hexdigest", async () => {
    // Cross-checked against `printf '%s' "$body" | openssl dgst -sha256 -hmac "$key"`.
    const sig = await signBody("body", "key");
    expect(sig).toBe(
      "sha256=515aae133b435d4000956731f68ae5cf5eb85d4f0dc6a546d2bfcd3595ec1ae1",
    );
  });

  it("accepts a correct signature", async () => {
    const body = JSON.stringify({ type: "order:shipment:created" });
    const sig = await signBody(body, SECRET);
    expect(await verifySignature(body, sig, SECRET)).toBe(true);
  });

  it("accepts a bare hexdigest without the sha256= prefix", async () => {
    const body = "payload";
    const sig = (await signBody(body, SECRET)).replace("sha256=", "");
    expect(await verifySignature(body, sig, SECRET)).toBe(true);
  });

  it("rejects a tampered body", async () => {
    const sig = await signBody("original", SECRET);
    expect(await verifySignature("tampered", sig, SECRET)).toBe(false);
  });

  it("rejects the wrong secret", async () => {
    const body = "payload";
    const sig = await signBody(body, "other-secret");
    expect(await verifySignature(body, sig, SECRET)).toBe(false);
  });

  it("rejects a missing header", async () => {
    expect(await verifySignature("payload", null, SECRET)).toBe(false);
  });

  it("rejects when no secret is configured — never falls open", async () => {
    const sig = await signBody("payload", SECRET);
    expect(await verifySignature("payload", sig, undefined)).toBe(false);
    expect(await verifySignature("payload", sig, "")).toBe(false);
  });

  it("compares unequal lengths without throwing", () => {
    expect(timingSafeEqual("abc", "abcdef")).toBe(false);
    expect(timingSafeEqual("abc", "abc")).toBe(true);
    expect(timingSafeEqual("", "")).toBe(true);
  });
});
