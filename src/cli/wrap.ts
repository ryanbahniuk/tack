/** Render the same wrapped rows we count, including wide characters in confirm prompts.
 * Explicit rows avoid a mismatch between footer wrapping and the body budget. */
export function wrapFooter(line: string, columns: number): string[] {
  const width = Math.max(1, columns);
  return line.split("\n").flatMap(part => {
    const lines: string[] = [];
    let current = "";
    for (const word of part.split(/ +/)) {
      const joined = current ? `${current} ${word}` : word;
      if (Bun.stringWidth(joined) <= width) {
        current = joined;
        continue;
      }
      if (current) lines.push(current);
      current = "";
      for (const char of word) {
        if (current && Bun.stringWidth(current + char) > width) {
          lines.push(current);
          current = "";
        }
        current += char;
      }
    }
    lines.push(current);
    return lines;
  });
}
