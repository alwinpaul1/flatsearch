import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "@/App";
import { readJoinData } from "@/data";
import "@fontsource-variable/instrument-sans/wght.css";
import "@/index.css";

const root = document.getElementById("root");
const data = readJoinData(document.getElementById("join-data")?.textContent);

if (root && data) {
  createRoot(root).render(
    <StrictMode>
      <App data={data} />
    </StrictMode>,
  );
}
