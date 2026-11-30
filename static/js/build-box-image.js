// A Box answer carries coordinates but no image id. Place it only when the
// request identifies one image, or when the request has just one attachment.
function lookup(state, path) {
  if (state && typeof state === "object" && Object.hasOwn(state, path)) return state[path];
  let node = state;
  const parts = path
    .replace(/\[(\d+)\]/g, ".$1")
    .split(".")
    .filter(Boolean);
  for (const part of parts) {
    if (!node || typeof node !== "object" || !Object.hasOwn(node, part)) return undefined;
    node = node[part];
  }
  return node;
}

export function imageFor(question, state, images) {
  if (images.length < 2) return images[0] ?? null;
  const byRef = new Map(images.map((image) => [image.ref, image]));
  // Match the server's left-to-right, longest-reference-first scan. Validated
  // asset ids contain only letters, digits, hyphens, underscores and dots.
  const refs = [...byRef.keys()].sort((a, b) => b.length - a.length);
  const pattern = new RegExp(refs.map((ref) => ref.replaceAll(".", "\\.")).join("|"), "g");
  const matched = new Set();
  function scan(value) {
    if (typeof value === "string") {
      const literal = value.replace(/`([^`]+)`/g, (match, path) => {
        const ref = lookup(state, path.trim());
        if (!byRef.has(ref)) return match;
        matched.add(ref);
        return " ";
      });
      for (const [ref] of literal.matchAll(pattern)) matched.add(ref);
    } else if (value && typeof value === "object") {
      for (const child of Object.values(value)) scan(child);
    }
  }
  scan(question.instructions);
  return matched.size === 1 ? byRef.get([...matched][0]) : null;
}
