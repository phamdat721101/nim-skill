export interface Finding { code: 'TEST_SKIPPED' | 'TEST_FOCUSED' | 'TEST_FILE_DELETED' | 'CHECK_COMMAND_CHANGED' | 'HIDDEN_FROM_GIT'; path: string; detail: string }
export function inspectChange(paths: string[], base: (path: string) => string | null, head: (path: string) => string | null): Finding[];
export function hiddenFiles(listing: string, onDisk: (path: string) => boolean): string[];
export function formatFinding(finding: Finding): string;
export function ranNoTests(output: string): boolean;
export function isTestFile(path: string): boolean;
