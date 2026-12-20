// The theme: system, light or dark, shown through data-theme on <html> (app.css reads it) and remembered in
// localStorage, which holds only "light" or "dark". No key means system. The page's inline script
// (THEME_SCRIPT in jev/web/pages.py) has already applied a stored choice, before the first paint.

const THEME_KEY = "jev:theme";
export const THEMES = ["system", "light", "dark"];

// Anything else, such as a damaged value, reads as system.
const normalize = (value) => (value === "light" || value === "dark" ? value : "system");

function stored() {
  try {
    return normalize(localStorage.getItem(THEME_KEY));
  } catch {
    return "system";
  }
}

let theme = stored();
export const themePreference = () => theme;

function show(next) {
  theme = next;
  if (theme === "system") document.documentElement.removeAttribute("data-theme");
  else document.documentElement.setAttribute("data-theme", theme);
  window.dispatchEvent(new CustomEvent("jev:theme", { detail: theme }));
}

// Returns whether the browser will remember the choice. It applies to this page either way.
export function setTheme(preference) {
  show(normalize(preference));
  try {
    if (theme === "system") localStorage.removeItem(THEME_KEY);
    else localStorage.setItem(THEME_KEY, theme);
    return true;
  } catch {
    return false;
  }
}

// Show a choice made in another tab of this browser too.
export function followTheme() {
  window.addEventListener("storage", (event) => {
    if (event.key === THEME_KEY || event.key === null) show(stored());
  });
}
