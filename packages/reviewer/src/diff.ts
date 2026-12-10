/**
 * Which NEW-file line numbers a review comment can legally land on, parsed
 * from one file's unified diff (`patch`, as returned by GitHub's "list pull
 * request files" endpoint). GitHub's Reviews API rejects a comment whose
 * `line` isn't part of the current diff with a 422, so this is what lets the
 * reviewer's findings be validated BEFORE posting instead of failing loudly
 * (or silently dropping real mistakes) at the API call.
 *
 * Unified diff lines, after an `@@ -oldStart,oldLen +newStart,newLen @@` hunk
 * header: ' ' (context, in both versions), '+' (added, new version only),
 * '-' (removed, old version only). Both ' ' and '+' lines are commentable on
 * the diff's RIGHT (new-file) side; '-' lines are not, because there's no
 * "new" line for them to attach to.
 */
export function validCommentLines(patch: string | undefined): Set<number> {
  const valid = new Set<number>();
  if (!patch) return valid;
  let newLine = 0;
  for (const line of patch.split("\n")) {
    if (line.startsWith("\\")) continue; // "\ No newline at end of file"
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (hunk) {
      newLine = Number(hunk[1]);
      continue;
    }
    if (line.startsWith("+++") || line.startsWith("---")) continue;
    if (line.startsWith("+")) {
      valid.add(newLine);
      newLine++;
    } else if (line.startsWith("-")) {
      // old-file-only line: no new-file line number to advance or comment on
    } else {
      // context line: present in both versions
      valid.add(newLine);
      newLine++;
    }
  }
  return valid;
}
