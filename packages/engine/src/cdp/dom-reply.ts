// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
// https://opensource.org/licenses/Apache-2.0

// Reads and bounds the DOM trees a page isolate sends.

import type { Protocol } from "devtools-protocol";

import { readJsonChunks, type QueryDomResult } from "./page-session.ts";

// Twice the page's reply budget. A character takes at most two bytes here per byte counted
// there, except control characters, which take six.
const MAX_DOM_JSON_BYTES = 64 * 1024 * 1024;

// A DOM reply is page-shaped data the engine walks and then JSON-serializes to the CDP
// client. Shared references make that walk exponential, so a reply must be a plain tree.
// Each record and array counts once, so 2^20 containers is ~350k nodes: a CDP node costs
// about three. That is tens of MiB of JSON, several times the 16 MiB document cap.
const MAX_DOM_REPLY_CONTAINERS = 1 << 20;
// The accessibility builder recursed once per element level and overflowed the worker
// stack at about 1535 levels, so half of that is the largest depth with a 2x margin. JSON
// serialization and other recursive consumers handle far less than that in practice.
const MAX_DOM_REPLY_DEPTH = 767;

function rejectDomReply(reason: string): Error {
  return new Error(`DOM reply from the page isolate ${reason}`);
}

export function assertDomReplyGraph(root: unknown): void {
  if (!isRecord(root)) return;
  const seen = new WeakSet<object>();
  const stack: Array<{ node: object; depth: number }> = [{ node: root, depth: 0 }];
  let containers = 0;
  while (stack.length > 0) {
    const frame = stack.pop();
    if (!frame) continue;
    const { node, depth } = frame;
    if (seen.has(node)) throw rejectDomReply("repeats an object reference");
    seen.add(node);
    // Count each record and array once, not each of its properties or slots.
    containers += 1;
    if (containers > MAX_DOM_REPLY_CONTAINERS) throw rejectDomReply("is too large");
    if (depth > MAX_DOM_REPLY_DEPTH) throw rejectDomReply("nests too deeply");
    const isArray = Array.isArray(node);
    let slots = 0;
    for (const key of Reflect.ownKeys(node)) {
      // RPC results carry symbol keys such as Symbol.dispose; JSON drops them and the engine
      // never reads them. Array `length` is checked against the index keys below.
      if (typeof key === "symbol") continue;
      if (isArray && key === "length") continue;
      if (isArray && isArrayIndexKey(key)) slots += 1;
      const descriptor = Object.getOwnPropertyDescriptor(node, key);
      if (!descriptor) continue;
      if (descriptor.get !== undefined || descriptor.set !== undefined) {
        throw rejectDomReply("has an accessor");
      }
      if (isRecord(descriptor.value)) {
        stack.push({ node: descriptor.value, depth: isArray ? depth : depth + 1 });
      }
    }
    // Consumers visit an array once per slot (`for..of`, `JSON.stringify`), so holes cost
    // work the record budget does not see. Builders emit dense arrays; a reply never has one.
    if (isArray && slots !== node.length) throw rejectDomReply("has a sparse array");
  }
}

function isArrayIndexKey(key: string): boolean {
  const index = Number(key);
  return Number.isInteger(index) && index >= 0 && String(index) === key;
}

/** The root node of a `getDocument` reply, or null when the page could not read its document. */
export async function documentReplyRoot(
  reply: QueryDomResult<"getDocument">,
): Promise<Protocol.DOM.Node | null> {
  if (reply.json === undefined) return null;
  // The text is not kept in a variable: a large one is freed as soon as it is parsed.
  const root = parseDomReply(await domReplyText(reply.json));
  assertParsedDomReply(root);
  // SAFETY: page-shaped data. Its consumers check or tolerate every field, as they did for the
  // cloned object this replaced.
  return root as Protocol.DOM.Node;
}

async function domReplyText(json: Uint8Array | ReadableStream<Uint8Array>): Promise<string> {
  if (json instanceof Uint8Array) {
    if (json.byteLength > MAX_DOM_JSON_BYTES) throw rejectDomReply("is too large");
    return new TextDecoder("utf-8", { ignoreBOM: true, fatal: true }).decode(json);
  }
  if (!(json instanceof ReadableStream)) throw rejectDomReply("has no JSON text");
  const pieces: string[] = [];
  // A cut stream needs no length check: the last byte of a node is the brace that ends it.
  const keep = (piece: string) => pieces.push(piece);
  await readJsonChunks(json, MAX_DOM_JSON_BYTES, "DOM reply", keep, true);
  return pieces.join("");
}

function parseDomReply(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    // The parser's own message quotes the page's text.
    throw rejectDomReply("is not valid JSON");
  }
}

/**
 * Bounds a parsed reply as `assertDomReplyGraph` bounds a cloned one. `JSON.parse` only builds
 * plain trees, so there is no shared reference, accessor or hole to look for.
 */
function assertParsedDomReply(root: unknown): void {
  if (!isRecord(root) || Array.isArray(root)) throw rejectDomReply("is not a node");
  const nodes: object[] = [root];
  const depths = [0];
  let containers = 0;
  for (let node = nodes.pop(); node !== undefined; node = nodes.pop()) {
    const depth = depths.pop() ?? 0;
    containers += 1;
    if (containers > MAX_DOM_REPLY_CONTAINERS) throw rejectDomReply("is too large");
    if (depth > MAX_DOM_REPLY_DEPTH) throw rejectDomReply("nests too deeply");
    const inArray = Array.isArray(node);
    const values: unknown[] = Array.isArray(node) ? node : Object.values(node);
    for (const value of values) {
      if (!isRecord(value)) continue;
      nodes.push(value);
      // A record in an array is one level with it. An array in an array never occurs in a
      // tree, so it counts as a level and cannot nest without limit.
      depths.push(inArray && !Array.isArray(value) ? depth : depth + 1);
    }
  }
}

function isRecord(value: unknown): value is object {
  return typeof value === "object" && value !== null;
}
