// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
// https://opensource.org/licenses/Apache-2.0

import { afterEach, describe, expect, it, vi } from "vitest";
import { packBoaResult, packResult } from "../../page-script/src/pack.ts";
import { pageScriptResultToCdp } from "../src/eval/page-script.ts";

const reply = (raw: string) => pageScriptResultToCdp(packBoaResult(raw, true), true);

afterEach(() => vi.restoreAllMocks());

describe("a by-value reply from Boa", () => {
  it.each([
    ["an object", '{"a":[1]}', { type: "object", value: { a: [1] } }],
    [
      "an object that looks like a record",
      '{"k":"throw"}',
      { type: "object", value: { k: "throw" } },
    ],
    ["an array", "[1,null]", { type: "object", value: [1, null] }],
    ["a string", '"!x\\ud800"', { type: "string", value: "!x\ud800" }],
    ["a number", "-1.5", { type: "number", value: -1.5, description: "-1.5" }],
    ["a boolean", "false", { type: "boolean", value: false }],
    ["null", "null", { type: "object", subtype: "null", value: null }],
    ["undefined", '!{"k":"undef"}', { type: "undefined" }],
    ["a value with no JSON form", '!{"k":"obj"}', { type: "object", subtype: "null", value: null }],
    ["an unknown record", '!{"k":"later"}', { type: "object", subtype: "null", value: null }],
    [
      "a function",
      '!{"k":"fn","d":"() => 1"}',
      { type: "function", value: { __fn: "boaFunction" } },
    ],
    [
      "a bigint",
      '!{"k":"big","v":"7"}',
      { type: "bigint", value: { __bigint: "7" }, description: "7" },
    ],
  ])("sends %s", (_name, raw, expected) => {
    expect(reply(raw)).toEqual({ result: expected });
  });

  it("sends a thrown error as an exception", () => {
    const packed = packBoaResult('!{"k":"throw","message":"m","name":"RangeError"}', true);
    expect(packed).toMatchObject({ ok: false, exception: { message: "m" } });
  });

  it("does not go through the JSON a page can replace", () => {
    vi.spyOn(JSON, "parse").mockReturnValue({ k: "throw" });
    vi.spyOn(JSON, "stringify").mockReturnValue('"hooked"');
    for (const text of ['{"b":1, "a":[2]}', "[1]", '"s"', "5", "true", "null"]) {
      expect(packBoaResult(text, true)).toMatchObject({ ok: true, valueJson: text });
    }
    const none = packBoaResult('!{"k":"undef"}', true);
    expect(none).toMatchObject({ ok: true, type: "undefined", valueJson: undefined });
  });
});

describe("a value packed in V8", () => {
  it("keeps what JSON alone would drop or refuse", () => {
    const packed = packResult({ a: 1n, b: undefined, c: [() => 1] }, true);
    expect(packed.valueJson).toBe('{"a":{"__bigint":"1"},"c":[{"__fn":"anonymous"}]}');
    expect(packed.serializationError).toBeNull();
  });

  it("has no text when it has no JSON form", () => {
    expect(packResult(undefined, true).valueJson).toBeUndefined();
    expect(packResult({ toJSON: () => undefined }, true).valueJson).toBeUndefined();
  });

  it("stops at its node budget", () => {
    const packed = packResult([1, 2, 3], true, 2);
    expect(packed.valueJson).toBeUndefined();
    expect(packed.serializationError).toMatch(/budget/);
  });
});
