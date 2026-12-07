import { describe, expect, it } from "vitest";
import { authorizeUrl, base64url, codeChallenge } from "../src/auth";
import { boxToSdf, coreBox, sessionProtocols } from "../src/edits";
import { failureHint, formatDuration, stepStates } from "../src/format";

describe("PKCE", () => {
  it("derives the S256 challenge from the RFC 7636 example verifier", async () => {
    expect(await codeChallenge("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk")).toBe(
      "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
    );
  });

  it("encodes base64url without padding", () => {
    expect(base64url(new Uint8Array([251, 255]))).toBe("-_8");
  });

  it("builds the managed login URL", () => {
    const url = new URL(
      authorizeUrl({ cognitoDomain: "https://auth.example", clientId: "client" }, "https://app/", "chal", "st"),
    );
    expect(url.pathname).toBe("/oauth2/authorize");
    expect(Object.fromEntries(url.searchParams)).toEqual({
      response_type: "code",
      client_id: "client",
      redirect_uri: "https://app/",
      scope: "openid",
      code_challenge: "chal",
      code_challenge_method: "S256",
      state: "st",
      lang: "ja",
    });
  });
});

describe("edits", () => {
  it("converts a min/max box to Spark's center and half size", () => {
    expect(boxToSdf({ min: [-1, 0, 2], max: [3, 4, 4] })).toEqual({ center: [1, 2, 3], halfSize: [2, 2, 1] });
  });

  it("ignores far-away splats when measuring the scene", () => {
    const xs = Float32Array.from({ length: 101 }, (_, i) => i);
    xs[100] = 5000;
    expect(coreBox([xs, xs, xs])).toEqual({ min: [1, 1, 1], max: [99, 99, 99] });
  });

  it("passes the token and port as MicroVM subprotocols", () => {
    expect(sessionProtocols("tok", 8080)).toEqual([
      "lambda-microvms",
      "lambda-microvms.authentication.tok",
      "lambda-microvms.port.8080",
    ]);
  });
});

describe("format", () => {
  it("marks the pipeline stages before, at and after the current one", () => {
    expect(stepStates("SFM")).toEqual(["done", "current", "pending", "pending"]);
    expect(stepStates("QUEUED")).toEqual(["pending", "pending", "pending", "pending"]);
    expect(stepStates("READY")).toEqual(["done", "done", "done", "done"]);
  });

  it("formats durations in seconds, minutes and hours", () => {
    expect(formatDuration(44_600)).toBe("45秒");
    expect(formatDuration(29 * 60_000 + 10_000)).toBe("29分");
    expect(formatDuration(65 * 60_000)).toBe("1時間5分");
  });

  it("explains known pipeline failures", () => {
    expect(failureHint("the video must be 5-180 seconds long (got 3.0)")).toContain("5〜180秒");
    expect(failureHint("only 10 of 200 images were registered")).toContain("一周");
    expect(failureHint("Callback timed out on heartbeat")).toContain("時間内");
    expect(failureHint(undefined)).toContain("もう一度");
  });
});
