import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// Writes export contents to exports/<fileName> under the current folder.
// Returns the full path written.
// Side effect: creates the exports folder and writes a file to disk.
export function writeExportFile(fileName: string, contents: string): string {
  const folder = join(process.cwd(), 'exports');
  mkdirSync(folder, { recursive: true });
  const filePath = join(folder, fileName);
  writeFileSync(filePath, contents, 'utf8');
  return filePath;
}
