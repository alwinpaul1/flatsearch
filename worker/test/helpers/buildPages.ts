import { buildPages } from "../../scripts/build-pages.mjs";

export default function setup(): Promise<void> {
  return buildPages();
}
