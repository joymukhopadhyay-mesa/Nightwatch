import Link from "next/link";
export default function NotFound() {
  return (
    <main>
      <div className="home">
        <h1>Nothing here.</h1>
        <p className="explain">The link may be mistyped or no longer valid. <Link href="/">Go to the start page</Link>.</p>
      </div>
    </main>
  );
}
