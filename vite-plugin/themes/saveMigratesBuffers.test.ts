// @vitest-environment happy-dom
/**
 * Save through the real client and the real route table. A theme records one
 * component schema version, so a buffer from an older release has to reach it
 * already migrated.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { themeFileApi } from '../themeFileApi';
import { saveActiveTheme } from '../../src/editor/core/themes/themeService';
import { CURRENT_COMPONENT_SCHEMA_VERSION } from '../../src/editor/core/themes/migrations';

const REPO_ROOT = process.cwd();
const GRADIENT = 'linear-gradient(135deg, var(--surface-canvas-highest) 0%, var(--surface-canvas) 100%)';

let tmp: string;

const readJson = (file: string) => JSON.parse(fs.readFileSync(path.join(tmp, file), 'utf-8'));
function writeJson(file: string, data: unknown) {
  fs.mkdirSync(path.dirname(path.join(tmp, file)), { recursive: true });
  fs.writeFileSync(path.join(tmp, file), JSON.stringify(data));
}

function boot() {
  const plugin = themeFileApi({
    dataDir: tmp,
    tokensCssPath: path.join(REPO_ROOT, 'src/system/styles/tokens.css'),
    fontsCssPath: path.join(tmp, 'fonts.css'),
  });
  let handle: (req: unknown, res: unknown, next: () => void) => Promise<void>;
  (plugin as any).configureServer({
    middlewares: { use: (fn: typeof handle) => { handle = fn; } },
    config: { logger: { warn: () => {}, info: () => {} } },
  });
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    const req = {
      method: init?.method ?? 'GET',
      url,
      on(event: string, cb: (chunk?: Buffer) => void) {
        if (event === 'data' && init?.body) cb(Buffer.from(String(init.body)));
        if (event === 'end') cb();
      },
    };
    let payload = '';
    const res = { statusCode: 200, setHeader() {}, end(body?: string) { payload = body ?? ''; } };
    await handle(req, res, () => {});
    return new Response(payload, { status: res.statusCode });
  });
}

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lt-save-buffers-'));
  writeJson('themes/mine.json', {
    ...JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'src/live-tokens/data/themes/default.json'), 'utf-8')),
    name: 'Mine',
  });
  writeJson('themes/_active.json', { activeFile: 'mine' });
  writeJson('themes/_production.json', { productionFile: 'mine' });
});

afterEach(() => {
  vi.unstubAllGlobals();
  fs.rmSync(tmp, { recursive: true, force: true });
});

it('saves an old buffer under its current key names', async () => {
  writeJson('component-configs/sectiondivider/_working.json', {
    name: 'old',
    component: 'sectiondivider',
    aliases: { '--sectiondivider-lg-background': GRADIENT, '--sectiondivider-lg-hairline-thickness': '--border-width-4' },
    schemaVersion: 17,
  });
  boot();

  await saveActiveTheme();

  const theme = readJson('themes/mine.json');
  const { aliases } = theme.componentConfigs.sectiondivider;
  expect(theme.componentSchemaVersion).toBe(CURRENT_COMPONENT_SCHEMA_VERSION);
  expect(aliases['--sectiondivider-lg-surface']).toBe(GRADIENT);
  expect(aliases['--sectiondivider-lg-hairline-width']).toBe('--border-width-4');
  expect(aliases).not.toHaveProperty('--sectiondivider-lg-background');
  expect(aliases).not.toHaveProperty('--sectiondivider-lg-hairline-thickness');
});

it('migrates a buffer with no stamp from version 0', async () => {
  writeJson('component-configs/progressbar/_working.json', {
    name: 'old',
    component: 'progressbar',
    aliases: { '--progressbar-track-bg': '--surface-accent' },
  });
  boot();

  await saveActiveTheme();

  const { aliases } = readJson('themes/mine.json').componentConfigs.progressbar;
  expect(aliases['--progressbar-track-surface']).toBe('--surface-accent');
  expect(aliases).not.toHaveProperty('--progressbar-track-bg');
});
