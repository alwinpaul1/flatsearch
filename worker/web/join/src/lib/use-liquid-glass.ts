import { type RefObject, useEffect } from "react";
import { type LiquidGlassHandle, type LiquidGlassOptions, liquidGlass } from "@/lib/liquid-glass";

const MAX_SIDE = 800;
const SOLID_QUERIES = ["(prefers-reduced-transparency: reduce)", "(prefers-contrast: more)"];

export function useLiquidGlass(ref: RefObject<HTMLElement | null>, options: LiquidGlassOptions) {
  const { scale, chroma, border, mapBlur, blur, saturate, fallbackBlur } = options;
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const settings: LiquidGlassOptions = Object.fromEntries(
      Object.entries({ scale, chroma, border, mapBlur, blur, saturate, fallbackBlur }).filter(([, value]) => value !== undefined),
    );
    const queries = SOLID_QUERIES.map((query) => matchMedia(query));
    let handle: LiquidGlassHandle | null = null;

    const sync = () => {
      const fits = el.offsetWidth <= MAX_SIDE && el.offsetHeight <= MAX_SIDE;
      const wanted = fits && !queries.some((query) => query.matches);
      if (wanted && !handle) handle = liquidGlass(el, settings);
      if (!wanted && handle) {
        handle.destroy();
        handle = null;
      }
    };

    sync();
    const observer = new ResizeObserver(sync);
    observer.observe(el);
    for (const query of queries) query.addEventListener("change", sync);
    return () => {
      observer.disconnect();
      for (const query of queries) query.removeEventListener("change", sync);
      handle?.destroy();
    };
  }, [ref, scale, chroma, border, mapBlur, blur, saturate, fallbackBlur]);
}
