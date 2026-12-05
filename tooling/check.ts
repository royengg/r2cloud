import {
  checkSources,
  checkStyles,
  checkTokenContrast,
  checkColorTokenBoundary,
  checkNotices,
  checkTrackedEnvironmentFiles,
  type Finding,
  type Sources,
} from './checks';
import notices from './notices.json';

const sources: Sources = {};
for (const directory of ['apps', 'packages']) {
  for await (const path of new Bun.Glob(`${directory}/**/*.{ts,tsx,css}`).scan('.')) {
    if (path.includes('/node_modules/')) continue;
    sources[path] = await Bun.file(path).text();
  }
}
const findings: Finding[] = checkSources(sources);
const tracked = Bun.spawnSync(['git', 'ls-files', '-z'], {
  env: { PATH: process.env.PATH },
  stdout: 'pipe',
  stderr: 'pipe',
});
if (tracked.exitCode !== 0) throw new Error('Cannot verify tracked environment-file paths.');
findings.push(
  ...checkTrackedEnvironmentFiles(tracked.stdout.toString().split('\0').filter(Boolean)),
);
const noticeContents: Sources = {};
for (const path of Object.keys(notices)) {
  const file = Bun.file(path);
  if (await file.exists()) noticeContents[path] = await file.text();
}
findings.push(...checkNotices(notices, noticeContents));
for (const [path, content] of Object.entries(sources))
  if (path.startsWith('apps/web/') && path.endsWith('.css'))
    findings.push(...checkStyles(path, content));
const tokens = 'apps/web/src/design/tokens.css';
findings.push(...checkColorTokenBoundary(tokens, sources));
findings.push(...checkTokenContrast(tokens, sources[tokens] ?? ''));
for (const finding of findings)
  console.error(`${finding.path}: ${finding.rule}: ${finding.detail}`);
if (findings.length) process.exit(1);
console.log(
  `Checked ${Object.keys(sources).length} source files: dependency boundaries, JSX rules, transitions and token contrast.`,
);
