import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import { ConfirmProvider } from "./ConfirmDialog";
import { UnsavedChangesProvider } from "./unsavedChanges";
import "reactflow/dist/style.css";
import "./styles.css";
import "./metamodel/metamodel.css";

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <ConfirmProvider>
      <UnsavedChangesProvider>
        <App />
      </UnsavedChangesProvider>
    </ConfirmProvider>
  </React.StrictMode>
);
