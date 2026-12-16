export default function Loading() {
  return (
    <main aria-busy="true" aria-label="Loading operations">
      <div className="skeleton" style={{ height: 92, borderRadius: 20 }} />
      <div className="ops-grid">
        <div className="skeleton" style={{ height: 640, borderRadius: 20 }} />
        <div style={{ display: "grid", gap: 20 }}>
          <div className="skeleton" style={{ height: 300, borderRadius: 20 }} />
          <div className="skeleton" style={{ height: 320, borderRadius: 20 }} />
        </div>
      </div>
    </main>
  );
}
