import { inspect } from "node:util";
import { describe, expect, it } from "vitest";
import { redactError, redactSecrets } from "./redact.js";

const KEY = "fake-key-0123456789";
const BROKEN = "sk-f\nfake-second-part";

/** Everything about an error, however it is printed. */
const shown = (error: unknown) => inspect(error, { depth: 10, showHidden: true }) + String(error);

describe("redactError", () => {
  it("survives errors that cause each other, and cleans each of them", () => {
    const a = new Error(`a ${KEY}`);
    const b = new Error(`b ${KEY}`, { cause: a });
    a.cause = b;
    expect(redactError(a, [KEY])).toBe(a);
    expect(a.message).toBe("a [REDACTED]");
    expect(b.message).toBe("b [REDACTED]");
  });

  it("cleans the errors inside an AggregateError, a loop included", () => {
    const all = new AggregateError([new Error(KEY), `text ${KEY}`], "both failed");
    all.errors.push(all);
    expect(redactError(all, [KEY])).toBe(all);
    expect(shown(all)).not.toContain(KEY);
    expect(all.message).toBe("both failed");
  });

  it.each([
    ["text", `why ${KEY}`],
    ["an object", { header: { authorization: `Bearer ${KEY}` } }],
    ["an object that prints it", { toString: () => KEY }],
    ["a list", [KEY]],
  ])("cleans a cause that is %s", (_name, cause) => {
    expect(shown(redactError(new Error("failed", { cause }), [KEY]))).not.toContain(KEY);
  });

  it("keeps the class and status that decide what happens next", () => {
    class Refused extends Error {
      status = 429;
      input = `https://x.invalid/?key=${KEY}`;
    }
    const error = redactError(new Refused(KEY), [KEY]);
    expect(error).toBeInstanceOf(Refused);
    expect(error).toMatchObject({ status: 429, message: "[REDACTED]" });
    expect(shown(error)).not.toContain(KEY);
    const frozen = redactError(Object.freeze(new Refused(KEY)), [KEY]);
    expect(frozen).toMatchObject({ status: 429, message: "[REDACTED]" });
    expect(shown(frozen)).not.toContain(KEY);
  });

  it.each([
    [
      "an error that cannot be read",
      () =>
        Object.defineProperty(new Error("x"), "message", {
          get: () => {
            throw new Error(KEY);
          },
        }),
    ],
    [
      "an object that cannot be read",
      () => ({
        toString: () => {
          throw new Error(KEY);
        },
      }),
    ],
    [
      "a revoked proxy",
      () => {
        const { proxy, revoke } = Proxy.revocable({}, {});
        revoke();
        return proxy;
      },
    ],
  ])("never throws, and gives a fixed text for %s", (_name, make) => {
    const result = redactError(make(), [KEY]);
    expect(String(result)).toContain("error details could not be made safe to record");
    expect(shown(result)).not.toContain(KEY);
  });

  it("stops in a very long chain of causes", () => {
    let error = new Error(KEY);
    for (let i = 0; i < 50_000; i += 1) error = new Error("next", { cause: error });
    expect(() => redactError(error, [KEY])).not.toThrow();
  });

  it("returns a harmless error as it is", () => {
    const error = new Error("plain", { cause: { code: 1 } });
    const { stack, cause } = error;
    expect(redactError(error, [KEY])).toBe(error);
    expect([error.message, error.stack, error.cause]).toEqual(["plain", stack, cause]);
  });

  it.each([
    ["http://owner:100%secretpw@host:1/api", "http://[REDACTED]@host:1/api"],
    ["http://token@host/api", "http://[REDACTED]@host/api"],
    ["http://a:b@c@host/x@y", "http://[REDACTED]@host/x@y"],
    ["http://host/x@y", "http://host/x@y"],
  ])("removes what comes before the host in %s", (address, safe) => {
    expect(redactError(`bad ${address}`)).toBe(`bad ${safe}`);
  });
});

describe("redactSecrets", () => {
  it("leaves ordinary text alone when a secret is too short to be one", () => {
    expect(redactSecrets("a cat sat", ["a", "cat", "", " sat "])).toBe("a cat sat");
  });

  it("removes a broken key also when it is printed with its line break escaped", () => {
    for (const text of [BROKEN, JSON.stringify(BROKEN)])
      expect(redactSecrets(text, [BROKEN])).toMatch(/^"?\[REDACTED\]"?$/);
  });
});
