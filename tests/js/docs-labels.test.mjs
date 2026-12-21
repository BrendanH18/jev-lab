// docs/workbench.md names the controls a reader selects in bold, such as **Run check** or **Inspect JSON**. This test
// fails when a bolded label no longer appears in the app's UI source (static/*.html and static/js/*.js), so renaming or
// removing a documented control also means fixing the guide. Bold in the guide is for UI text; write terms and
// emphasis in italics instead.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";

const ROOT = new URL("../../", import.meta.url);
const read = (path) => readFileSync(new URL(path, ROOT), "utf8");

// Bold text in the guide that the app does not render from static/. Keep this short, and say why for each entry.
const NOT_IN_STATIC = new Map([
  // The dataset name the tutorial has the reader type, then find in the Datasets list. It is data, not app text.
  ["Review topics", null],
  // A built-in example's title. The server sends the example gallery, so the title lives in jev/examples.py.
  ["Find it in a photo", "jev/examples.py"],
]);

// Labels the page builds from a value at runtime, which the guide shows with an example value. Each maps to the same
// label with … where the page puts the value. Numbers and N need no entry: they already stand for a value.
const RENDERED = new Map([
  ["Save check to review-topics", "Save check to …"],
  ["Save check to refund-requests", "Save check to …"],
  ["Download gate.py", "Download …"],
  ["Use A in Build", "Use … in Build"],
  ["Use B in Build", "Use … in Build"],
  ["A first, then B", "… first, then …"],
  ["B first, then A", "… first, then …"],
  ["Put N rows in the rows box", "Put … in the rows box"],
]);

const ENTITIES = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: "\u00a0",
  hellip: "\u2026",
};

function decodeEntities(text) {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, name) => {
    if (name[0] !== "#") return ENTITIES[name.toLowerCase()] ?? whole;
    const hex = name[1] === "x" || name[1] === "X";
    return String.fromCodePoint(hex ? Number.parseInt(name.slice(2), 16) : Number(name.slice(1)));
  });
}

// One spelling for characters the guide and the source may write differently.
const normalize = (text) => text.replace(/[\u2018\u2019]/g, "'").replace(/\u00a0/g, " ");

const codePoint = (_, braced, plain) => String.fromCodePoint(Number.parseInt(braced || plain, 16));

// A regex literal can follow these tokens; after anything else, / divides.
const BEFORE_REGEX = /^(?:[(,=:[!&|?{};+\-*%<>~^]|return|typeof|case|in|of|void|delete|throw|new|else|do|)$/;

// The contents of a script's string and template literals, one per line, so code, property names and comments never
// count as UI text. Each ${…} in a template becomes ${}, and a template nested inside one is listed on its own.
function jsLiterals(code) {
  const out = [];
  let i = 0;
  const quoted = (end) => {
    let text = "";
    for (i++; i < code.length && code[i] !== end && code[i] !== "\n"; i++)
      text += code[i] === "\\" ? code[i++] + code[i] : code[i];
    i++;
    return text;
  };
  const template = () => {
    let text = "";
    for (i++; i < code.length && code[i] !== "`"; ) {
      if (code[i] === "\\") text += code[i++] + code[i++];
      else if (code[i] === "$" && code[i + 1] === "{") {
        i += 2;
        // biome-ignore lint/suspicious/noTemplateCurlyInString: the placeholder that stands for each ${…}
        text += "${}";
        scan(true);
      } else text += code[i++];
    }
    i++;
    return text;
  };
  const skipRegex = () => {
    let inClass = false;
    for (i++; i < code.length && code[i] !== "\n"; i++) {
      if (code[i] === "\\") i++;
      else if (code[i] === "[") inClass = true;
      else if (code[i] === "]") inClass = false;
      else if (code[i] === "/" && !inClass) break;
    }
    for (i++; /[a-z]/.test(code[i] ?? ""); ) i++;
  };
  // Scan code until the end, or, inside ${…}, until its closing brace.
  function scan(inInterpolation) {
    let depth = 0;
    let previous = "";
    while (i < code.length) {
      const c = code[i];
      if (c === "/" && code[i + 1] === "/") {
        const end = code.indexOf("\n", i);
        i = end < 0 ? code.length : end;
      } else if (c === "/" && code[i + 1] === "*") {
        const end = code.indexOf("*/", i + 2);
        i = end < 0 ? code.length : end + 2;
      } else if (c === '"' || c === "'") {
        out.push(quoted(c));
        previous = c;
      } else if (c === "`") {
        out.push(template());
        previous = c;
      } else if (c === "/" && BEFORE_REGEX.test(previous)) {
        skipRegex();
        previous = "/";
      } else if (/[\p{L}\p{N}_$]/u.test(c)) {
        const word = code.slice(i).match(/^[\p{L}\p{N}_$]+/u)[0];
        i += word.length;
        previous = word;
      } else {
        if (c === "{") depth++;
        if (c === "}" && depth-- === 0 && inInterpolation) {
          i++;
          return;
        }
        if (!/\s/.test(c)) previous = c;
        i++;
      }
    }
  }
  scan(false);
  return out.join("\n");
}

// The text a page can show: HTML text and user-visible attributes without markup, comments, scripts or styles, plus
// the scripts' string literals, with entities and escapes decoded.
function uiSource() {
  const html = readdirSync(new URL("static/", ROOT))
    .filter((f) => f.endsWith(".html"))
    .map((f) => {
      // Strip until nothing changes, so removing one block can't leave another behind.
      let page = read(`static/${f}`);
      for (let before = ""; before !== page; ) {
        before = page;
        page = page.replace(/<!--[\s\S]*?-->|<(script|style)\b[\s\S]*?<\/\1>/gi, "");
      }
      const attributes = [...page.matchAll(/\s(?:title|aria-label|placeholder|value|alt|label)="([^"]*)"/gi)];
      return decodeEntities([page.replace(/<[^>]*>/g, "\n"), ...attributes.map((m) => m[1])].join("\n"));
    });
  const js = readdirSync(new URL("static/js/", ROOT))
    .filter((f) => f.endsWith(".js"))
    .map((f) =>
      jsLiterals(read(`static/js/${f}`))
        .replace(/\\u\{([0-9a-f]+)\}|\\u([0-9a-f]{4})/gi, codePoint)
        .replace(/\\(['"`])/g, "$1"),
    );
  return normalize([...html, ...js].join("\n"));
}

// Every **bold** span outside fenced code, with line breaks inside it joined.
function boldSpans(markdown) {
  const prose = markdown.replace(/^[ \t]*```[\s\S]*?^[ \t]*```/gm, "");
  return [...prose.matchAll(/\*\*(?=\S)([\s\S]+?)(?<=\S)\*\*/g)].map((m) => m[1].replace(/\s+/g, " "));
}

// Bold that is not a label by its shape: a run-in lead that ends a sentence ("**Rows.**", but not a trailing "...")
// or a code-like name.
const isLabelShaped = (text) => !/(?<!\.)\.$/.test(text) && !text.includes("`");

const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const edge = (body) => new RegExp(`(?<![\\p{L}\\p{N}_])${body}(?![\\p{L}\\p{N}_])`, "u");
const INTERPOLATION = "\\$\\{\\}";
const PLACEHOLDER = /(?<![\p{L}\p{N}_])(?:\d+|N)(?![\p{L}\p{N}_])|…/gu;

// The patterns a documented label may match in the source: the label as written, then, when it has a value in it, a
// template literal with ${…} for each value. In that form a plural may also be built, as in `call${n === 1 ? "" : "s"}`.
function patterns(label) {
  const text = normalize(decodeEntities(RENDERED.get(label) ?? label)).replace(/(?<=\S)(?:…|\.\.\.)$/, "");
  const found = [edge(escapeRegExp(text))];
  const parts = text.split(PLACEHOLDER);
  if (parts.length > 1) {
    const literal = (part) =>
      escapeRegExp(part).replace(/(\p{L}{2,})s(?![\p{L}\p{N}_])/gu, (_, stem) => `${stem}(?:s|${INTERPOLATION})`);
    found.push(edge(parts.map(literal).join(INTERPOLATION)));
  }
  return found;
}

const guide = read("docs/workbench.md");
const spans = boldSpans(guide);
const source = uiSource();

test("only string and template literals count as script text", () => {
  // biome-ignore lint/suspicious/noTemplateCurlyInString: script source for the scanner, templates and all
  const code = 'x.accuracy; f("Run"); /* "a" */ t = `Add ${n ? `${n} of` : m} row${s}`; /"/.test(y) // "b"\n';
  // biome-ignore lint/suspicious/noTemplateCurlyInString: the scanner's placeholders for each ${…}
  assert.equal(jsLiterals(code), ["Run", "${} of", "Add ${} row${}"].join("\n"));
});

test("the guide has bold labels to check", () => {
  assert.ok(spans.length > 150, `found only ${spans.length} bold spans in docs/workbench.md`);
});

test("every bold label in the Workbench guide appears in the UI source", () => {
  const labels = [...new Set(spans)].filter((label) => isLabelShaped(label) && !NOT_IN_STATIC.has(label));
  const missing = labels.filter((label) => !patterns(label).some((pattern) => pattern.test(source)));
  assert.deepEqual(
    missing,
    [],
    "docs/workbench.md names these in bold, but static/ has no such text. Rename the label in the guide to match the " +
      "control, write a term in italics, or, for a label built at runtime, add its example to RENDERED.",
  );
});

test("labels kept outside static/ still exist where the allowlist says", () => {
  for (const [label, file] of NOT_IN_STATIC) {
    assert.ok(spans.includes(label), `${label} is no longer bold in the guide; drop it from NOT_IN_STATIC`);
    if (file) assert.ok(read(file).includes(label), `${label} is not in ${file}`);
  }
  for (const label of RENDERED.keys())
    assert.ok(spans.includes(label), `${label} is no longer bold in the guide; drop it from RENDERED`);
});
