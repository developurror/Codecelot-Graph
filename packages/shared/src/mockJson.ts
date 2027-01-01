// Pure helpers for editing a structured probe mock as JSON text,
// shared by the webview panel and the extension host editor sync.

export interface MockJsonCheck {
  valid: boolean;
  // Pretty-printed text when valid, the original text when not,
  // so the editor shows exactly what the user typed to fix.
  text: string;
  error?: string;
}

// Validate mock JSON and pretty-print it with two-space indent.
export function checkMockJson(text: string): MockJsonCheck {
  try {
    const parsed: unknown = JSON.parse(text);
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
