import Link from "next/link";
import { Logo } from "@/components/Icons";

export default function NotFound() {
  return (
    <main className="standalone">
      <section className="card home-hero" style={{ gridTemplateColumns: "1fr" }}>
        <div>
          <Logo size={36} />
          <h1 style={{ marginTop: 20, fontSize: "var(--fs-2xl)", letterSpacing: "-0.025em" }}>Nothing here.</h1>
          <p className="section-sub" style={{ fontSize: "var(--fs-base)", marginTop: 12 }}>The link may be mistyped or no longer valid.</p>
          <div className="home-actions">
            <Link className="btn btn-primary" href="/">Go to the start page</Link>
          </div>
        </div>
      </section>
    </main>
  );
}
