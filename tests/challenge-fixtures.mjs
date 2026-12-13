export const sha = 'sha256:' + 'a'.repeat(64);
export function content(overrides = {}) {
  return { title: 'Counter bug', description: 'Fix the increment.', prompt: 'Repair the counter.',
    expectedBehavior: ['Returns 2'], difficulty: 'Beginner', technology: 'React', baseXP: 100,
    timeLimitSeconds: 300, runtimeDigest: sha, starterFiles: [{ path: 'src/counter.js', content: 'return 1;' }],
    editablePaths: ['src/counter.js'], terminalLogs: ['Unexpected value'], browserLogs: [], ...overrides };
}
export function repository(count, source) {
  const starterFiles = Array.from({ length: count }, (_, index) => ({ path: 'src/file-' + index + '.jsx', content: source }));
  return { starterFiles, editablePaths: starterFiles.map(f => f.path) };
}
export const hidden = { cases: [{ testId: 'increments', description: 'private marker', testScript: 'private test definition' }],
  referenceFixDigest: 'sha256:' + 'b'.repeat(64) };
