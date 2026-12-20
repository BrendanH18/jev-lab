// Pictures: shown with the boxes a model drew on them, and prepared for a request.
import { load } from "./dialogs.js";
import { h } from "./dom.js";
import { pct } from "./format.js";

// A picture with optional boxes drawn over it. Box edges are fractions of width and height.
export function photoView(url, boxes = [], { alt = "", caption = null } = {}) {
  const frame = h("div", { class: "photo" }, h("img", { src: url, alt }));
  for (const b of boxes.filter(Boolean)) {
    const e = b.box;
    frame.append(
      h(
        "div",
        {
          class: `photo-box${b.dashed ? " dashed" : ""}`,
          style: {
            left: pct(e.left, 2),
            top: pct(e.top, 2),
            width: pct(e.right - e.left, 2),
            height: pct(e.bottom - e.top, 2),
          },
        },
        b.label ? h("span", {}, b.label) : null,
      ),
    );
  }
  return caption ? h("figure", { class: "photo-fig" }, frame, h("figcaption", { class: "faint" }, caption)) : frame;
}

// A picked file as the JPEG the model accepts (photo-prepare.js).
export const prepareImage = async (file) => (await load("./photo-prepare.js", "the photo tools")).prepareImage(file);
