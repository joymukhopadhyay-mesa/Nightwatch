/**
 * Secret scan (§34.2). Scans the working tree AND every blob in every commit of git history for credential patterns.
 * Exit 1 on any finding. Placeholders from .env.example are allowed by shape (your-..., generate-..., example).
 *   npm run secret-scan            # tree + full history
 *   npm run secret-scan -- --staged  # staged changes only (pre-commit hook)
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const PATTERNS: { name: string; re: RegExp }[] = [
  { name: "Alpaca key id", re: /\b(?:PK|AK|CK)[A-Z0-9]{16,20}\b/g },
  { name: "Alpaca secret (assigned)", re: /ALPACA_SECRET_KEY\s*[=:]\s*["']?([A-Za-z0-9/+]{30,})/g },
  { name: "Google API key", re: /\bAIza[0-9A-Za-z_-]{35}\b/g },
  { name: "Resend API key", re: /\bre_[A-Za-z0-9]{8,}_[A-Za-z0-9]{16,}\b/g },
  { name: "Svix webhook secret", re: /\bwhsec_[A-Za-z0-9+/=]{24,}\b/g },
  { name: "Postgres URL with password", re: /postgres(?:ql)?:\/\/[^:\s/@]+:([^@\s]{8,})@[^\s"'`]+/g },
  { name: "Private key block", re: /-----BEGIN (?:RSA |EC |OPENSSH |)PRIVATE KEY-----/g },
  { name: "Generic assigned secret", re: /\b(?:CRON_SECRET|ADMIN_TOKEN|OPS_TOKEN|API_KEY|SECRET_KEY|AUTH_TOKEN)\s*[=:]\s*["']?([A-Za-z0-9_\-]{24,})/g },
];
const PLACEHOLDER = /your[-_]|generate-|optional-token|example|placeholder|password@ep-example|xxxx|changeme|dummy|fake|test[-_]?(key|secret|token)/i;
const SKIP_PATH = /(^|\/)(node_modules|\.next|coverage|package-lock\.json|pnpm-lock\.yaml)(\/|$)|\.(png|jpg|jpeg|gif|webp|ico|woff2?|pdf)$/i;

interface Finding {
  where: string;
  path: string;
  line: number;
  name: string;
  excerpt: string;
}

function git(args: string[]): string {
  return execFileSync("git", args, { encoding: "utf8", maxBuffer: 512 * 1024 * 1024 });
}

function scanText(text: string, where: string, path: string, out: Finding[]) {
  const lines = text.split(/\r?\n/);
  lines.forEach((line, i) => {
    for (const p of PATTERNS) {
      p.re.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = p.re.exec(line))) {
        const hit = m[1] ?? m[0];
        if (PLACEHOLDER.test(line) || PLACEHOLDER.test(hit)) continue;
        // the scanner's own pattern source and test fixtures that assert on shapes are not secrets
        if (path === "scripts/secret-scan.ts") continue;
        out.push({ where, path, line: i + 1, name: p.name, excerpt: line.trim().slice(0, 120).replace(hit, `${hit.slice(0, 4)}…[redacted]`) });
      }
    }
  });
}

function main() {
  const staged = process.argv.includes("--staged");
  const findings: Finding[] = [];
  const seenBlobs = new Set<string>();
  if (staged) {
    for (const f of git(["diff", "--cached", "--name-only", "--diff-filter=ACM"]).split("\n").filter(Boolean)) {
      if (SKIP_PATH.test(f)) continue;
      scanText(git(["show", `:${f}`]), "staged", f, findings);
    }
  } else {
    for (const f of git(["ls-files", "--cached", "--others", "--exclude-standard"]).split("\n").filter(Boolean)) {
      if (SKIP_PATH.test(f)) continue;
      try {
        scanText(execFileSync("git", ["show", `:${f}`], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }), "index", f, findings);
      } catch {
        // untracked: read from disk
        try {
          scanText(readFileSync(f, "utf8"), "worktree", f, findings);
        } catch {
          /* unreadable */
        }
      }
    }
    const commits = git(["rev-list", "--all"]).split("\n").filter(Boolean);
    for (const c of commits) {
      for (const row of git(["ls-tree", "-r", c]).split("\n").filter(Boolean)) {
        const [meta, file] = row.split("\t") as [string, string];
        const [, type, blob] = meta.split(" ") as [string, string, string];
        if (type !== "blob" || seenBlobs.has(blob) || SKIP_PATH.test(file)) continue;
        seenBlobs.add(blob);
        scanText(git(["cat-file", "-p", blob]), `commit ${c.slice(0, 7)}`, file, findings);
      }
    }
    // commit messages too
    scanText(git(["log", "--all", "--format=%H %B"]), "commit messages", "(log)", findings);
    console.log(`Scanned the working tree, ${commits.length} commits and ${seenBlobs.size} unique blobs.`);
  }
  if (findings.length) {
    console.error(`SECRET SCAN FAILED: ${findings.length} finding(s)`);
    for (const f of findings) console.error(`  [${f.name}] ${f.where} ${f.path}:${f.line}  ${f.excerpt}`);
    process.exit(1);
  }
  console.log("Secret scan clean: no credentials found.");
}

main();
