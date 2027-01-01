import { describe, expect, test } from "bun:test";
import { parseDiffStat } from "../src/util/diffstat";

describe("parseDiffStat", () => {
  test("returns an empty string for an empty patch", () => {
    expect(parseDiffStat("")).toBe("");
  });

  test("counts added and removed lines in a file", () => {
    const patch = `diff --git a/file.ts b/file.ts
@@ -1,2 +1,2 @@
-old
+new
+another`;
    expect(parseDiffStat(patch)).toBe("file.ts +2 -1");
  });

  test("reports multiple files in their first appearance order", () => {
    const patch = `diff --git a/z.ts b/z.ts
@@ -1 +1 @@
+added
diff --git a/a.ts b/a.ts
@@ -1 +1 @@
-removed`;
    expect(parseDiffStat(patch)).toBe("z.ts +1 -0\na.ts +0 -1");
  });

  test("does not count file headers before the first hunk", () => {
    const patch = `diff --git a/file.ts b/file.ts
--- a/file.ts
+++ b/file.ts
@@ -1 +1 @@
 unchanged`;
    expect(parseDiffStat(patch)).toBe("file.ts +0 -0");
  });

  test("reports a rename under the new path", () => {
    const patch = `diff --git a/old.ts b/new.ts
@@ -1 +1 @@
-old
+new`;
    expect(parseDiffStat(patch)).toBe("new.ts +1 -1");
  });

  test("reports a change without a hunk with zero counts", () => {
    const patch = `diff --git a/image.png b/image.png
Binary files a/image.png and b/image.png differ`;
    expect(parseDiffStat(patch)).toBe("image.png +0 -0");
  });

  test("does not count the no-newline marker", () => {
    const patch = `diff --git a/file.ts b/file.ts
@@ -1 +1 @@
-old
\\ No newline at end of file
+new
\\ No newline at end of file`;
    expect(parseDiffStat(patch)).toBe("file.ts +1 -1");
  });

  test("accumulates counts across separate blocks for the same path", () => {
    const patch = `diff --git a/file.ts b/file.ts
@@ -1 +1 @@
-old
+new
diff --git a/other.ts b/other.ts
@@ -1 +1 @@
+other
diff --git a/file.ts b/file.ts
@@ -2 +2 @@
-old again
+new again
+extra`;
    expect(parseDiffStat(patch)).toBe("file.ts +3 -2\nother.ts +1 -0");
  });
});
