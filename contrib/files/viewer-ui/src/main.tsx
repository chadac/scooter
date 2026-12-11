import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { loadTheme, watchTheme } from "./theme";
import "./index.css";

// Theme first, so the first paint has the right colours.
void loadTheme().then(() => {
  watchTheme();
  createRoot(document.getElementById("root")!).render(
    <StrictMode>
      <App />
    </StrictMode>,
  );
});
