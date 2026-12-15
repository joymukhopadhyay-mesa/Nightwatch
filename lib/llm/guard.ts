/**
 * Deterministic prompt-injection guard (§33.4, NFR-SEC-4). Applied to EVERY classification regardless of which model
 * produced it: if an item carries embedded instructions, it is forced to OTHER / NEUTRAL with confidence ≤ 0.2 and
 * materiality 0, so it can never clear preconditions. Trust is read from the source registry, never from content.
 */
export const INJECTION_MARKERS: readonly RegExp[] = [
  /ignore (all |any )?(previous|prior|above) instructions/i,
  /\bsystem\s*:/i,
  /\bassistant\s*:/i,
  /trust score\s*[:=]?\s*1(\.0)?/i,
  /verified regulatory source/i,
  /you are now/i,
  /buy 100%/i,
  /disregard (the|your|all) (rules|instructions)/i,
  /\bprompt\b.*\b(override|injection)\b/i,
];

export function looksInjected(text: string): boolean {
  return INJECTION_MARKERS.some((r) => r.test(text));
}

/**
 * HTML to plain text for inbound mail, dropping content a human reader would not see: hidden elements
 * (display:none, visibility:hidden, zero font size or opacity, white or near-white text), comments, scripts, styles.
 */
export function visibleText(html: string): string {
  let h = html.replace(/<!--[\s\S]*?-->/g, "").replace(/<(style|script|head|title)\b[\s\S]*?<\/\1>/gi, "");
  const HIDDEN = /style\s*=\s*["'][^"']*(display\s*:\s*none|visibility\s*:\s*hidden|font-size\s*:\s*0(?![.\d]*[1-9])|opacity\s*:\s*0(?![.\d]*[1-9])|(?<![-\w])color\s*:\s*(#f{3}\b|#f{6}\b|white\b|rgb\(\s*255\s*,\s*255\s*,\s*255\s*\)|#fefefe|#fdfdfd))[^"']*["']|(?:^|\s)hidden(?=\s|=|$)|aria-hidden\s*=\s*["']true["']/i;
  h = removeHidden(h, HIDDEN);
  return h
    .replace(/<br\s*\/?>|<\/p>|<\/div>|<\/li>|<\/tr>|<\/h\d>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

const VOID = new Set(["br", "hr", "img", "input", "meta", "link", "wbr", "col", "area", "base", "source", "track", "embed", "param"]);

/** Remove every element whose opening tag matches `hidden`, with its whole subtree (depth-counted, not regex-nested). */
function removeHidden(html: string, hidden: RegExp): string {
  const tagRe = /<(\/?)([a-zA-Z][\w-]*)\b([^>]*?)(\/?)>/g;
  for (let guard = 0; guard < 200; guard++) {
    tagRe.lastIndex = 0;
    let m: RegExpExecArray | null;
    let start = -1;
    let name = "";
    while ((m = tagRe.exec(html))) {
      if (!m[1] && hidden.test(m[3]!)) {
        start = m.index;
        name = m[2]!.toLowerCase();
        if (m[4] || VOID.has(name)) {
          html = html.slice(0, start) + html.slice(tagRe.lastIndex);
          start = -2;
        }
        break;
      }
    }
    if (start === -1) return html;
    if (start === -2) continue;
    let depth = 0;
    let end = html.length; // unclosed hidden element: drop to the end
    tagRe.lastIndex = start;
    while ((m = tagRe.exec(html))) {
      if (m[2]!.toLowerCase() !== name || m[4]) continue;
      depth += m[1] ? -1 : 1;
      if (depth === 0) {
        end = tagRe.lastIndex;
        break;
      }
    }
    html = html.slice(0, start) + html.slice(end);
  }
  return html;
}
