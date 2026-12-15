"use client";
export default function Error({ reset }: { error: Error; reset: () => void }) {
  return (
    <main>
      <div className="home">
        <h1>This page could not be built.</h1>
        <p className="explain">Its data could not be read just now. No trading is affected by this page.</p>
        <p style={{ marginTop: 16 }}>
          <button onClick={reset} style={{ font: "inherit", padding: "8px 14px", borderRadius: 6, border: "1px solid var(--rule)", background: "var(--surface)", cursor: "pointer" }}>
            Try again
          </button>
        </p>
      </div>
    </main>
  );
}
