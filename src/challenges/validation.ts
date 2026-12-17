export class ChallengeError extends Error {
  constructor(public readonly status: number, message: string) { super(message); }
}

export const durations = { Beginner: 300, Intermediate: 180, Advanced: 120 } as const;
export type Difficulty = keyof typeof durations;
export interface StarterFile { path: string; content: string }
export interface Content {
  title: string; technology: string; difficulty: Difficulty; description: string; prompt: string;
  expectedBehavior: string[]; starterFiles: StarterFile[]; editablePaths: string[];
  terminalLogs: string[]; browserLogs: string[]; baseXP: number; timeLimitSeconds: number;
  runtimeDigest: string; guidance?: Guidance;
}
export interface Guidance {
  shortProblem: string; bugLine: string; practise: string[]; hint: string; checkMessage: string;
  insight: string; tip: string;
}
export interface TestCase { testId: string; description: string; testScript: string }
export interface Suite { cases: TestCase[]; referenceFixDigest: string }

export const contentKeys: (keyof Content)[] = ['title', 'technology', 'difficulty', 'description', 'prompt',
  'expectedBehavior', 'starterFiles', 'editablePaths', 'terminalLogs', 'browserLogs', 'baseXP',
  'timeLimitSeconds', 'runtimeDigest', 'guidance'];

function invalid(field: string): never { throw new ChallengeError(422, 'Invalid ' + field); }

export function record(value: unknown, allowed: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)
      || Object.keys(value).some(key => !allowed.includes(key))) {
    throw new ChallengeError(400, 'Invalid object or unknown field');
  }
  return value as Record<string, unknown>;
}

export function integer(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) invalid(field);
  return value;
}

function string(value: unknown, field: string, max: number, allowEmpty = false): string {
  if (typeof value !== 'string' || /[\uD800-\uDFFF]/u.test(value) || (!allowEmpty && !value.trim())) invalid(field);
  if (Buffer.byteLength(value) > max) throw new ChallengeError(413, field + ' exceeds byte limit');
  return value;
}

function array(value: unknown, field: string, max: number, min = 0): unknown[] {
  if (!Array.isArray(value) || value.length < min || value.length > max) invalid(field);
  return value;
}

function lines(value: unknown, field: string, min = 0): string[] {
  return array(value, field, 32, min).map(line => string(line, field, 1024));
}

function guidance(value: unknown): Guidance {
  const data = record(value, ['shortProblem', 'bugLine', 'practise', 'hint', 'checkMessage', 'insight', 'tip']);
  return { shortProblem: string(data.shortProblem, 'shortProblem', 1024), bugLine: string(data.bugLine, 'bugLine', 1024),
    practise: lines(data.practise, 'practise'), hint: string(data.hint, 'hint', 2048),
    checkMessage: string(data.checkMessage, 'checkMessage', 1024), insight: string(data.insight, 'insight', 2048),
    tip: string(data.tip, 'tip', 1024) };
}

export function isDigest(value: unknown): value is string {
  return typeof value === 'string' && /^sha256:[0-9a-f]{64}$/.test(value);
}

export function slugValue(value: unknown): string {
  if (typeof value !== 'string' || value.length > 80 || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value)) invalid('slug');
  return value;
}

function repositoryPath(value: unknown): string {
  const name = string(value, 'repository path', 240);
  const segments = name.split('/');
  if (!/\.(js|jsx|json|css)$/.test(name) || segments.some(segment =>
    !/^[a-zA-Z0-9_-][a-zA-Z0-9._-]*$/.test(segment) || segment.endsWith('.')
    || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(segment))) invalid('repository path');
  return name;
}

type DraftContent = Omit<Content, 'runtimeDigest'> & { runtimeDigest?: string };

export function parseContent(raw: unknown): Content {
  const content = parseDraftContent(raw);
  if (!isDigest(content.runtimeDigest)) invalid('runtimeDigest');
  return { ...content, runtimeDigest: content.runtimeDigest };
}

export function parseDraftContent(raw: unknown): DraftContent {
  const data = record(raw, contentKeys);
  const difficulty = data.difficulty;
  if (typeof difficulty !== 'string' || !Object.hasOwn(durations, difficulty)) invalid('difficulty');
  const tier = difficulty as Difficulty;
  if (data.timeLimitSeconds !== durations[tier]) invalid('difficulty/time combination');
  if (data.runtimeDigest !== undefined && !isDigest(data.runtimeDigest)) invalid('runtimeDigest');
  const files = array(data.starterFiles, 'starterFiles', 64, 1).map(item => {
    const file = record(item, ['path', 'content']);
    return { path: repositoryPath(file.path), content: string(file.content, 'file content', 65536, true) };
  });
  const names = new Set(files.map(file => file.path.toLowerCase()));
  if (names.size !== files.length) invalid('duplicate starter paths');
  for (const name of names) {
    const segments = name.split('/');
    for (let i = 1; i < segments.length; i++) {
      if (names.has(segments.slice(0, i).join('/'))) invalid('file/directory collision');
    }
  }
  const editablePaths = array(data.editablePaths, 'editablePaths', 32, 1).map(repositoryPath);
  const editable = new Set(editablePaths);
  const editableFiles = files.filter(file => editable.has(file.path));
  if (editable.size !== editablePaths.length || editableFiles.length !== editable.size) invalid('editable paths');
  if (editableFiles.reduce((total, file) => total + Buffer.byteLength(file.content), 0) > 262144) {
    throw new ChallengeError(413, 'Editable content exceeds 256 KiB');
  }
  // Also bound read-only context in a manifest, independently of the D04 editable allowance.
  if (files.reduce((total, file) => total + Buffer.byteLength(file.content), 0) > 524288) {
    throw new ChallengeError(413, 'Starter repository exceeds 512 KiB');
  }
  return {
    title: string(data.title, 'title', 160), technology: string(data.technology, 'technology', 64),
    difficulty: tier, description: string(data.description, 'description', 4096),
    prompt: string(data.prompt, 'prompt', 8192), expectedBehavior: lines(data.expectedBehavior, 'expectedBehavior', 1),
    starterFiles: files, editablePaths, terminalLogs: lines(data.terminalLogs, 'terminalLogs'),
    browserLogs: lines(data.browserLogs, 'browserLogs'), baseXP: integer(data.baseXP, 'baseXP'),
    timeLimitSeconds: durations[tier], ...(data.runtimeDigest === undefined ? {} : { runtimeDigest: data.runtimeDigest }),
    ...(data.guidance === undefined ? {} : { guidance: guidance(data.guidance) }),
  };
}

export function parseSuite(raw: unknown): Suite {
  const data = record(raw, ['cases', 'referenceFixDigest']);
  if (!isDigest(data.referenceFixDigest)) invalid('referenceFixDigest');
  const cases = array(data.cases, 'hidden test cases', 32, 1).map(item => {
    const test = record(item, ['testId', 'description', 'testScript']);
    return { testId: slugValue(test.testId), description: string(test.description, 'test description', 1024),
      testScript: string(test.testScript, 'test definition', 32768) };
  });
  if (new Set(cases.map(test => test.testId)).size !== cases.length) invalid('duplicate test identifiers');
  if (cases.reduce((sum, test) => sum + Buffer.byteLength(test.testScript), 0) > 262144) {
    throw new ChallengeError(413, 'Suite exceeds 256 KiB');
  }
  return { cases, referenceFixDigest: data.referenceFixDigest };
}
