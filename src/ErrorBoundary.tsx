import { Component, type ErrorInfo, type ReactNode } from "react";

type Props = { children: ReactNode };
type State = { error: Error | null };

/**
 * Without this, a render error leaves an empty window with no explanation — the
 * exact failure mode this app is meant to be free of. Show what broke and offer
 * a way out instead.
 */
export default class ErrorBoundary extends Component<Props, State> {
  state: State = { error: null };

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    // Surfaces in the packaged app's log through the main process console.
    console.error("[CraftPilot] errore nella dashboard", error, info.componentStack);
  }

  render() {
    const { error } = this.state;
    if (!error) return this.props.children;

    return (
      <div className="crash-screen">
        <div className="crash-card">
          <p className="eyebrow">ERRORE NELLA DASHBOARD</p>
          <h1>Qualcosa si è rotto qui dentro.</h1>
          <p>
            Il server Minecraft non è stato toccato: continua a girare come prima. Si è
            fermata solo l’interfaccia.
          </p>
          <pre>{error.message}</pre>
          <div className="button-row">
            <button className="primary" onClick={() => window.location.reload()}>
              Ricarica la dashboard
            </button>
            <button className="secondary" onClick={() => this.setState({ error: null })}>
              Riprova senza ricaricare
            </button>
          </div>
          <small>
            Se si ripete, apri <b>Aiuto → Apri registro</b> dal menu e allega il file a una
            segnalazione.
          </small>
        </div>
      </div>
    );
  }
}
