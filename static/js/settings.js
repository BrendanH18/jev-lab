// The API key & safety dialog that the key pill, the command palette and a 401 open: key onboarding, the model for
// this server run, the spend guard and the theme. common.js owns the server status this dialog shows and re-exports
// openSettings, so pages keep importing it from there. A key or model change goes back through setStatus(), which
// redraws the key pill. common.js imports this module, so nothing here may touch an import at load time.

import { THEMES, THEME_LABELS } from "./chrome.js";
import {
  api,
  currentStatus,
  h,
  icon,
  money,
  mount,
  num,
  openLayer,
  pct,
  setStatus,
  setTheme,
  themePreference,
  toast,
  trapTab,
  usd,
} from "./common.js";

let modalOpen = false;
export function openSettings(reason = "") {
  if (modalOpen) return;
  modalOpen = true;
  const status = currentStatus();
  const env = status.env || {};
  const s = status.spend || {};
  const input = h("input", {
    class: "input mono",
    type: "password",
    "aria-label": "TypeSafe API key",
    placeholder: "paste your TypeSafe API key",
    autocomplete: "new-password",
    spellcheck: "false",
  });
  const save = h("input", { type: "checkbox", checked: env.can_save });
  if (!env.can_save) save.disabled = true;
  const error = h(
    "p",
    { role: "alert", style: { color: "var(--critical-text)", minHeight: "18px", fontSize: "12.5px" } },
    reason,
  );
  const connect = h("button", { class: "btn primary" }, icon("key"), "Validate & connect");
  const wrap = h("div", {
    class: "modal-wrap",
    onclick: (e) => {
      if (e.target === wrap) close();
    },
    onkeydown: (e) => trapTab(e, wrap),
  });
  const closeBtn = h("button", { class: "btn ghost", onclick: () => close() }, "Close");
  // Registered before the modal takes focus, so closing it (Escape included) returns focus to what opened it.
  const release = openLayer("settings", () => close());
  const replaceable = !status.configured || status.key_source === "memory";

  const sourceText = {
    env: "the TYPESAFE_API_KEY environment variable",
    file: ".env in the project folder",
    memory: "this server's memory (until restart)",
  }[status.key_source];
  const keySection = h(
    "div",
    { class: "grid", style: { gap: "10px" } },
    status.configured
      ? h(
          "div",
          { class: "callout good" },
          icon("check"),
          h(
            "div",
            {},
            h("b", {}, "Connected"),
            h("div", { class: "muted" }, `Key loaded from ${sourceText}. It is never sent to the browser.`),
          ),
        )
      : h(
          "div",
          { class: "callout" },
          icon("key"),
          h(
            "div",
            {},
            h("b", {}, "No key yet"),
            h(
              "div",
              { class: "muted" },
              "Create one at ",
              h(
                "a",
                { href: "https://console.typesafe.ai/settings/keys", target: "_blank", rel: "noopener" },
                "console.typesafe.ai",
              ),
              ", paste it here, and it is validated against TypeSafe before anything is stored.",
            ),
          ),
        ),
    replaceable ? input : null,
    replaceable
      ? h(
          "label",
          { class: "toggle", style: { alignItems: "flex-start" } },
          save,
          h("span", { class: "track", style: { marginTop: "2px", flex: "none" } }),
          h(
            "span",
            {},
            "Save to ",
            h("code", {}, ".env"),
            " in the project folder so it survives restarts",
            h(
              "div",
              { class: "faint", style: { fontSize: "11.5px", marginTop: "2px" } },
              env.can_save
                ? "Written with owner-only permissions (0600) to a file that is gitignored and not tracked by git. The key never leaves this machine."
                : `Disabled: ${(env.problems || []).join(" ")}`,
            ),
          ),
        )
      : null,
    !replaceable && status.key_source === "file" && env.perms_ok === false
      ? h(
          "div",
          { class: "callout" },
          icon("alert"),
          h(
            "div",
            {},
            h("b", {}, ".env is readable by other users"),
            h("div", { class: "muted" }, "Run ", h("code", {}, "chmod 600 .env"), " to make it owner-only."),
          ),
        )
      : null,
    error,
    h(
      "div",
      { style: { display: "flex", gap: "8px", justifyContent: "flex-end", flexWrap: "wrap" } },
      status.configured
        ? h(
            "button",
            { class: "btn danger", onclick: forget },
            icon("trash"),
            status.key_source === "file"
              ? "Forget key (remove from .env)"
              : status.key_source === "env"
                ? "Ignore env key for this run"
                : "Forget key",
          )
        : null,
      closeBtn,
      replaceable ? connect : null,
    ),
  );

  const budgetPct = s.budget_usd ? Math.min(1, s.spent_usd / s.budget_usd) : 0;
  const spendSection = h(
    "div",
    { class: "grid", style: { gap: "8px" } },
    h("div", { class: "section-label" }, "Spend guard · this server run"),
    h(
      "div",
      { class: "meter" },
      h("i", { style: { width: pct(budgetPct, 1), background: budgetPct > 0.8 ? "var(--warning)" : "var(--series)" } }),
    ),
    h(
      "div",
      { class: "muted", style: { fontSize: "12.5px" } },
      `${usd(s.spent_usd)} of a ${money(s.budget_usd)} budget · ${num(s.live_calls)} live calls · ${num(s.input_tokens)} input tokens · local cap ${s.rpm}/min. Change with `,
      h("code", {}, "JEV_LAB_BUDGET_USD"),
      " and ",
      h("code", {}, "JEV_LAB_RPM"),
      ".",
    ),
  );

  const modelSection = status.configured ? modelPicker() : null;

  mount(
    wrap,
    h(
      "div",
      {
        class: "panel modal pop",
        role: "dialog",
        "aria-modal": "true",
        "aria-labelledby": "settings-title",
        style: { width: "min(600px, 100%)", maxHeight: "92vh", overflow: "auto" },
      },
      h(
        "div",
        { class: "panel-head" },
        icon("key"),
        h("h3", { id: "settings-title" }, "API key & safety"),
        h("div", { class: "spacer" }),
        h("span", { class: "faint", style: { fontSize: "12px" } }, status.backend),
      ),
      h(
        "div",
        { class: "panel-body grid", style: { gap: "18px" } },
        keySection,
        modelSection,
        spendSection,
        themePicker(),
      ),
    ),
  );

  function close() {
    if (!wrap.isConnected) return;
    wrap.remove();
    modalOpen = false;
    release();
  }
  async function submit() {
    if (connect.disabled) return;
    if (!input.value.trim()) {
      error.textContent = "Enter a TypeSafe API key.";
      input.focus();
      return;
    }
    connect.disabled = true;
    error.textContent = "";
    try {
      const res = await api("/api/key", { key: input.value, save: save.checked && !save.disabled });
      setStatus(res);
      close();
      const names = (res.models || []).map((m) => m.name).join(", ");
      toast(res.saved ? `Connected and saved to .env · ${names}` : `Connected for this run · ${names}`);
      if (res.save_error) toast(`Not saved to .env: ${res.save_error}`, "error");
      window.dispatchEvent(new CustomEvent("jev:key"));
      window.dispatchEvent(new CustomEvent("jev:status", { detail: res }));
    } catch (e) {
      error.textContent = e.message;
    } finally {
      connect.disabled = false;
    }
  }
  async function forget() {
    try {
      const next = await api("/api/key/forget", {});
      setStatus(next);
      close();
      toast(next.removed_from_file ? "Key removed from .env and from memory" : "Key removed from memory");
      window.dispatchEvent(new CustomEvent("jev:status", { detail: next }));
    } catch (e) {
      error.textContent = e.message;
    }
  }
  connect.addEventListener("click", submit);
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.isComposing) submit();
  });
  document.body.append(wrap);
  // The key field when there is one to fill in; otherwise Close, so focus is always inside the dialog.
  (replaceable ? input : closeBtn).focus();
}
// System, light or dark for this browser. Each button shows whether it is the current choice.
function themePicker() {
  const buttons = THEMES.map((name) =>
    h(
      "button",
      {
        class: "chip",
        type: "button",
        "data-theme-choice": name,
        onclick: () => {
          setTheme(name);
          sync();
        },
      },
      THEME_LABELS[name],
    ),
  );
  // A choice made elsewhere while the dialog is open (the command palette, another tab) shows here too; the
  // listener goes away with the dialog.
  const follow = () => {
    if (buttons[0].isConnected === false) window.removeEventListener("jev:theme", follow);
    else sync();
  };
  window.addEventListener("jev:theme", follow);
  function sync() {
    buttons.forEach((button, index) => {
      const on = THEMES[index] === themePreference();
      button.classList.toggle("active", on);
      button.setAttribute("aria-pressed", on ? "true" : "false");
    });
  }
  sync();
  return h(
    "div",
    { class: "grid", style: { gap: "8px" } },
    h("div", { class: "section-label" }, "Appearance · this browser"),
    h("div", { class: "chips", role: "group", "aria-label": "Theme" }, buttons),
    h(
      "div",
      { class: "faint", style: { fontSize: "11.5px" } },
      "System follows your device. The choice is remembered in this browser only, and nothing else is stored with it.",
    ),
  );
}

// Choose the model for this server run. The list comes from GET /v1/models for the connected key.
function modelPicker() {
  const select = h(
    "select",
    { class: "input", "aria-label": "Model" },
    h("option", { value: currentStatus().model }, currentStatus().model),
  );
  const note = h("div", { class: "faint", style: { fontSize: "11.5px" } }, "Loading the models this key can use…");
  const describe = () => {
    const box = currentStatus().supports_box
      ? "Answers Box questions."
      : "Box questions need Jev 1.14 or later: pick jev-latest, or set TYPESAFE_DEFAULT_MODEL to jev-1.14.0.";
    const source =
      currentStatus().model_source === "selected"
        ? `Selected for this run; restarting returns to ${currentStatus().default_model}.`
        : "From TYPESAFE_DEFAULT_MODEL (or the default).";
    note.textContent = `${source} ${box}`;
  };
  api("/api/models")
    .then((res) => {
      const names = (res.models || []).map((m) => m.name);
      if (!names.includes(currentStatus().model)) names.unshift(currentStatus().model);
      mount(
        select,
        names.map((n) => {
          const m = (res.models || []).find((x) => x.name === n);
          return h("option", { value: n, selected: n === currentStatus().model }, m ? `${n} · ${m.release_date}` : n);
        }),
      );
      describe();
    })
    .catch((e) => {
      note.textContent = `Could not list models: ${e.message}`;
    });
  let switchingTo = null;
  select.addEventListener("change", async () => {
    if (switchingTo !== null) {
      select.value = switchingTo;
      return;
    }
    switchingTo = select.value;
    select.setAttribute("aria-busy", "true");
    try {
      setStatus(await api("/api/model", { model: select.value }));
      describe();
      toast(`Using ${currentStatus().model}`);
      window.dispatchEvent(new CustomEvent("jev:status", { detail: currentStatus() }));
    } catch (e) {
      select.value = currentStatus().model;
      note.textContent = e.message;
    } finally {
      switchingTo = null;
      select.removeAttribute("aria-busy");
    }
  });
  return h(
    "div",
    { class: "grid", style: { gap: "8px" } },
    h("div", { class: "section-label" }, "Model · this server run"),
    select,
    note,
  );
}
