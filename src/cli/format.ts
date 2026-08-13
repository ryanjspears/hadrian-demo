/**
 * Terminal formatting with no dependencies.
 *
 * Colour is suppressed when stdout is not a TTY or NO_COLOR is set, so piping
 * `forge validate` into a file or a CI log produces clean text rather than
 * escape sequences.
 */

const enabled =
  process.stdout.isTTY === true &&
  !process.env["NO_COLOR"] &&
  process.env["TERM"] !== "dumb";

const wrap = (code: string) => (s: string) => (enabled ? `[${code}m${s}[0m` : s);

export const red = wrap("31");
export const green = wrap("32");
export const yellow = wrap("33");
export const blue = wrap("34");
export const dim = wrap("2");
export const bold = wrap("1");

export function statusLabel(status: "pass" | "fail" | "skip", severity: "error" | "warn"): string {
  if (status === "pass") return green("pass");
  if (status === "skip") return dim("skip");
  return severity === "warn" ? yellow("warn") : red("FAIL");
}

/** Pad to a display width, ignoring any escape sequences already applied. */
export function pad(text: string, width: number): string {
  const visible = text.replace(/\[[0-9;]*m/g, "");
  const deficit = Math.max(0, width - visible.length);
  return text + " ".repeat(deficit);
}

export function bar(fraction: number, width = 24): string {
  const filled = Math.round(fraction * width);
  return "█".repeat(filled) + dim("░".repeat(width - filled));
}

export function pct(fraction: number): string {
  return `${Math.round(fraction * 100)}%`;
}
