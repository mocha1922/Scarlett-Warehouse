import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

const REPO_ROOT = process.cwd();
const SRC_DIR = join(REPO_ROOT, 'src');

function walkFiles(dir: string, exts: string[]): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) out.push(...walkFiles(full, exts));
    else if (exts.some((ext) => name.endsWith(ext))) out.push(full);
  }
  return out;
}

function stripComments(code: string): string {
  return code
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:\\])\/\/[^\n]*/g, '$1');
}

test('No native browser alert(), confirm(), or prompt() calls anywhere in src/ or index.html', () => {
  const files = [...walkFiles(SRC_DIR, ['.ts', '.tsx', '.js']), join(REPO_ROOT, 'index.html')];
  const violations: string[] = [];
  const nativeCallRe = /(?:^|[^\w.$])(?:window\.)?(alert|confirm|prompt)\s*\(/gm;

  for (const file of files) {
    const raw = readFileSync(file, 'utf8');
    const clean = stripComments(raw);
    let m: RegExpExecArray | null;
    while ((m = nativeCallRe.exec(clean)) !== null) {
      const lineNum = clean.slice(0, m.index).split('\n').length;
      violations.push(`${relative(REPO_ROOT, file)}:${lineNum} -> ${m[0].trim()}`);
    }
  }

  assert.deepEqual(
    violations,
    [],
    'Found forbidden native browser dialogs:\n' + violations.join('\n')
  );
});

test('Operational input views use inline forms instead of <dialog>.showModal() pop-ups', () => {
  const inlineOnlyViews = [
    'src/app/views/suratJalanDocuments.ts',
    'src/app/views/masukView.ts',
    'src/app/views/keluarView.ts',
    'src/app/views/transferPindahView.ts',
    'src/app/views/inventoryViews.ts',
    'src/app/views/overtimeView.ts',
    'src/app/views/workforceView.ts',
    'src/app/views/workforceMatrix.ts',
    'src/app/views/combinedCycleCountView.ts',
    'src/app/views/fieldCountTable.ts',
  ];

  for (const rel of inlineOnlyViews) {
    const src = stripComments(readFileSync(join(REPO_ROOT, rel), 'utf8'));
    assert.equal(
      /\.showModal\s*\(/.test(src),
      false,
      `${rel} must not use <dialog>.showModal() for inputs`
    );
  }
});

test('Reusable internal UI components and Surat Jalan inline inputs exist', () => {
  const feedbackSrc = readFileSync(join(REPO_ROOT, 'src/app/ui/feedback.ts'), 'utf8');
  assert.match(feedbackSrc, /export function confirmActionModal\(/);
  assert.match(feedbackSrc, /export function mountInlineContainer\(/);
  assert.match(feedbackSrc, /export function openInlineFormPanel\(/);

  const sjSrc = readFileSync(join(REPO_ROOT, 'src/app/views/suratJalanDocuments.ts'), 'utf8');
  assert.match(sjSrc, /data-pack-input=/, 'GP1 Packingan must use direct inline input');
  assert.match(sjSrc, /data-pack-save=/, 'GP1 Packingan must use inline Simpan button');
  assert.match(sjSrc, /openInlineFormPanel\(/, 'Surat Jalan forms must use internal inline form panel');
  assert.match(sjSrc, /data-link-note/, 'Hubungkan ke SJ must include inline investigation note textarea');
});
