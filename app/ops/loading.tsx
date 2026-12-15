export default function Loading() {
  return (
    <main aria-busy="true">
      <div style={{ paddingTop: 32, display: "grid", gap: 14, maxWidth: 720 }}>
        <div className="skeleton" style={{ height: 14, width: 120 }} />
        <div className="skeleton" style={{ height: 72, width: 420 }} />
        <div className="skeleton" style={{ height: 18, width: "80%" }} />
        <div className="skeleton" style={{ height: 18, width: "64%" }} />
      </div>
    </main>
  );
}
