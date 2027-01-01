// Pure helpers for editing a structured probe mock as JSON text,
// shared by the webview panel and the extension host editor sync.

export interface MockJsonCheck {
  valid: boolean;
  // Pretty-printed text when valid, the original text when not,
  // so the editor shows exactly what the user typed to fix.
  text: string;
  error?: string;
}

// Depth of JSON text by bracket scan (strings skipped), capped:
// past the cap we only need to know it is deep.
function jsonDepth(text: string, cap: number): number {
  let depth = 0;
  let deepest = 0;
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (ch === "\\") i++;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === "{" || ch === "[") {
      depth++;
      if (depth > deepest) {
        deepest = depth;
        if (deepest > cap) return deepest;
      }
    } else if (ch === "}" || ch === "]") depth = Math.max(0, depth - 1);
  }
  return deepest;
}

// Validate mock JSON and pretty-print it with two-space indent.
export function checkMockJson(text: string): MockJsonCheck {
  try {
    const parsed: unknown = JSON.parse(text);
    // Pretty-printing recurses in JSON.stringify: a 100k-deep or
    // multi-MB mock is valid JSON but must not be re-serialized
    // recursively (stack overflow) or ballooned. Return as typed.
    if (text.length > 1_000_000 || jsonDepth(text, 200) > 200) {
      return { valid: true, text };
    }
    return { valid: true, text: `${JSON.stringify(parsed, null, 2)}\n` };
  } catch (error) {
    return {
      valid: false,
      text,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

// Stable key for one structured input of one node, used to track
// its editor document so reopening reveals instead of duplicating.
export function mockEditorKey(nodeId: string, inputName: string): string {
  return `${nodeId}\u0000${inputName}`;
}
