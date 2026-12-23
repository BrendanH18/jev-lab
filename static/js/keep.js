// Keeping parts of a long page from one redraw to the next. Bulk loads it: 200 rows are tens of thousands of elements.
import { h, place } from "./dom.js";

const keptNodes = new WeakMap(); // owner -> Map of key -> { inputs, node }
// The node last drawn for `key`, while everything it was drawn from is the same, or a new one. `inputs` holds every
// value that `draw` and the handlers in it read and that can change while `owner`, such as a report, stays.
export function keep(owner, key, inputs, draw) {
  if (!keptNodes.has(owner)) keptNodes.set(owner, new Map());
  const last = keptNodes.get(owner).get(key);
  if (last && inputs.every((value, i) => value === last.inputs[i])) return last.node;
  const node = draw();
  keptNodes.get(owner).set(key, { inputs, node });
  return node;
}

// h() for a box that stays in the page, with its scroll position, while what is in it changes. `attrs` is read once.
export function keepBox(owner, key, tag, attrs, ...children) {
  const box = keep(owner, key, [], () => h(tag, attrs));
  place(box, children);
  return box;
}

// A kept, scrolling list of cards. In a long one the browser skips the cards out of view (.queue-list.long) and gives
// them the height measured here, so the scroll bar and the end of the list are right before anyone gets there. A short
// one may be the only thing that gives the page its height.
export function cardList(owner, total, attrs, ...cards) {
  const long = total > 12;
  const list = keepBox(owner, "list", "div", { ...attrs, class: long ? "queue-list long" : "queue-list" }, ...cards);
  if (long) measureCards(list);
  return list;
}

const CARDS_A_FRAME = 10;
const EDGES = ["paddingTop", "paddingBottom", "borderTopWidth", "borderBottomWidth"];
const measurers = new WeakMap(); // list -> starts measuring its cards that have no height for its width yet
function measureCards(list) {
  if (!measurers.has(list)) measurers.set(list, measurer(list));
  measurers.get(list)();
}
function measurer(list) {
  const widths = new WeakMap(); // card -> the width of the list when the card was measured
  let width = 0;
  let waiting = false;
  let drawn = []; // the cards drawn for this frame, with their heights
  const start = () => {
    if (!waiting) requestAnimationFrame(step);
    waiting = true;
  };
  const step = () => {
    waiting = false;
    for (const [card, height] of drawn) {
      card.style.containIntrinsicHeight = `auto ${height}px`;
      card.classList.remove("measuring");
    }
    drawn = [];
    if (!width || !list.isConnected) return;
    if (list.checkVisibility?.({ contentVisibilityAuto: true }) === false) {
      // The browser would go on using the heights it remembers from when the panel was last in view.
      list.closest(".skip-offscreen")?.addEventListener("contentvisibilityautostatechange", start, { once: true });
      return;
    }
    const cards = [...list.children].filter((card) => widths.get(card) !== width).slice(0, CARDS_A_FRAME);
    for (const card of cards) card.classList.add("measuring");
    for (const card of cards) {
      const style = getComputedStyle(card);
      const edges = EDGES.reduce((sum, edge) => sum + Number.parseFloat(style[edge]), 0);
      drawn.push([card, card.getBoundingClientRect().height - edges]);
      widths.set(card, width);
    }
    if (cards.length) start();
  };
  new ResizeObserver(([entry]) => {
    width = entry.contentRect.width; // 0 while the panel is hidden
    start();
  }).observe(list);
  return start;
}

// Scrolls a card of a long list to the middle, and again once the cards around it are drawn: they may not have been
// measured yet.
export function centerCard(card) {
  card.scrollIntoView({ block: "center" });
  requestAnimationFrame(() =>
    requestAnimationFrame(() => card.isConnected && card.scrollIntoView({ block: "center" })),
  );
}

// Lets the page draw and take input between two pieces of work.
export const nextTask = () => new Promise((resolve) => setTimeout(resolve));
