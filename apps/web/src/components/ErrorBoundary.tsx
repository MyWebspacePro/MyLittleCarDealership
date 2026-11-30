import { Component } from "react";
import type { ErrorInfo, ReactNode } from "react";

interface Props {
  children: ReactNode;
}

interface State {
  error: Error | null;
}

/**
 * Fängt Render-/Effekt-Fehler ab, damit ein einzelner Fehler nicht die ganze
 * App weiss werden lässt (White Screen of Death). Zeigt eine einfache
 * Fehlerseite mit Reload-Option.
 */
export default class ErrorBoundary extends Component<Props, State> {
  state: State = { error: null };

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    // Hier könnte künftig ein Monitoring-Dienst ergänzt werden.
    console.error("Unerwarteter Render-Fehler:", error, info);
  }

  render(): ReactNode {
    const { error } = this.state;
    if (error) {
      return (
        <div className="grid min-h-screen place-items-center bg-slate-50 px-4">
          <div className="w-full max-w-md rounded-2xl border border-slate-200 bg-white p-8 text-center shadow-sm">
            <h1 className="text-lg font-semibold text-slate-900">Etwas ist schiefgelaufen</h1>
            <p className="mt-2 text-sm text-slate-600">
              Ein unerwarteter Fehler ist aufgetreten. Bitte laden Sie die Seite neu.
            </p>
            <p className="mt-3 text-xs text-slate-400">{error.message}</p>
            <button
              type="button"
              onClick={() => window.location.reload()}
              className="mt-6 inline-flex items-center justify-center rounded-lg bg-slate-900 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-slate-800"
            >
              Neu laden
            </button>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}