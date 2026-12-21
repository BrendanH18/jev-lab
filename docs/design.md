# Interface design

Rules for the pages in `static/`. They exist so every page looks like one app and a change to a token
changes every page. Styles live in `static/css`. HTML has no `<style>` blocks or `style` attributes, because
the Content Security Policy blocks them.

## Files

- `static/css/app.css` holds the tokens, base elements, shared components and the utilities below.
- `static/css/<page>.css` holds what only that page needs. A rule two pages need moves to `app.css`.
- Every rule but the tokens sits in a cascade layer: `app`, then `page`, then `utilities`. A later layer wins whatever the selector,
  so a page file can override a shared component and a utility class overrides both.

## Tokens

| Kind | Values |
| --- | --- |
| Text | `--text-xs` 12px, `--text-sm` 13px, `--text-md` 14px (body), `--text-lg` 16px, `--text-xl` 20px, `--text-2xl` 28px |
| Space | `--space-1` 4px, `--space-2` 8px, `--space-3` 12px, `--space-4` 16px, `--space-6` 24px, `--space-8` 32px |
| Radius | `--radius` 10px for panels and dialogs, `--radius-sm` 6px for controls and anything inside a panel |

Use no other text size, and nothing under 12px. The one exception is a page's single result number, such as
Shield's risk. Pill shapes are only for badges, switches and meters.

## Color

- Neutral grays carry the interface in both themes. Text meets WCAG AA (4.5:1) on every panel color, which
  `tests/js/contrast.test.mjs` checks.
- Lime (`--accent`) marks the brand and a view's one primary action. Selection and the current page use a
  neutral background and stronger text.
- Blue (`--series`) is for data. Green, amber and red are for status, always with an icon or a word.

## Layout

- One level of box. A panel has a border. Content inside it is separated by space or a single line, not by
  more bordered boxes. Only inputs and code blocks keep their own border.
- Shadows are only for things that float: menus, dialogs, the drawer and toasts.
- A page starts with its name as the `h1`, one sentence on what it does, and its primary action.
- Labels and table headings are sentence case in the normal font. Question IDs keep the case they were typed in.
- Monospace is for code, IDs, JSON and numbers that line up.
- No emoji, decorative numbering or uppercase labels above headings.
- A view shows what its main task needs: the input, the primary action and the result. Rarely used controls sit behind
  a `<details class="more">` that says what it holds. `more()` in `dom.js` makes one that stays open across redraws. A
  filter or export appears once there is something to filter or export.
- `grid split` makes two equal columns. `grid workspace` puts a form, its result and its policy side by side. Both
  stack on narrow screens.
- Everything works at 390px wide without sideways scrolling, except wide tables inside their own scroll area.
  Generated code wraps its long lines on a phone, and its Copy button, which sits above the code at every width rather
  than over it, and downloads keep the text exactly as written.
  `tests/browser/layout.spec.mjs` checks every page, Workbench panel and dialog at that width.
- When one column puts a view's run button far down the page, the button stays at the foot of the window on narrow
  screens, as Build's and Bulk's **Run** do. A spend preview goes with its button.

## Utilities

JavaScript sets `style` only for values computed at run time, such as a bar's width. Everything else is a class:

| Class | Effect |
| --- | --- |
| `stack` | Grid column, 8px gap |
| `cluster` | Wrapping row, centered, 8px gap |
| `gap-1` `gap-2` `gap-3` `gap-4` | 4, 8, 12 or 16px gap on `stack`, `cluster` or `grid` |
| `mt-1` `mt-2` `mt-3` `mt-4` | 4, 8, 12 or 16px top margin |
| `text-xs` `text-sm` `text-lg` | 12, 13 or 16px text |
| `text-good` `text-warning` `text-critical` | Status text color |
| `muted` `faint` | Quieter text |
| `flush` | No margin |
| `grow` | Takes the free space in a row |
| `measure` | Limits a paragraph to 72 characters |
| `nowrap` `prewrap` `wrap-any` | One line, keep line breaks, or break long words |
| `clickable` | Pointer cursor |
| `hidden` | Not displayed |
