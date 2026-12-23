// Plain objects standing in for dom.js's h(), for tests that rebuild one render function from the page's source and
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

// keep.js's keep(), keepBox() and cardList() without the keeping: these trees are read once.
export const keep = (_owner, _key, _inputs, draw) => draw();
export const keepBox = (_owner, _key, tag, attrs, ...children) => h(tag, attrs, ...children);
export const cardList = (_owner, _total, attrs, ...cards) => h("div", { ...attrs, class: "queue-list" }, ...cards);

// A node and everything under it, text included only as its parent's children.
export const descendants = (node) => [
  node,
  ...(node?.children || []).flatMap((child) => (typeof child === "object" ? descendants(child) : [])),
];
export const find = (node, tag) => descendants(node).filter((child) => child?.tag === tag);
export const textOf = (node) => (typeof node === "object" ? node.children.map(textOf).join(" ") : String(node));
