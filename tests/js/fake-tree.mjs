// Plain objects standing in for common.js's h(), for tests that rebuild one render function from the page's source and
// read the tree it returns. Not a test file itself (no .test.mjs suffix).
export const h = (tag, attrs = {}, ...children) => ({
  tag,
  attrs,
  children: children.flat(Infinity).filter((child) => child !== null && child !== undefined && child !== false),
  events: {},
  addEventListener(name, fn) {
    this.events[name] = fn;
  },
});

// A node and everything under it, text included only as its parent's children.
export const descendants = (node) => [
  node,
  ...(node?.children || []).flatMap((child) => (typeof child === "object" ? descendants(child) : [])),
];
export const find = (node, tag) => descendants(node).filter((child) => child?.tag === tag);
export const textOf = (node) => (typeof node === "object" ? node.children.map(textOf).join(" ") : String(node));
