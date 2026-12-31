#!/usr/bin/env node
/**
 * Mechanical Architecture Boundary Guard (M0-02 · SVC-01 / SVC-08 / UI / Pi Redlines)
 * Enforces AGENTS.md hard invariants before any code can merge.
 */
import fs from 'node:fs';
import path from 'node:path';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');
const SOURCE_EXTS = new Set(['.ts', '.tsx', '.js', '.mjs', '.cjs', '.css']);
const IGNORE_DIRS = new Set(['node_modules', 'dist', 'build', 'stage', 'release', '.runtime-cache', '.rakko-data', '.git', 'opendesign-projects']);

const violations = [];

function walk(dir, files = []) {
  if (!fs.existsSync(dir)) return files;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (IGNORE_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walk(full, files);
    } else if (SOURCE_EXTS.has(path.extname(entry.name)) || entry.name === 'package.json') {
      files.push(full);
    }
  }
  return files;
}

function extractImports(content) {
  const specs = [];
  const re = /(?:import|export)\s+(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]|import\s*\(\s*['"]([^'"]+)['"]\s*\)/g;
  let m;
  while ((m = re.exec(content)) !== null) {
    specs.push(m[1] || m[2]);
  }
  return specs;
}

function rel(p) {
  return path.relative(REPO_ROOT, p).replaceAll('\\', '/');
}

const allFiles = [
  ...walk(path.join(REPO_ROOT, 'packages')),
  ...walk(path.join(REPO_ROOT, 'services')),
  ...walk(path.join(REPO_ROOT, 'apps')),
  ...walk(path.join(REPO_ROOT, 'tools')),
  ...walk(path.join(REPO_ROOT, 'scripts')),
];

// 1. No UTF-8 BOM in repo source/config files
for (const file of allFiles) {
  const buf = fs.readFileSync(file);
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    violations.push(`[NO-BOM] ${rel(file)}: UTF-8 BOM detected (must be UTF-8 without BOM).`);
  }
}

// 2. SVC-01: Zero cross-service imports under services/*
for (const file of walk(path.join(REPO_ROOT, 'services'))) {
  const r = rel(file);
  const parts = r.split('/');
  const ownService = parts[1];
  const content = fs.readFileSync(file, 'utf8');

  if (file.endsWith('package.json')) {
    const pkg = JSON.parse(content);
    const deps = { ...pkg.dependencies, ...pkg.devDependencies, ...pkg.peerDependencies };
    for (const depName of Object.keys(deps)) {
      if (
        depName.startsWith('@rakko/service-') &&
        depName !== '@rakko/service-kit' &&
        depName !== `@rakko/service-${ownService}`
      ) {
        violations.push(`[SVC-01] ${r}: Forbidden cross-service dependency "${depName}". Use @rakko/contracts ServicePort.`);
      }
      if (depName === '@earendil-works/pi-coding-agent') {
        violations.push(`[PI-MANAGED] ${r}: Do not install @earendil-works/pi-coding-agent as a direct dependency; use tools/runtimes/pi managed runtime.`);
      }
    }
    continue;
  }

  for (const spec of extractImports(content)) {
    if (
      spec.startsWith('@rakko/service-') &&
      spec !== '@rakko/service-kit' &&
      !spec.startsWith('@rakko/service-kit/') &&
      !spec.startsWith(`@rakko/service-${ownService}`)
    ) {
      violations.push(`[SVC-01] ${r}: Forbidden cross-service import "${spec}".`);
    }
    if (spec.startsWith('.')) {
      const target = path.resolve(path.dirname(file), spec);
      const targetRel = rel(target);
      if (targetRel.startsWith('services/')) {
        const targetService = targetRel.split('/')[1];
        if (targetService && targetService !== ownService) {
          violations.push(`[SVC-01] ${r}: Forbidden relative cross-service import "${spec}" -> ${targetRel}.`);
        }
      }
    }
    // Ban Node readline in Pi adapter (must use strict LF framing)
    if (r.includes('adapters/pi/') && (spec === 'readline' || spec === 'node:readline' || spec === 'node:readline/promises')) {
      violations.push(`[PI-LF-FRAMING] ${r}: Forbidden readline import "${spec}" in Pi RPC adapter.`);
    }
  }
}

const UI_EMOJI_ICON_RE = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{26FF}\u2705\u274C\u274E\u2728\u2726\u23F8\u23F9]/u;

// 3. SVC-08 / UX-08: Zero cross packages/ui-* imports + UI token anti-hardcode
for (const file of walk(path.join(REPO_ROOT, 'packages'))) {
  const r = rel(file);
  const pkgDir = r.split('/')[1];
  if (!pkgDir || !pkgDir.startsWith('ui-') || pkgDir === 'ui-host-sdk') continue;

  const content = fs.readFileSync(file, 'utf8');
  if (file.endsWith('package.json')) {
    const pkg = JSON.parse(content);
    const deps = { ...pkg.dependencies, ...pkg.peerDependencies };
    for (const depName of Object.keys(deps)) {
      if (depName.startsWith('@rakko/ui-') && depName !== '@rakko/ui-host-sdk' && depName !== `@rakko/${pkgDir}`) {
        violations.push(`[SVC-08] ${r}: Forbidden cross-UI dependency "${depName}". Use @rakko/ui-host-sdk HostShellBridge.`);
      }
    }
    continue;
  }

  for (const spec of extractImports(content)) {
    if (spec.startsWith('@rakko/ui-') && spec !== '@rakko/ui-host-sdk' && !spec.startsWith(`@rakko/${pkgDir}`)) {
      violations.push(`[SVC-08] ${r}: Forbidden cross-UI import "${spec}".`);
    }
  }

  // Ban hardcoded hex / rgb / raw Tailwind color scales inside packages/ui-*
  if (/#[0-9a-fA-F]{3,8}\b/.test(content) || /\brgba?\s*\(/.test(content)) {
    violations.push(`[UI-TOKEN] ${r}: Hardcoded hex/rgb color detected; use @rakko/design-system semantic CSS tokens.`);
  }
  if (/\b(?:bg|text|border)-(?:slate|gray|zinc|neutral|stone|red|blue|green|amber|yellow)-\d{2,3}\b/.test(content)) {
    violations.push(`[UI-TOKEN] ${r}: Raw Tailwind color scale detected; use semantic design-system tokens.`);
  }
  if ((file.endsWith('.ts') || file.endsWith('.tsx')) && !file.endsWith('.test.ts') && !file.endsWith('.test.tsx') && UI_EMOJI_ICON_RE.test(content)) {
    violations.push(`[UI-ICON-EMOJI] ${r}: Emoji icon detected; use @rakko/design-system/icons (lucide-react).`);
  }
}

// 3b. Enforce UI semantic token hygiene inside apps/web/src/**/*.{ts,tsx,css} as well
for (const file of walk(path.join(REPO_ROOT, 'apps', 'web', 'src'))) {
  if (!file.endsWith('.ts') && !file.endsWith('.tsx') && !file.endsWith('.css')) continue;
  const r = rel(file);
  const content = fs.readFileSync(file, 'utf8');
  if (/#[0-9a-fA-F]{3,8}\b/.test(content) || /\brgba?\s*\(/.test(content)) {
    violations.push(`[UI-TOKEN] ${r}: Hardcoded hex/rgb color detected in apps/web; use @rakko/design-system semantic CSS tokens.`);
  }
  if (/\b(?:bg|text|border)-(?:slate|gray|zinc|neutral|stone|red|blue|green|amber|yellow)-\d{2,3}\b/.test(content)) {
    violations.push(`[UI-TOKEN] ${r}: Raw Tailwind color scale detected in apps/web; use semantic design-system tokens.`);
  }
  if ((file.endsWith('.ts') || file.endsWith('.tsx')) && !file.endsWith('.test.ts') && !file.endsWith('.test.tsx') && UI_EMOJI_ICON_RE.test(content)) {
    violations.push(`[UI-ICON-EMOJI] ${r}: Emoji icon detected in apps/web; use @rakko/design-system/icons (lucide-react).`);
  }
}

// 3c. UX-08: Enforce standalone-shell zero apps/web coupling, single-module isolation & UI token hygiene
for (const file of walk(path.join(REPO_ROOT, 'apps', 'standalone-shell'))) {
  const r = rel(file);
  const content = fs.readFileSync(file, 'utf8');
  if (file.endsWith('package.json')) {
    const pkg = JSON.parse(content);
    const deps = { ...pkg.dependencies, ...pkg.devDependencies, ...pkg.peerDependencies };
    for (const depName of Object.keys(deps)) {
      if (depName === '@rakko/web') {
        violations.push(`[UX-08] ${r}: apps/standalone-shell must never depend on @rakko/web.`);
      }
    }
    continue;
  }

  const isTest = file.endsWith('.test.ts') || file.endsWith('.test.tsx');
  const isModuleEntry = r.startsWith('apps/standalone-shell/src/modules/');
  const isSrcFile = r.startsWith('apps/standalone-shell/src/');

  const uiImports = new Set();
  const serviceImports = new Set();
  for (const spec of extractImports(content)) {
    if (spec === '@rakko/web' || spec.includes('apps/web') || spec.startsWith('../web') || spec.startsWith('../../web')) {
      violations.push(`[UX-08] ${r}: Forbidden import "${spec}" referencing apps/web inside standalone-shell.`);
    }
    if (spec.startsWith('@rakko/ui-') && spec !== '@rakko/ui-host-sdk') {
      uiImports.add(spec.split('/').slice(0, 2).join('/'));
    }
    if (spec.startsWith('@rakko/service-') && spec !== '@rakko/service-kit') {
      serviceImports.add(spec.split('/').slice(0, 2).join('/'));
    }
  }

  if (isSrcFile && !isTest) {
    if (isModuleEntry) {
      if (uiImports.size > 1) {
        violations.push(`[UX-08] ${r}: Standalone module entry may import at most 1 @rakko/ui-* package (found: ${[...uiImports].join(', ')}).`);
      }
      if (serviceImports.size > 1) {
        violations.push(`[UX-08] ${r}: Standalone module entry may import at most 1 @rakko/service-* package (found: ${[...serviceImports].join(', ')}).`);
      }
    } else {
      if (uiImports.size > 0) {
        violations.push(`[UX-08] ${r}: Standalone shell core must stay module-agnostic (found: ${[...uiImports].join(', ')}).`);
      }
      if (serviceImports.size > 0) {
        violations.push(`[UX-08] ${r}: Standalone shell core must stay service-agnostic (found: ${[...serviceImports].join(', ')}).`);
      }
    }
  }

  if (isSrcFile && (file.endsWith('.ts') || file.endsWith('.tsx') || file.endsWith('.css'))) {
    if (/#[0-9a-fA-F]{3,8}\b/.test(content) || /\brgba?\s*\(/.test(content)) {
      violations.push(`[UI-TOKEN] ${r}: Hardcoded hex/rgb color detected in standalone-shell; use @rakko/design-system semantic CSS tokens.`);
    }
    if (/\b(?:bg|text|border)-(?:slate|gray|zinc|neutral|stone|red|blue|green|amber|yellow)-\d{2,3}\b/.test(content)) {
      violations.push(`[UI-TOKEN] ${r}: Raw Tailwind color scale detected in standalone-shell; use semantic design-system tokens.`);
    }
    if ((file.endsWith('.ts') || file.endsWith('.tsx')) && !isTest && UI_EMOJI_ICON_RE.test(content)) {
      violations.push(`[UI-ICON-EMOJI] ${r}: Emoji icon detected in standalone-shell; use @rakko/design-system/icons (lucide-react).`);
    }
  }
}

// 4. Root package.json check: never directly depend on @earendil-works/pi-coding-agent or cua-perception
const rootPkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
for (const dep of Object.keys({ ...rootPkg.dependencies, ...rootPkg.devDependencies })) {
  if (dep === '@earendil-works/pi-coding-agent') {
    violations.push(`[PI-MANAGED] package.json: Pi must be managed via tools/runtimes/pi/manifest.json, not root dependencies.`);
  }
  if (dep.includes('cua-perception')) {
    violations.push(`[SEC-07] package.json: Forbidden AGPL package "${dep}".`);
  }
}

if (violations.length > 0) {
  console.error(`\n[check:arch] FAILED with ${violations.length} violation(s):\n`);
  for (const v of violations) console.error(`  - ${v}`);
  process.exit(1);
}

console.log(`[check:arch] OK — scanned ${allFiles.length} files, 0 architecture/boundary violations.`);
