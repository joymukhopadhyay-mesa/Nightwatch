"use client";
/** Per-panel error boundary: a render failure in one panel shows a plain message there and leaves the rest of the page working. */
import { Component, type ReactNode } from "react";

export class PanelBoundary extends Component<{ name: string; children: ReactNode }, { error: string | null }> {
  override state = { error: null as string | null };
  static getDerivedStateFromError(e: unknown) {
    return { error: e instanceof Error ? e.message : String(e) };
  }
  override render() {
    if (this.state.error)
      return (
        <div className="degraded" role="status">
          <strong>{this.props.name} could not be shown.</strong> The rest of the page is unaffected. Reload to try again.
        </div>
      );
    return this.props.children;
  }
}
