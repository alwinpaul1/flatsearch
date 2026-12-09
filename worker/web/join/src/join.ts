import "./join.css";

const RESET_MS = 1800;
const GLIDE_MS = 400;
const GLIDE_EASE = "cubic-bezier(0.32, 0.72, 0, 1)";
const STEP: Record<string, number> = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 };

function enhanceTabs(root: HTMLElement): void {
  const list = root.querySelector<HTMLElement>('[role="tablist"]');
  const tabs = [...root.querySelectorAll<HTMLButtonElement>('[role="tab"]')];
  const panels = tabs.map((tab) => document.getElementById(tab.getAttribute("aria-controls") ?? ""));
  if (!list || tabs.length === 0 || panels.some((panel) => panel === null)) return;

  const glide = document.createElement("span");
  glide.className = "glide";
  glide.setAttribute("aria-hidden", "true");
  list.prepend(glide);
  list.dataset.glide = "";
  let active = 0;

  let moved = false;
  const place = (): void => {
    const tab = tabs[active];
    if (!tab) return;
    const motion = moved && !window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    glide.animate(
      [{ width: `${tab.offsetWidth}px`, height: `${tab.offsetHeight}px`, transform: `translate(${tab.offsetLeft}px, ${tab.offsetTop}px)` }],
      { duration: motion ? GLIDE_MS : 0, easing: GLIDE_EASE, fill: "forwards" },
    );
  };

  const select = (chosen: number, focus: boolean): void => {
    active = chosen;
    tabs.forEach((tab, index) => {
      const on = index === chosen;
      tab.setAttribute("aria-selected", String(on));
      tab.tabIndex = on ? 0 : -1;
      const panel = panels[index];
      if (panel) panel.hidden = !on;
    });
    if (focus) tabs[chosen]?.focus();
    place();
  };

  tabs.forEach((tab, index) => {
    const panel = panels[index];
    if (panel) {
      panel.setAttribute("role", "tabpanel");
      panel.setAttribute("aria-labelledby", tab.id);
      panel.tabIndex = 0;
      const name = panel.querySelector<HTMLElement>("h3");
      if (name) name.hidden = true;
    }
    tab.addEventListener("click", () => select(index, false));
  });

  list.addEventListener("keydown", (event) => {
    const current = tabs.findIndex((tab) => tab === document.activeElement);
    if (current === -1) return;
    let next: number;
    if (event.key === "Home") next = 0;
    else if (event.key === "End") next = tabs.length - 1;
    else if (event.key in STEP) next = (current + (STEP[event.key] ?? 0) + tabs.length) % tabs.length;
    else return;
    event.preventDefault();
    select(next, true);
  });

  select(Math.max(0, tabs.findIndex((tab) => tab.getAttribute("aria-selected") === "true")), false);
  list.hidden = false;
  place();
  new ResizeObserver(place).observe(list);
  requestAnimationFrame(() => {
    moved = true;
  });
}

function selectAndCopy(source: HTMLElement): boolean {
  const selection = window.getSelection();
  if (!selection) return false;
  const range = document.createRange();
  range.selectNodeContents(source);
  selection.removeAllRanges();
  selection.addRange(range);
  try {
    return document.execCommand("copy");
  } catch {
    return false;
  }
}

async function copyText(source: HTMLElement): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(source.textContent ?? "");
    return true;
  } catch {
    return selectAndCopy(source);
  }
}

function enhanceCopy(button: HTMLButtonElement, status: HTMLElement | null): void {
  const source = button.closest(".command")?.querySelector<HTMLElement>("[data-copy-text]");
  const label = button.querySelector<HTMLElement>("[data-copy-label]");
  if (!source || !label) return;
  const name = button.dataset.copy ?? "the text";
  let timer: number | undefined;

  button.addEventListener("click", async () => {
    const copied = await copyText(source);
    button.dataset.state = copied ? "copied" : "failed";
    label.textContent = copied ? "Copied" : "Not copied";
    if (status) status.textContent = copied ? `Copied ${name}` : `Could not copy ${name}. The text is selected, so copy it with your keyboard.`;
    window.clearTimeout(timer);
    timer = window.setTimeout(() => {
      delete button.dataset.state;
      label.textContent = "Copy";
      if (status) status.textContent = "";
    }, RESET_MS);
  });
  button.hidden = false;
}

const status = document.getElementById("copy-status");
document.querySelectorAll<HTMLElement>("[data-tabs]").forEach(enhanceTabs);
document.querySelectorAll<HTMLButtonElement>("button[data-copy]").forEach((button) => enhanceCopy(button, status));
