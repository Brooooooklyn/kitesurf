// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
// https://opensource.org/licenses/Apache-2.0
import { describe, expect, it } from "vitest";
import { buildTree } from "../src/cdp/accessibility.ts";
import { domDomain } from "../src/cdp/dom.ts";
import { registerEnsurePageScript } from "../src/cdp/page-session.ts";
import type { DispatchCtx } from "../src/cdp/dispatch.ts";
import type { CdpRequest, TargetState } from "../src/cdp/types.ts";
import type { DomHandle } from "../src/wasm.ts";
import { testClient } from "./client-state.ts";

const handleDom = (ctx: DispatchCtx, req: CdpRequest) => domDomain.run(ctx, req);
type Node = Record<string, unknown>;
const node = (over: Node = {}): Node => ({ nodeId: 2, nodeType: 1, nodeName: "DIV", ...over });
const doc = (...children: unknown[]): Node =>
  node({ nodeId: 1, nodeType: 9, nodeName: "#document", children });
const chain = (depth: number, branch: number): Node => {
  let child = node();
  for (let i = 0; i < depth; i++) child = node({ children: Array(branch).fill(child) });
  return child;
};
// The page-side sanitizer keeps an own `contentDocument`, so a DAG there expands.
const dag = (): Node => ({ ...doc(), contentDocument: chain(17, 2) });
const loop = doc();
(loop.children as Node[]).push(loop);
const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
// The document read answers JSON; `describe` answers the cloned objects of the other DOM reads.
const reply = (json: unknown) => ({ queryDom: async () => ({ json }) });
const ps = (root: Node) => reply(encode(root));
const described = (root: Node) => ({ queryDom: async () => ({ node: root }) });
// The accessibility tree is built in Rust from the document snapshot, so the snapshot is the
// only page-shaped graph the builder walks.
const TREE = JSON.stringify({
  nodes: [
    {
      nodeId: "root-F",
      ignored: false,
      role: { type: "internalRole", value: "RootWebArea" },
      name: { type: "computedString", value: "" },
      backendDOMNodeId: 0,
      childIds: [],
    },
  ],
});
function treeBuilder(root: Node) {
  const snapshot = () => Promise.resolve({ json: encode(root) });
  const treeStream = () =>
    Promise.resolve({
      byteLength: new TextEncoder().encode(TREE).byteLength,
      json: new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(TREE));
          controller.close();
        },
      }),
    });
  return {
    call: { getDocument: snapshot, accessibilityTree: treeStream },
    tryCall: {
      getDocument: snapshot,
      notRenderedNodeIds: async () => ({ displayNone: [], invisible: [] }),
      formStateSnapshot: async () => ({ values: [], checked: [], selected: [] }),
    },
  };
}
const treeTarget = (): TargetState =>
  // oxlint-disable-next-line kitesurf/no-chained-type-assertions -- only the fields buildTree reads.
  ({ type: "page", frameId: "F", url: "", title: "" }) as unknown as TargetState;
// A wide reply: every element has one attribute and no children. Before the reply budget
// counted each array element twice this exceeded the node budget at roughly this size.
const wideDocument = (count: number): Node =>
  doc(
    ...Array.from({ length: count }, (_, i) =>
      node({
        nodeId: i + 3,
        backendNodeId: i + 3,
        localName: "div",
        nodeValue: "",
        childNodeCount: 0,
        attributes: ["data-x", "1"],
        children: [],
      }),
    ),
  );
// CDP sends attributes as a flat [name, value, …] array, so an ordinary element with many
// attributes is many property slots but one array. A 50k-element page with 96 entries is
// 5.2M properties and only 150k containers, which is what large list pages look like.
const attributedDocument = (elements: number, entries: number): Node => {
  const flat = Array.from({ length: entries }, (_, i) => (i % 2 === 0 ? `data-a${i}` : "v"));
  return doc(
    ...Array.from({ length: elements }, (_, i) =>
      node({
        nodeId: i + 3,
        backendNodeId: i + 3,
        localName: "div",
        nodeValue: "",
        childNodeCount: 0,
        attributes: flat.slice(),
        children: [],
      }),
    ),
  );
};
function call(handler: typeof handleDom, method: string, over: Record<string, unknown> = {}) {
  // oxlint-disable-next-line kitesurf/no-chained-type-assertions -- only the fields these handlers read are set.
  const target = {
    sessions: new Set(["s1"]),
    domEnabledSessions: new Set<string>(),
    ...over,
  } as unknown as TargetState;
  const ctx = {
    browser: { targets: new Map([["t1", target]]) },
    emit: () => {},
    client: testClient(),
  };
  // oxlint-disable-next-line kitesurf/no-chained-type-assertions -- partial dispatch fixture.
  return handler(ctx as unknown as DispatchCtx, { method, sessionId: "s1" } as CdpRequest);
}
describe("DOM replies from the page isolate", () => {
  it.each([
    ["an aliased DAG", "DOM.describeNode", described(dag())],
    ["a cycle", "DOM.describeNode", described(loop)],
    // 600 levels is a legitimate document, so this now exceeds the raised reply depth limit.
    ["a deep chain", "DOM.describeNode", described(doc(chain(900, 1)))],
    ["a deep document", "DOM.getDocument", ps(doc(chain(900, 1)))],
  ])("rejects a reply graph with %s", async (_name, method, pageScript) => {
    const error = await call(handleDom, method, { pageScript, frames: new Map() }).then(
      () => null,
      (err: Error) => err,
    );
    expect(error?.message).toMatch(/DOM reply/);
  });
  it("rejects a too deep document snapshot in the accessibility tree builder", async () => {
    const error = await buildTree(treeBuilder(doc(chain(900, 1))), treeTarget()).then(
      () => null,
      (err: Error) => err,
    );
    expect(error?.message).toMatch(/DOM reply/);
  });
  it("accepts a wide document whose JSON is under the document cap", async () => {
    const root = wideDocument(100_000);
    const r = (await call(handleDom, "DOM.getDocument", {
      pageScript: ps(root),
      frames: new Map(),
    })) as { root: Node };
    expect((r.root.children as Node[]).length).toBe(100_000);
    expect(JSON.stringify(r).length).toBeLessThan(16 * 1024 * 1024);
  });
  it("accepts a page-shaped attributed document with 50k elements", async () => {
    const root = attributedDocument(50_000, 96);
    const r = (await call(handleDom, "DOM.getDocument", {
      pageScript: ps(root),
      frames: new Map(),
    })) as { root: Node };
    expect((r.root.children as Node[]).length).toBe(50_000);
  });
  it("rejects a reply with more containers than the budget", async () => {
    // 1.2M records plus the root and its children array is ~14% over the container budget.
    const root = doc();
    root.children = Array.from({ length: 1_200_000 }, () => node());
    const error = await call(handleDom, "DOM.getDocument", {
      pageScript: ps(root),
      frames: new Map(),
    }).then(
      () => null,
      (err: Error) => err,
    );
    expect(error?.message).toMatch(/is too large/);
  });
  it("rejects a reply with a sparse array", async () => {
    // A hole-only `children`, hidden from `Object.keys`, costs consumers one visit and
    // 21M JSON chars per slot.
    const children: Node[] = [];
    children.length = 4_194_304;
    const root = doc();
    Object.defineProperty(root, "children", { value: children, enumerable: false });
    const error = await call(handleDom, "DOM.describeNode", {
      pageScript: described(root),
      frames: new Map(),
    }).then(
      () => null,
      (err: Error) => err,
    );
    expect(error?.message).toMatch(/sparse array/);
  });
  it("rejects a non-enumerable accessor without running it", async () => {
    // A consumer reads `children` on every node it walks, so a hidden accessor must be rejected
    // before that walk and never invoked.
    let getterCalls = 0;
    const child = node();
    Object.defineProperty(child, "children", {
      enumerable: false,
      configurable: true,
      get() {
        getterCalls += 1;
        return [];
      },
    });
    const error = await call(handleDom, "DOM.describeNode", {
      pageScript: described(doc(child)),
      frames: new Map(),
    }).then(
      () => null,
      (err: Error) => err,
    );
    expect(error?.message).toMatch(/accessor/);
    expect(getterCalls).toBe(0);
  });
  it("accepts the symbol keys an RPC result carries", async () => {
    const root = doc(node());
    Object.defineProperty(root, Symbol.dispose, { value: () => {}, enumerable: false });
    const r = (await call(handleDom, "DOM.describeNode", {
      pageScript: described(root),
      frames: new Map(),
    })) as { node: Node };
    expect(r.node).toBeDefined();
  });
  it("accepts nesting depth 600", async () => {
    const root = doc(chain(600, 1));
    const r = (await call(handleDom, "DOM.getDocument", {
      pageScript: ps(root),
      frames: new Map(),
    })) as { root: Node };
    expect(r.root).toBeTruthy();
  });
  it("accepts a document snapshot at nesting depth 600 in the tree builder", async () => {
    const built = await buildTree(treeBuilder(doc(chain(600, 1))), treeTarget());
    expect(built?.nodes.length).toBe(1);
  });
  it("keeps frame ids and strips sidecars from a valid tree", async () => {
    registerEnsurePageScript(() => null);
    const frame = { frameId: "child", isCrossOrigin: true, ownerBackendNodeId: 17 };
    const frames = new Map([["c", frame]]);
    const root = doc(node({ backendNodeId: 17, nodeName: "IFRAME", attributeNamespaces: [] }));
    // oxlint-disable-next-line kitesurf/no-chained-type-assertions -- only getDocument is stubbed.
    const dom = {
      documentBudgetError: () => null,
      getDocument: () => root,
    } as unknown as DomHandle;
    const r = (await call(handleDom, "DOM.getDocument", { dom, frames })) as { root: Node };
    expect((r.root.children as Node[])[0]?.frameId).toBe("child");
    expect(JSON.stringify(r.root)).not.toContain("attributeNamespaces");
  });

  const text = (value: string) => new TextEncoder().encode(value);
  const VALID = JSON.stringify(doc());
  const invalidUtf8 = text(VALID.replace("#document", "~"));
  invalidUtf8[invalidUtf8.indexOf("~".charCodeAt(0))] = 0xff;
  const nested = (depth: number) => `{"x":${"[".repeat(depth)}${"]".repeat(depth)}}`;
  it.each([
    ["truncated text", text(VALID.slice(0, -1)), /not valid JSON/],
    ["a second value", text(`${VALID},"id":9,"result":{}`), /not valid JSON/],
    ["a byte order mark", text(`\ufeff${VALID}`), /not valid JSON/],
    ["no text", text(""), /not valid JSON/],
    ["a value that is not a node", text("[]"), /not a node/],
    ["null", text("null"), /not a node/],
    ["deeply nested arrays", text(nested(2000)), /nests too deeply/],
    ["invalid UTF-8", invalidUtf8, /decode/],
    ["an object in place of the text", doc(), /has no JSON text/],
    ["a string in place of the text", VALID, /has no JSON text/],
  ])("rejects a document reply with %s", async (_name, json, message) => {
    const error = await call(handleDom, "DOM.getDocument", {
      pageScript: reply(json),
      frames: new Map(),
    }).then(
      () => null,
      (err: Error) => err,
    );
    expect(error?.message).toMatch(message);
    // The parser's message would quote page text to the client.
    expect(error?.message).not.toContain("nodeName");
  });

  it("refuses document text over its cap before reading it", async () => {
    const over = 64 * 1024 * 1024 + 1;
    const whole = await call(handleDom, "DOM.getDocument", {
      pageScript: reply(new Uint8Array(over)),
      frames: new Map(),
    }).then(
      () => null,
      (err: Error) => err,
    );
    expect(whole?.message).toMatch(/is too large/);

    let pulls = 0;
    let cancelled = false;
    const chunk = new Uint8Array(1024 * 1024).fill(0x20);
    const endless = new ReadableStream<Uint8Array>({
      pull: (controller) => {
        pulls += 1;
        controller.enqueue(chunk);
      },
      cancel: () => {
        cancelled = true;
      },
    });
    const streamed = await call(handleDom, "DOM.getDocument", {
      pageScript: reply(endless),
      frames: new Map(),
    }).then(
      () => null,
      (err: Error) => err,
    );
    expect(streamed?.message).toMatch(/more than \d+ bytes/);
    expect(cancelled).toBe(true);
    expect(pulls).toBeLessThan(80);
  });

  it("reads a streamed document as it reads a whole one", async () => {
    const root = doc(node({ nodeValue: "é漢😀" }), node({ attributes: ["a", '\u0001"\\'] }));
    const bytes = encode(root);
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        // One byte at a time splits every character.
        for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
        controller.close();
      },
    });
    const results = await Promise.all(
      [bytes, stream].map((json) =>
        call(handleDom, "DOM.getDocument", { pageScript: reply(json), frames: new Map() }),
      ),
    );
    expect(results).toEqual([{ root }, { root }]);
  });

  it("rejects a stream that ends inside a character", async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encode(doc()));
        controller.enqueue(Uint8Array.of(0xe2, 0x82));
        controller.close();
      },
    });
    const read = call(handleDom, "DOM.getDocument", {
      pageScript: reply(stream),
      frames: new Map(),
    });
    await expect(read).rejects.toThrow();
  });

  it("does not format a budget error that repeats an array", async () => {
    // Joining this array would double its text 60 times.
    let nodes: unknown[] = [0];
    for (let i = 0; i < 60; i++) nodes = [nodes, nodes];
    const budgetError = { nodes, atLeastBytes: 1, budget: 1 };
    for (const method of ["DOM.getDocument", "DOM.describeNode"]) {
      const read = call(handleDom, method, {
        pageScript: { queryDom: async () => ({ budgetError }) },
        frames: new Map(),
      });
      await expect(read).rejects.toThrow(/budget exceeded$/);
    }
  });

  it("sends a repeated key once", async () => {
    const hidden = `{"x":${"[".repeat(5000)}${"]".repeat(5000)},"x":0,${VALID.slice(1)}`;
    const r = await call(handleDom, "DOM.getDocument", {
      pageScript: reply(text(hidden)),
      frames: new Map(),
    });
    expect(JSON.stringify(r)).toBe(JSON.stringify({ root: { x: 0, ...doc() } }));
  });

  it("answers a blank document when the page could not read its own", async () => {
    const r = (await call(handleDom, "DOM.getDocument", {
      pageScript: reply(undefined),
      frames: new Map(),
    })) as { root: Node };
    expect(r.root).toMatchObject({ nodeId: 0, documentURL: "about:blank" });
  });

  it("adds the frame id of a cross-origin frame to its iframe", async () => {
    const frame = { frameId: "child", isCrossOrigin: true, ownerBackendNodeId: 17 };
    const r = (await call(handleDom, "DOM.getDocument", {
      pageScript: ps(doc(node({ backendNodeId: 17, nodeName: "IFRAME" }))),
      frames: new Map([["c", frame]]),
    })) as { root: Node };
    expect((r.root.children as Node[])[0]?.frameId).toBe("child");
  });
});
