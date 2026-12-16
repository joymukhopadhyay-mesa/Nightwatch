"use client";
export default function Error({ reset }: { error: Error; reset: () => void }) {
  return (
    <main>
      <div className="home">
        <section className="card home-hero" style={{ gridTemplateColumns: "1fr" }}>
          <div>
            <p className="eyebrow">Something went wrong</p>
            <h1>This page could not be built.</h1>
            <p className="explain">Its data could not be read just now. No trading is affected by this page.</p>
            <div className="home-actions">
              <button type="button" className="btn btn-primary" onClick={reset}>
                Try again
              </button>
            </div>
          </div>
        </section>
      </div>
    </main>
  );
}
