// Draws the Mermaid diagrams of a docs page. Loaded only by pages that have one, and bundled with
// Mermaid by scripts/build-site.ts, so nothing comes from another origin. Without it the source shows.
import mermaid from "mermaid";

const dark = matchMedia("(prefers-color-scheme: dark)");
const blocks = [...document.querySelectorAll("pre.mermaid")].map((pre) => ({ pre, source: pre.textContent }));

const palette = () =>
  dark.matches
    ? { bg: "#15171a", node: "#23262a", ink: "#f3f4f5", line: "#8b9299", group: "#1a1d20", border: "#3a3e43" }
    : { bg: "#fafbfb", node: "#ffffff", ink: "#15181a", line: "#5a6166", group: "#f1f3f3", border: "#c4c9cc" };

let turn = 0;

async function draw() {
  const mine = ++turn;
  await document.fonts.ready;
  const c = palette();
  mermaid.initialize({
    startOnLoad: false,
    securityLevel: "strict",
    theme: "base",
    fontFamily: getComputedStyle(document.body).fontFamily,
    themeVariables: {
      fontFamily: getComputedStyle(document.body).fontFamily,
      darkMode: dark.matches,
      background: c.bg,
      primaryColor: c.node,
      primaryTextColor: c.ink,
      primaryBorderColor: c.border,
      secondaryColor: c.group,
      tertiaryColor: c.group,
      lineColor: c.line,
      textColor: c.ink,
      clusterBkg: c.group,
      clusterBorder: c.border,
      edgeLabelBackground: c.bg,
      noteBkgColor: c.group,
      noteTextColor: c.ink,
      noteBorderColor: c.border,
    },
  });
  for (const [index, { pre, source }] of blocks.entries()) {
    try {
      const { svg } = await mermaid.render(`diagram-${turn}-${index}`, source);
      if (mine !== turn) return;
      pre.innerHTML = svg;
      // Its natural width; the style sheet limits it to the page.
      const drawing = pre.querySelector("svg");
      drawing.style.width = `${drawing.viewBox.baseVal.width}px`;
      drawing.style.maxWidth = "100%";
      pre.classList.add("drawn");
    } catch (error) {
      // The source stays on the page.
      console.warn("diagram not drawn", error);
    }
  }
}

// Drawing moves the text below, so a link to a section goes there again, unless the reader has moved on.
let moved = false;
for (const type of ["wheel", "touchmove", "keydown", "pointerdown"]) {
  addEventListener(type, () => (moved = true), { once: true, passive: true });
}

dark.addEventListener("change", draw);
await draw();
// The browser goes to the section itself until the page has loaded.
if (document.readyState !== "complete") await new Promise((done) => addEventListener("load", done, { once: true }));
await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
if (location.hash && !moved) {
  document.getElementById(decodeURIComponent(location.hash.slice(1)))?.scrollIntoView({ behavior: "instant" });
}
