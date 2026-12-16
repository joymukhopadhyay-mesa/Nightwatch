export default function Loading() {
  return (
    <main aria-busy="true" aria-label="Loading the summary">
      <div className="dash">
        <div className="skeleton span-8" style={{ height: 420, borderRadius: 20 }} />
        <div className="skeleton span-4" style={{ height: 420, borderRadius: 20 }} />
        <div className="skeleton span-4 third" style={{ height: 260, borderRadius: 20 }} />
        <div className="skeleton span-4 third" style={{ height: 260, borderRadius: 20 }} />
        <div className="skeleton span-4 third" style={{ height: 260, borderRadius: 20 }} />
      </div>
    </main>
  );
}
