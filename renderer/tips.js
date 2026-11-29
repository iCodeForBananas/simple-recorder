/**
 * Hover explanations for the whole app, in one style.
 *
 *   title="…"     a short explanation; shown as a tip (the title is moved to
 *                 data-tip on first hover so Windows' own tooltip doesn't
 *                 show as well)
 *   data-pop="…"  a fuller note attached to a number, such as what Spotify
 *                 will do with this loudness; shown as a wider popover, and
 *                 marked with an ⓘ in the styles
 *
 * Both show on hover (after a moment) and on keyboard focus, and follow the
 * element's text when it changes while showing (call refreshTip).
 */

let tip = null;
let current = null;
let timer = 0;

const textOf = (el) => el.dataset.pop || el.dataset.tip || "";

function adopt(el) {
  if (el.hasAttribute("title")) {
    el.dataset.tip = el.getAttribute("title");
    // Keep it for screen readers, which read the title.
    if (!el.hasAttribute("aria-label") && !el.hasAttribute("aria-description")) el.setAttribute("aria-description", el.dataset.tip);
    el.removeAttribute("title");
  }
}

function target(node) {
  const el = node instanceof Element ? node.closest("[title], [data-tip], [data-pop]") : null;
  if (el) adopt(el);
  return el && textOf(el) ? el : null;
}

function place(el) {
  tip.textContent = textOf(el);
  tip.classList.toggle("pop", Boolean(el.dataset.pop));
  tip.classList.add("on");
  const r = el.getBoundingClientRect();
  const t = tip.getBoundingClientRect();
  const gap = 8;
  let top = r.bottom + gap;
  let below = true;
  if (top + t.height > window.innerHeight - 8 && r.top - gap - t.height > 8) {
    top = r.top - gap - t.height;
    below = false;
  }
  const left = Math.max(8, Math.min(window.innerWidth - t.width - 8, r.left + r.width / 2 - t.width / 2));
  tip.style.top = `${top}px`;
  tip.style.left = `${left}px`;
  tip.dataset.side = below ? "below" : "above";
}

function show(el, delay) {
  clearTimeout(timer);
  timer = setTimeout(() => {
    current = el;
    place(el);
  }, delay);
}

function hide() {
  clearTimeout(timer);
  current = null;
  tip?.classList.remove("on");
}

/** Re-read an element's text if its tip is showing (the text changed underneath it). */
export function refreshTip(el) {
  if (current === el) {
    if (textOf(el)) place(el);
    else hide();
  }
}

export function installTips() {
  tip = document.createElement("div");
  tip.className = "tip";
  tip.setAttribute("role", "tooltip");
  document.body.append(tip);

  document.addEventListener("mouseover", (e) => {
    const el = target(e.target);
    if (el === current) return;
    if (!el) return hide();
    show(el, el.dataset.pop ? 150 : 450);
  });
  document.addEventListener("mouseout", (e) => {
    const el = target(e.target);
    if (el && !el.contains(e.relatedTarget)) hide();
  });
  document.addEventListener("focusin", (e) => {
    const el = target(e.target);
    if (el && e.target.matches(":focus-visible")) show(el, 0);
  });
  document.addEventListener("focusout", hide);
  document.addEventListener("pointerdown", hide);
  document.addEventListener("keydown", (e) => e.key === "Escape" && hide());
  window.addEventListener("scroll", hide, true);
  window.addEventListener("blur", hide);
}
