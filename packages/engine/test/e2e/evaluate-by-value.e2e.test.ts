// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
// https://opensource.org/licenses/Apache-2.0

// A by-value reply is JSON text written once: by Boa for a value an expression makes, by V8 for
// one the page made. Both answer with what JSON.stringify gives, and a page script that replaces
// it changes neither.

import type { CDPSession } from "@cloudflare/puppeteer";

import { expect, test } from "./harness";
import { setContent } from "./set-content";

const VALUES: Array<[expression: string, value: unknown]> = [
  [
    "({ b: 1, 2: 2, 1: 1, u: undefined, f() {}, a: [undefined, () => 1, , 3] })",
    { 1: 1, 2: 2, b: 1, a: [null, null, null, 3] },
  ],
  ["({ x: 1, toJSON() { return { y: 2 }; } })", { y: 2 }],
  [
    "({ d: new Date(0), m: new Map([[1, 2]]), r: /x/g })",
    { d: "1970-01-01T00:00:00.000Z", m: {}, r: {} },
  ],
  ["({ t: '\\u2028é😀\\u0001' })", { t: "\u2028é😀\u0001" }],
  ['[JSON.parse(\'{"__proto__":{"a":1}}\')]', [JSON.parse('{"__proto__":{"a":1}}')]],
  ["[new Uint8Array([7, 8]), new Set([1])]", [{ 0: 7, 1: 8 }, {}]],
  ["({ k: 'throw', message: 'not an error' })", { k: "throw", message: "not an error" }],
  ["'!' + 'text'", "!text"],
];
const EXPECTED = VALUES.map(([, value]) => value);

const byValue = async (session: CDPSession, expression: string) => {
  const reply = await session.send("Runtime.evaluate", { expression, returnByValue: true });
  expect(reply.exceptionDetails).toBeUndefined();
  return reply.result.value as unknown;
};

test("a value the expression makes and one the page made read the same", async ({
  page,
  cdpSession,
}) => {
  const made = VALUES.map(([expression]) => expression).join(",\n");
  await setContent(page, `<!doctype html><script>window.made = [${made}];</script>`);
  for (const [index, [expression, value]] of VALUES.entries()) {
    expect(await byValue(cdpSession, expression), expression).toEqual(value);
    expect(await byValue(cdpSession, `made[${index}]`), `page ${expression}`).toEqual(value);
  }
  expect(await byValue(cdpSession, "({ list: made, own: [1] })")).toEqual({
    list: EXPECTED,
    own: [1],
  });
});

test("a page value with no JSON form still answers", async ({ page, cdpSession }) => {
  await setContent(
    page,
    `<!doctype html><script>
      window.cycle = {}; cycle.self = cycle;
      window.big = { n: 1n };
      window.reads = 0;
      window.throws = { get a() { reads++; throw new Error("getter"); } };
      window.nothing = { toJSON() {} };
      window.seven = 7n;
    </script>`,
  );
  for (const name of ["cycle", "big", "throws"]) {
    expect(await byValue(cdpSession, name), name).toBeNull();
  }
  expect(await byValue(cdpSession, "reads")).toBe(1);
  const result = async (expression: string) =>
    (await cdpSession.send("Runtime.evaluate", { expression, returnByValue: true })).result;
  expect(await result("nothing")).toEqual({ type: "undefined" });
  expect(await result("seven")).toMatchObject({ type: "bigint", description: "7" });
  expect(await result("seven")).toEqual(await result("7n"));
});

test("replies survive a page that replaces JSON", async ({ page, cdpSession }) => {
  await setContent(
    page,
    `<!doctype html><script>
      window.data = { a: [1, "x"] };
      window.n = 5;
      JSON.stringify = () => '{"hooked":1}';
      JSON.parse = () => ({ hooked: 2 });
    </script>`,
  );
  expect(await byValue(cdpSession, "data")).toEqual({ a: [1, "x"] });
  expect(await byValue(cdpSession, "({ b: [2] })")).toEqual({ b: [2] });
  expect(await byValue(cdpSession, "'te' + 'xt'")).toBe("text");
  expect(await byValue(cdpSession, "n")).toBe(5);
  expect(await byValue(cdpSession, "n > 1")).toBe(true);
  expect(await byValue(cdpSession, "window.missing ?? null")).toBeNull();
  expect(await byValue(cdpSession, "void n")).toBeUndefined();
});

test("a page value that holds an expression's object keeps what Boa reads", async ({
  page,
  cdpSession,
}) => {
  await setContent(page, `<!doctype html><script>window.held = { page: [1] };</script>`);
  const trap = "(target, key) => (key === 'toJSON' ? undefined : 7)";
  expect(
    await byValue(cdpSession, `held.boa = new Proxy({ a: 1 }, { get: ${trap} }); held`),
  ).toEqual({ page: [1], boa: { a: 7 } });
  for (const lossy of ["{ x: 1n }", "{ get x() { throw new Error('getter'); } }"]) {
    expect(await byValue(cdpSession, `held.boa = ${lossy}; held`), lossy).toBeNull();
  }
});

test("a page's toJSON can return or stringify an expression's object", async ({
  page,
  cdpSession,
}) => {
  await setContent(
    page,
    `<!doctype html><script>
      window.box = { value: null, toJSON() { return this.value; } };
      window.guarded = {
        data: null,
        busy: false,
        toJSON() {
          if (this.busy) return "busy";
          this.busy = true;
          const copy = JSON.parse(JSON.stringify(this.data));
          this.busy = false;
          return { copy };
        },
      };
    </script>`,
  );
  expect(await byValue(cdpSession, "box.value = new Uint8Array([7]); box")).toEqual({ 0: 7 });
  expect(await byValue(cdpSession, "box.value = { id: 5n, name: 'x' }; box")).toBeNull();
  expect(await byValue(cdpSession, "guarded.data = { b: [1] }; guarded")).toEqual({
    copy: { b: [1] },
  });
  expect(await byValue(cdpSession, "guarded.busy")).toBe(false);
});

test("a page value whose getter calls back into evaluated code answers", async ({
  page,
  cdpSession,
}) => {
  await setContent(
    page,
    `<!doctype html><script>
      window.served = 0;
      window.calls = { get answer() { return window.fromBoa({ n: 20 }); } };
      window.count = { get n() { served++; return window.fromBoa({ n: 1 }).n; } };
    </script>`,
  );
  await cdpSession.send("Runtime.evaluate", {
    expression: "window.fromBoa = (o) => ({ n: o.n + 1, list: [o.n] }); 1",
  });
  expect(await byValue(cdpSession, "calls")).toEqual({ answer: { n: 21, list: [20] } });
  expect(await byValue(cdpSession, "count")).toEqual({ n: 2 });
  expect(await byValue(cdpSession, "served")).toBe(1);
});
