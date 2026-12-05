// Applies the saved theme before first paint. It is a classic blocking script
// served from the app's origin, so the Content-Security-Policy admits it.
(() => {
  // Keep these palette ids synchronized with THEMES in packages/review-app/src/theme.ts.
  const lightPalettes = [
    "catppuccin-latte",
    "flexoki-light",
    "lupine",
    "rose-pine",
    "white",
  ];
  const darkPalettes = [
    "catppuccin",
    "ethereal",
    "everforest",
    "gruvbox",
    "hackerman",
    "kanagawa",
    "last-horizon",
    "lumon",
    "matte-black",
    "miasma",
    "nord",
    "osaka-jade",
    "retro-82",
    "ristretto",
    "solitude",
    "tokyo-night",
    "vantablack",
  ];
  const root = document.documentElement;
  let theme = "light";
  try {
    const preference = localStorage.getItem("theme-v2");
    const systemDark = matchMedia("(prefers-color-scheme: dark)").matches;
    if (lightPalettes.includes(preference)) {
      root.dataset.palette = preference;
      theme = "light";
    } else if (darkPalettes.includes(preference)) {
      root.dataset.palette = preference;
      theme = "dark";
    } else
      theme =
        preference === "light" || preference === "dark"
          ? preference
          : systemDark
            ? "dark"
            : "light";
  } catch {}
  root.dataset.theme = theme;
})();
