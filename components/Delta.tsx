import { signOf } from "@/lib/format";
import { IconArrowDown, IconArrowUp } from "./Icons";

/** A signed change as a pill: arrow + printed sign carry the direction, colour reinforces it. */
export function Delta({ x, text, className }: { x: number | null | undefined; text: string; className?: string }) {
  const sign = signOf(x);
  return (
    <span className={`delta${className ? ` ${className}` : ""}`} data-sign={sign}>
      {sign === "up" ? <IconArrowUp size={12} /> : sign === "down" ? <IconArrowDown size={12} /> : null}
      {text}
    </span>
  );
}
