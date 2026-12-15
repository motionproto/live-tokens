import type { Logger, Plugin } from 'vite';
import fs from 'fs';
import { createHash } from 'crypto';
import path from 'path';
import { extractGlobalRootBody } from '../src/editor/core/themes/parsers/globalRootBlock';
import { parseColorOpacity } from '../src/editor/core/themes/parsers/colorOpacity';
import {
  formatGradientValue,
  parseGradientValue,
} from '../src/editor/core/themes/parsers/gradient';
import type { AliasDiskValue, ColorsAndTypeSource } from '../src/editor/core/themes/themeTypes';
import { sanitizeFileName } from '../src/editor/core/storage/files/versionedFileResourceClient';
import {
  palettesToVars,
  reconcilePalettesFromCssVars,
} from '../src/editor/core/palettes/paletteDerivation';
import { migratePaletteColorsToOklch } from '../src/editor/core/themes/migrations/2026-07-21-palette-oklch-basis';
import { CURRENT_COMPONENT_SCHEMA_VERSION } from '../src/editor/core/themes/migrations';
import { CASCADING_COMPONENT_CONFIG_KEYS } from '../src/editor/core/components/componentConfigKeys';
import { polarityOfBackground } from '../src/system/backdrop/backdrop';
import {
  versionedFileResourceServer,
  type VersionedFileResourceServer,
} from './files/versionedFileResourceServer';
import { dispatch, type Route } from './files/routeTable';
import { dataTreeWatch } from './files/dataTreeWatch';
import {
  currentComponentConfig,
  THEME_SCHEMA_VERSION,
  isColorsAndTypeShaped,
  normalizeTheme,
  type EncapsulatedTheme,
  type ThemeResolvers,
} from './themes/normalizeTheme';
import { nextAvailableName as allocNextAvailableName } from './files/nameAllocator';
import { resolveDataDirs, testDataDir, testPackageDataDir } from './files/dataPaths';
import { detectLegacyLayout, type LegacyLayout } from './files/legacyLayout';
import { validateTokensCss, runAdditiveTokensCssMigrations } from './tokensCssMigrations';
import { checkBeforeBuild } from './buildChecks';
import { formatReport, rewriteBundle, type ProductionCssOptions } from './productionCss';
import { A11Y_REPORTS_DIR_NAME, a11yRunServer, spawnCli } from './a11y/a11yRunServer';
import { A11Y_EVENT } from '../src/editor/core/a11y/a11yReportTypes';
import { fileURLToPath } from 'node:url';

// Read live-tokens' own package.json by walking up from this file. Works the
// same in dev (plugin source) and built (dist-plugin/index.js) — single source.
const PKG_VERSION: string = (() => {
  try {
    let dir = path.dirname(fileURLToPath(import.meta.url));
    for (let i = 0; i < 4; i++) {
      const p = path.join(dir, 'package.json');
      if (fs.existsSync(p)) {
        const json = JSON.parse(fs.readFileSync(p, 'utf-8'));
        if (json?.name === '@motion-proto/live-tokens') return json.version ?? '';
      }
      const up = path.dirname(dir);
      if (up === dir) break;
      dir = up;
    }
  } catch { /* fall through */ }
  return '';
})();

/** Bundle envelope kind per schema version. `manifest-bundle` is what every
 *  release through 0.47.1 exported, always v1; every release since writes
 *  `theme-bundle`. `3` stays alongside the current version so import keeps
 *  accepting bundles exported before the completeness bump —
 *  `normalizeTheme` fills them on the way in. A crossed pair — a kind that
 *  never named that version — stays rejected. */
const BUNDLE_KIND_BY_VERSION: Record<number, string> = {
  1: 'manifest-bundle',
  3: 'theme-bundle',
  [THEME_SCHEMA_VERSION]: 'theme-bundle',
};

/**
 * Derive a component's alias map from its `:global(:root)` declaration block.
 * This is the whole content of a freshly generated `default.json`, so it has
 * to invert every value the bake can emit:
 *
 *   - `var(--token)`  → the bare token name, the editor's disk convention.
 *   - `color-mix(in srgb, var(--token) NN%, transparent)` → verbatim, matching
 *     the production configs the editor writes. See parsers/colorOpacity, the
 *     one place that knows that shape.
 *   - `linear-gradient(…)` / `radial-gradient(…)` → the structured
 *     `{kind:'gradient'}` object, via parsers/gradient.
 *
 * A `solid` or `none` gradient bakes to a plain colour (`var(--token)` and
 * `var(--color-transparent)`), so it returns as a token alias: same rendered
 * CSS, canonical form, nothing lost.
 *
 * Any other literal is ignored on purpose. A property must bind a design
 * token, not a raw colour, and the structural intrinsics (`align`, `display`,
 * `hairline`) are not aliases at all. The bake reads those through
 * `extractDeclaredValues`.
 */
export function extractAliasDeclarations(body: string): Record<string, AliasDiskValue> {
  const aliases: Record<string, AliasDiskValue> = {};
  const re = /(--[a-z0-9-]+)\s*:\s*([^;]+);/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(body)) !== null) {
    const value = m[2].trim();
    const plain = value.match(/^var\((--[a-z0-9-]+)\)$/i);
    if (plain) {
      aliases[m[1]] = plain[1];
      continue;
    }
    if (parseColorOpacity(value)) {
      aliases[m[1]] = value;
      continue;
    }
    const gradient = parseGradientValue(value);
    if (gradient) aliases[m[1]] = { kind: 'gradient', value: gradient };
  }
  return aliases;
}

/**
 * Every custom property a `:global(:root)` block declares, with its value as
 * written. `default.json` holds token bindings alone, so the bake reads a
 * keyword's default (`none`, `start`, `below-label`) from here.
 */
export function extractDeclaredValues(body: string): Record<string, string> {
  const declared: Record<string, string> = {};
  const withoutComments = body.replace(/\/\*[\s\S]*?\*\//g, '');
  for (const [, name, value] of withoutComments.matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/gi)) {
    declared[name] = value.trim().replace(/\s+/g, ' ');
  }
  return declared;
}

export interface ThemeFileApiOptions {
  tokensCssPath: string;       // required, e.g. 'src/styles/tokens.css'. Developer-authored, never written.
  tokensGeneratedCssPath?: string; // default: '<dataDir>/tokens.generated.css'. Editor-owned content.
  fontsCssPath?: string;       // default: sibling of tokensCssPath named 'fonts.css'
  apiBase?: string;            // default: '/api/live-tokens'. Plain '/path' — regex metacharacters are escaped at use site.
  // Data directories. Per-folder resolution order: explicit option >
  // `live-tokens.config.json` at cwd > `<dataDir>/<sub>` where dataDir comes
  // from opts > config file > package default `src/live-tokens/data`.
  dataDir?: string;            // default: 'src/live-tokens/data'
  colorsAndTypeDir?: string;   // default: `<dataDir>/colors-and-type`
  componentConfigsDir?: string; // default: `<dataDir>/component-configs`
  themesDir?: string;          // default: `<dataDir>/themes`
  componentsSrcDir?: string;   // default: scans both 'src/components' and 'src/system/components'
  // When true, the dev server applies pending *additive* tokens.css migrations
  // (new token names only) to `tokensCssPath` at boot and writes the file; the
  // change shows up in git for review. Off by default: with it off the plugin
  // never writes tokensCssPath (a pre-1.0 invariant). Breaking migrations
  // (rename/remove) are never auto-applied — run `npx live-tokens migrate`.
  autoMigrate?: boolean;
  // default: true. `vite build` first runs both static design checkers under
  // the project's severities, and an error stops the build.
  checks?: boolean;
  // default: on. `vite build` removes each custom property no rule reaches,
  // substitutes each one whose value never changes at runtime, and declares
  // each survivor once on :root. `{ substitute: false }` only removes, and
  // `keep` lists names a script assembles at runtime. Dev keeps every token.
  productionCss?: false | ProductionCssOptions;
}

export function themeFileApi(opts: ThemeFileApiOptions): Plugin {
  const dataDirs = resolveDataDirs({
    dataDir: opts.dataDir,
    colorsAndTypeDir: opts.colorsAndTypeDir,
    componentConfigsDir: opts.componentConfigsDir,
    themesDir: opts.themesDir,
  });
  const COLORS_AND_TYPE_DIR = dataDirs.colorsAndTypeDir;
  const COMPONENT_CONFIGS_DIR = dataDirs.componentConfigsDir;
  const THEMES_DIR = dataDirs.themesDir;
  const SKETCH_STYLES_DIR = dataDirs.sketchStylesDir;
  const CSS_PATH = path.resolve(opts.tokensCssPath);
  // Under `LIVE_TOKENS_TEST_DATA_DIR` the two editor-owned stylesheets and the
  // accessibility report follow the data tree into the copy. Each defaults to a
  // path outside it, so leaving them there would let Adopt rewrite the real
  // stylesheets mid-run and let the developer's last report mark the editor
  // under test.
  const ISOLATED_DATA_DIR = testDataDir();
  const GENERATED_CSS_PATH = ISOLATED_DATA_DIR
    ? path.join(ISOLATED_DATA_DIR, 'tokens.generated.css')
    : opts.tokensGeneratedCssPath
      ? path.resolve(opts.tokensGeneratedCssPath)
      : path.join(dataDirs.dataDir, 'tokens.generated.css');
  const FONTS_CSS_PATH = ISOLATED_DATA_DIR
    ? path.join(ISOLATED_DATA_DIR, 'fonts.css')
    : opts.fontsCssPath
      ? path.resolve(opts.fontsCssPath)
      : path.join(path.dirname(CSS_PATH), 'fonts.css');
  const A11Y_REPORTS_DIR = path.join(dataDirs.dataDir, A11Y_REPORTS_DIR_NAME);
  // Default keeps live-tokens' REST routes under a single namespace so they
  // can't collide with the consumer's own `/api/themes` or `/api/components`.
  // The client side reads the same value via the `__LIVE_TOKENS_API_BASE__`
  // define injected in `config()` below.
  const API_BASE = opts.apiBase ?? '/api/live-tokens';
  // Consumer-side dirs to scan for components. With no explicit option, both
  // `src/components` (the Vite/Svelte convention) and `src/system/components`
  // (the historical default) are scanned — whichever the consumer uses works
  // out of the box and an existing consumer doesn't break on upgrade.
  const consumerComponentDirs: string[] = opts.componentsSrcDir
    ? [path.resolve(opts.componentsSrcDir)]
    : [path.resolve('src/components'), path.resolve('src/system/components')];

  // First-party components ship in the package at <package>/src/system/components/.
  // Both the source plugin (vite-plugin/themeFileApi.ts) and the built plugin
  // (dist-plugin/index.js) live one directory above that, so the same `../src/system/components`
  // relative path resolves correctly in either case — live-tokens own dev or
  // any consumer that depends on the published package.
  const packageComponentsDir = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    '..',
    'src',
    'system',
    'components',
  );

  // Package-shipped default data lives at <package>/src/live-tokens/data/. Same
  // `..`-from-this-file resolution as packageComponentsDir, so it works in
  // library-dev, in a consumer's node_modules, and from dist-plugin/. The
  // resource server's read-only fallback resolves a consumer's `default` colors
  // and type to the shipped copy when they have no local one, and serves shipped example
  // themes the same way. The Default theme never ships:
  // `ensureDefaultTheme` derives the full local set at boot, before the
  // first request.
  // The package's own CLI, by the same `..`-from-this-file resolution.
  const PACKAGE_CLI_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'cli.mjs');

  const packageDataDir = testPackageDataDir() ?? path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    '..',
    'src',
    'live-tokens',
    'data',
  );
  const packageColorsAndTypeDir = path.join(packageDataDir, 'colors-and-type');
  const packageThemesDir = path.join(packageDataDir, 'themes');
  const packageComponentConfigsDir = path.join(packageDataDir, 'component-configs');
  const packageSketchStylesDir = path.join(packageDataDir, 'sketch-styles');

  /** Basenames the package ships under one data subdirectory, read from its own
      `files` listing. The library repo's local dir IS the package dir, so this
      is the only thing that can tell a shipped file from a user's there. */
  function shippedNames(dataDir: string, subdir: string): string[] {
    try {
      const pkgRoot = path.resolve(dataDir, '..', '..', '..');
      const pkg = JSON.parse(fs.readFileSync(path.join(pkgRoot, 'package.json'), 'utf-8'));
      const files: string[] = Array.isArray(pkg.files) ? pkg.files : [];
      const owned = new RegExp(`^src/live-tokens/data/${subdir}/[^/]+\\.json$`);
      return files.filter((f) => owned.test(f)).map((f) => path.basename(f, '.json'));
    } catch {
      return [];
    }
  }

  // Union of dirs to scan for component .svelte files. Consumer dirs first so
  // a consumer-authored component shadows a first-party one when names collide.
  const COMPONENTS_SCAN_DIRS: string[] = [...consumerComponentDirs];
  if (
    !COMPONENTS_SCAN_DIRS.includes(packageComponentsDir) &&
    fs.existsSync(packageComponentsDir)
  ) {
    COMPONENTS_SCAN_DIRS.push(packageComponentsDir);
  }

  // Colors-and-type resource — list/load/save/delete + active/production. The
  // package fallback ships the real default file so a consumer always has one to
  // load / restore to, and picks up an upgraded default on `npm upgrade`.
  // `packageOwnedNames` comes from the package's own `package.json` so the
  // library repo (whose local dir IS the package dir) can still tell a shipped
  // file from a user file when flagging `isPackage` in the list.
  // The files an outside writer (a CLI verb, a branch switch) moves the live
  // state with. Their server-side writes go through the resource servers
  // below, which report each one so the watcher can leave it out.
  const isLiveStateFile = (file: string): boolean =>
    file === path.join(THEMES_DIR, '_active.json') ||
    (path.basename(file) === '_working.json' &&
      (file.startsWith(COLORS_AND_TYPE_DIR + path.sep) ||
        file.startsWith(COMPONENT_CONFIGS_DIR + path.sep)));
  const liveWatch = dataTreeWatch({
    dirs: [COLORS_AND_TYPE_DIR, COMPONENT_CONFIGS_DIR, THEMES_DIR],
    isLive: isLiveStateFile,
  });

  const colorsAndTypeResource = versionedFileResourceServer({
    dir: COLORS_AND_TYPE_DIR,
    packageDir: packageColorsAndTypeDir,
    packageOwnedNames: shippedNames(packageDataDir, 'colors-and-type'),
    onWrite: liveWatch.noteOwnWrite,
  });

  // Per-component resources are constructed on demand because the set of
  // components is discovered at runtime from `src/system/components/*.svelte`.
  const componentResourceCache = new Map<string, VersionedFileResourceServer>();
  function componentResource(comp: string): VersionedFileResourceServer {
    let r = componentResourceCache.get(comp);
    if (!r) {
      // The package ships NO component-config JSON by design — component
      // defaults derive from the shipped `.svelte` `:global(:root)` via
      // generateDefaultConfig, re-derived locally on dev start / HMR. This
      // packageDir is therefore inert for consumers (the dir doesn't exist) and
      // self-referential in library-dev (local === package); it's wired only
      // for construction symmetry with colors-and-type/themes, and existingPath /
      // listNames no-op on a missing dir. Do NOT "fix" the asymmetry by shipping
      // component JSON — it becomes a second source of truth that drifts and is
      // shadowed on first dev-start anyway.
      r = versionedFileResourceServer({
        dir: path.join(COMPONENT_CONFIGS_DIR, comp),
        packageDir: path.join(packageComponentConfigsDir, comp),
        onWrite: liveWatch.noteOwnWrite,
      });
      componentResourceCache.set(comp, r);
    }
    return r;
  }

  // Themes resource — the documents. Each carries one colors-and-type copy plus
  // a config per off-default component, by value. `_active.json` names the open
  // document, `_production.json` the published one; those two pointers are the
  // only ones the model keeps.
  const themesResource = versionedFileResourceServer({
    dir: THEMES_DIR,
    packageDir: packageThemesDir,
    onWrite: liveWatch.noteOwnWrite,
  });

  // Sketchstyles — the shipped sketchstyles plus whatever the project saved. The
  // package ships all seven as files, so a shipped sketchstyle is editable the same way
  // a shipped colors-and-type is: saving over one writes a project file that
  // shadows it, and deleting that file falls back through packageDir to the
  // shipped copy. No pointer pair: a sketchstyle is a library file, not the
  // active document, so there is no active/production to name.
  const sketchStylesResource = versionedFileResourceServer({
    dir: SKETCH_STYLES_DIR,
    packageDir: packageSketchStylesDir,
    packageOwnedNames: shippedNames(packageDataDir, 'sketch-styles'),
  });

  function ensureColorsAndTypeDir() {
    // No local default.json is written: `default` resolves to the shipped
    // package file via the resource server's read-only fallback. Writing an
    // empty local default here would shadow it. A missing package default fails
    // loudly downstream (caught by npm pack verification), not papered over.
    colorsAndTypeResource.ensureDir();
  }

  function readBody(req: any): Promise<string> {
    return new Promise((resolve, reject) => {
      let body = '';
      req.on('data', (chunk: Buffer) => (body += chunk));
      req.on('end', () => resolve(body));
      req.on('error', reject);
    });
  }

  function jsonResponse(res: any, status: number, data: any) {
    res.statusCode = status;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify(data));
  }

  /**
   * Refuse a `:name` the fixed slots own. `_working.json` and the pointer files
   * share the directory with user files, so a save, load or delete addressed to
   * a `_`-prefixed name would reach machine state through the user-file door.
   * `sanitizeFileName` keeps names the user types out of that space; this
   * covers the URL, which nothing sanitises. Returns `true` when it answered.
   */
  function rejectReservedName(res: any, name: string): boolean {
    if (!name.startsWith('_')) return false;
    jsonResponse(res, 400, {
      error: 'Names starting with "_" are reserved',
      code: 'RESERVED_NAME',
    });
    return true;
  }

  /**
   * Single-door colors-and-type normaliser. Runs the per-slice reconciler (palettes
   * today; fonts/shadows/gradients later phases), then strips every variable
   * the typed slices now own from the catch-all `cssVariables` bag.
   *
   * The reconciler is gated by `_imported` per palette — editor-authored
   * files are no-ops, importers opt in. Strip runs unconditionally because
   * the renderer already overlays typed-slice derivations on top of
   * cssVariables; stripped values were dead data.
   *
   * Call from every colors-and-type read door. See
   * temp/manifest-robustness-plan.md §10.
   */
  function normalizeColorsAndType<T extends { cssVariables?: Record<string, string>; editorConfigs?: any } | null | undefined>(
    colorsAndType: T,
  ): T {
    if (!colorsAndType || typeof colorsAndType !== 'object') return colorsAndType;
    const palettes = colorsAndType.editorConfigs ?? {};
    const cssVars = colorsAndType.cssVariables ?? {};
    const { palettes: nextPalettes, consumed } = reconcilePalettesFromCssVars(palettes, cssVars);
    const nextCssVars: Record<string, string> = {};
    for (const [k, v] of Object.entries(cssVars)) {
      if (!consumed.has(k)) nextCssVars[k] = v;
    }
    return { ...colorsAndType, editorConfigs: nextPalettes, cssVariables: nextCssVars };
  }

  const SYSTEM_CASCADES_SSR: Record<string, string> = {
    'system-ui-sans':
      'system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif',
    'system-ui-serif': 'Georgia, "Times New Roman", serif',
    'system-ui-mono': 'ui-monospace, "SF Mono", Menlo, Consolas, monospace',
  };

  function resolveFontStacks(colorsAndTypeData: any): Record<string, string> {
    const stacks = colorsAndTypeData.fontStacks as Array<{ variable: string; slots: any[] }> | undefined;
    const sources = colorsAndTypeData.fontSources as Array<{ id: string; families: Array<{ id: string; cssName: string }> }> | undefined;
    if (!stacks || stacks.length === 0) return {};
    const familyById = new Map<string, string>();
    for (const src of sources ?? []) {
      for (const f of src.families) familyById.set(f.id, f.cssName);
    }
    const out: Record<string, string> = {};
    for (const stack of stacks) {
      const parts: string[] = [];
      for (const slot of stack.slots) {
        if (slot.kind === 'project') {
          const css = familyById.get(slot.familyId);
          if (css) parts.push(css);
        } else if (slot.kind === 'system') {
          const cascade = SYSTEM_CASCADES_SSR[slot.preset];
          if (cascade) parts.push(cascade);
        } else if (slot.kind === 'generic') {
          parts.push(slot.value);
        }
      }
      if (parts.length > 0) out[stack.variable] = parts.join(', ');
    }
    return out;
  }

  /**
   * Render the body of the editor-owned `tokens.generated.css` sidecar from the
   * production theme — the one document that says what shipped, read by value.
   * The developer-authored `tokens.css` is never written — it holds defaults the
   * user is free to hand-edit and stays the single source of truth for
   * primitives. The generated file is imported immediately after `tokens.css`
   * and uses `:root:root` selectors (specificity 0,0,2) so its overrides win
   * over the defaults (0,0,1) and the component-default `:global(:root)`
   * blocks (0,0,1) regardless of CSS chunk ordering.
   *
   * Mirrors the client renderer's overlay order in `editorRenderer.ts`:
   * catch-all cssVariables first, then typed-slice derivations (palette ramps,
   * font stacks) on top. Per-component alias overrides emit only where the
   * production theme carries a config differing from that component's default.
   */
  function renderTokensCss(): { body: string; colorsAndTypeVarCount: number; componentOverrideCount: number } {
    const lines: string[] = [];

    const productionThemeName = themesResource.getProductionName();
    const productionTheme = readTheme(productionThemeName)?.theme ?? null;
    // `readTheme` answers `null` for a file that will not parse, and
    // `normalizeTheme` drops a colors ref that resolves nowhere. Either way the
    // bake below would emit a header alone and report success, replacing the
    // theme the site ships with nothing. A document that is on disk and
    // unreadable is a failure to name, not an empty theme.
    if (themesResource.existingPath(productionThemeName) !== null && !productionTheme?.colorsAndType) {
      const tail = `${path.basename(GENERATED_CSS_PATH)} was left as it was.`;
      throw new Error(
        unreadableThemeReason(productionThemeName) === 'colors-and-type'
          ? `[live-tokens] ${notAThemeError(productionThemeName)} ${tail}`
          : `[live-tokens] Production theme "${productionThemeName}" is unreadable, so ${tail} ` +
            'Repair the theme file or adopt another theme.',
      );
    }

    // Section 1: production colors-and-type overrides (palette ramps, font stacks, custom vars).
    const colorsAndTypeData = productionTheme?.colorsAndType as any;
    let colorsAndTypeVarCount = 0;
    let pageBackground = '';
    if (colorsAndTypeData) {
      const cssVars: Record<string, string> = { ...(colorsAndTypeData.cssVariables || {}) };
      // On-disk JSON is a pre-basis (hex or already-numeric) input; convert
      // to the OKLCH basis at this boundary before deriving, mirroring loadFromFile.
      Object.assign(cssVars, palettesToVars(migratePaletteColorsToOklch(colorsAndTypeData.editorConfigs ?? {})));
      const resolvedFontVars = resolveFontStacks(colorsAndTypeData);
      for (const [name, value] of Object.entries(resolvedFontVars)) {
        cssVars[name] = value;
      }
      pageBackground = cssVars['--page-bg'] ?? '';
      colorsAndTypeVarCount = Object.keys(cssVars).length;
      if (colorsAndTypeVarCount > 0) {
        lines.push(`/* Production theme: ${productionThemeName} */`);
        lines.push(':root:root {');
        for (const [name, value] of Object.entries(cssVars)) {
          lines.push(`  ${name}: ${value};`);
        }
        lines.push('}');
        lines.push('');
      }
    }

    // Section 1b: the theme's own polarity. `--page-bg` is the only thing that
    // says which way a theme leans — no saved theme records it — so the scheme
    // is measured from it here and baked, rather than probed at runtime with a
    // flash of the wrong half. `light-dark()` anywhere on the page answers to
    // this; a section that states its own `data-backdrop` overrides it.
    {
      const polarity = pageBackground ? polarityOfBackground(pageBackground) : null;
      if (polarity) {
        // Zero specificity on purpose: this is the answer at first paint, and a
        // `data-backdrop` stamp — the editor switching themes live, a section
        // stating its own tone — has to outrank it.
        lines.push(`/* Page polarity, from --page-bg */`);
        lines.push(':where(:root) {');
        lines.push(`  color-scheme: ${polarity};`);
        lines.push('}');
        lines.push('');
      }
    }

    // Section 2: component-alias overrides. Every config the production theme
    // carries that differs from the component's default. The per-alias diff
    // exists to keep tokens.generated.css small: a value equal to its default
    // needs no override, since the component's own `:global(:root)` already
    // supplies it and stays the authority for it. A complete theme carries
    // every component (normalizeTheme fills any gap from the local default),
    // so the `!prodCfg` check below is not the old per-component skip; it
    // guards only a component whose default.json cannot be resolved at all,
    // leaving nothing to diff against.
    let componentOverrideCount = 0;
    if (fs.existsSync(COMPONENT_CONFIGS_DIR)) {
      const blocks: string[][] = [];
      for (const sourcePath of listComponentSourcePaths()) {
        const comp = componentNameFromFile(sourcePath);
        const prodCfg = productionTheme?.componentConfigs[comp] as ComponentConfigRead | undefined;
        const defaultCfg = readComponentConfig(comp, 'default');
        if (!prodCfg || !defaultCfg) continue;
        const overrides: [string, AliasDiskValue][] = [];
        const defaultAliases = (defaultCfg.aliases ?? {}) as Record<string, AliasDiskValue>;
        const declared = extractDeclaredValues(extractGlobalRootBody(fs.readFileSync(sourcePath, 'utf-8')));
        for (const [varName, semanticValue] of Object.entries((prodCfg.aliases ?? {}) as Record<string, AliasDiskValue>)) {
          // A key the component no longer declares is orphaned — a
          // removed/renamed token a migration hasn't (or can't) rewrite. It
          // stays in the theme file but never reaches CSS.
          if (!(varName in declared)) continue;
          const isDefault = varName in defaultAliases
            ? aliasValuesEqual(defaultAliases[varName], semanticValue)
            : declared[varName] === aliasValueToCss(semanticValue);
          if (!isDefault) overrides.push([varName, semanticValue]);
        }
        // These have no declared default: the component reads the property at
        // runtime and falls back in code, so a theme that sets one bakes it.
        for (const [varName, value] of Object.entries(prodCfg.config ?? {})) {
          if (CASCADING_COMPONENT_CONFIG_KEYS.has(varName) && typeof value === 'string') {
            overrides.push([varName, value]);
          }
        }
        if (overrides.length === 0) continue;
        const block: string[] = [`  /* ${comp} */`];
        for (const [varName, semanticValue] of overrides) {
          block.push(`  ${varName}: ${aliasValueToCss(semanticValue)};`);
        }
        blocks.push(block);
        componentOverrideCount += overrides.length;
      }
      if (blocks.length > 0) {
        lines.push('/* Component aliases (production configs differing from defaults) */');
        lines.push(':root:root {');
        for (let i = 0; i < blocks.length; i++) {
          if (i > 0) lines.push('');
          lines.push(...blocks[i]);
        }
        lines.push('}');
        lines.push('');
      }
    }

    return { body: lines.join('\n'), colorsAndTypeVarCount, componentOverrideCount };
  }

  const bakeFingerprint = (body: string): string =>
    createHash('sha256').update(body).digest('hex').slice(0, 16);
  const BAKE_FINGERPRINT_LINE = /^\/\* Bake fingerprint: ([0-9a-f]+) \*\/$/m;

  function regenerateTokensCss(): void {
    const { body, colorsAndTypeVarCount, componentOverrideCount } = renderTokensCss();
    const header = [
      '/* Generated by themeFileApi from the production theme. Do not edit. */',
      '/* tokens.css holds developer-authored defaults; this file holds editor overrides. */',
      `/* Bake fingerprint: ${bakeFingerprint(body)} */`,
      '',
    ];
    if (!fs.existsSync(path.dirname(GENERATED_CSS_PATH))) {
      fs.mkdirSync(path.dirname(GENERATED_CSS_PATH), { recursive: true });
    }
    fs.writeFileSync(GENERATED_CSS_PATH, [...header, body].join('\n'));
    console.log(
      `[regenerateTokensCss] Wrote ${path.basename(GENERATED_CSS_PATH)} (${colorsAndTypeVarCount} theme vars, ${componentOverrideCount} component overrides)`,
    );
  }

  /**
   * Whether `tokens.generated.css` holds what a bake of the production theme
   * would write now, which is the question Adopt's enabled state asks. Saving
   * the production theme moves it past the bake, and only the server sees that
   * across a reload. The fingerprint compares renders, so a formatter
   * reflowing the file on commit does not read as drift.
   */
  function bakeIsCurrent(): boolean {
    let baked: string;
    try {
      baked = fs.readFileSync(GENERATED_CSS_PATH, 'utf-8');
    } catch {
      return false;
    }
    const recorded = BAKE_FINGERPRINT_LINE.exec(baked)?.[1];
    try {
      return recorded === bakeFingerprint(renderTokensCss().body);
    } catch {
      // A production theme the bake refuses cannot match any bake; Adopt then
      // surfaces the refusal itself.
      return false;
    }
  }

  /**
   * Regenerate fonts.css from the production theme's embedded fontSources.
   * Called alongside regenerateTokensCss so the production build's static
   * font-loading layer matches what the editor last adopted.
   */
  function syncFontsToCss(colorsAndTypeData: any): void {
    if (!colorsAndTypeData) return;
    const sources = colorsAndTypeData.fontSources as Array<{
      id: string;
      kind: string;
      url?: string;
      cssText?: string;
      label?: string;
      families: Array<{ name: string }>;
    }> | undefined;
    if (!sources) return;

    const lines: string[] = [];
    lines.push('/* Generated from the production colors and type by syncFontsToCss. Do not edit. */');
    lines.push('/* Both fonts.css and fonts/ are in dist/, so relative paths work at runtime. */');
    lines.push('');

    // CSS requires all @import rules to precede other statements, so emit
    // URL-based sources first and font-face rules after, regardless of the
    // order they appear in fontSources.
    const urlSources = sources.filter((s) => s.kind !== 'font-face' && s.url);
    const faceSources = sources.filter((s) => s.kind === 'font-face' && s.cssText);

    for (const source of urlSources) {
      const familyNames = source.families.map((f) => f.name).join(', ');
      const label = source.label ? `${source.label} — ${familyNames}` : familyNames;
      lines.push(`/* ${label} */`);
      lines.push(`@import url('${source.url}');`);
      lines.push('');
    }

    for (const source of faceSources) {
      const familyNames = source.families.map((f) => f.name).join(', ');
      const label = source.label ? `${source.label} — ${familyNames}` : familyNames;
      lines.push(`/* ${label} */`);
      lines.push(source.cssText!);
      lines.push('');
    }

    const content = lines.join('\n');
    if (!fs.existsSync(path.dirname(FONTS_CSS_PATH))) {
      fs.mkdirSync(path.dirname(FONTS_CSS_PATH), { recursive: true });
    }
    fs.writeFileSync(FONTS_CSS_PATH, content);
    console.log(`[syncFontsToCss] Wrote ${sources.length} source(s) into ${path.basename(FONTS_CSS_PATH)}`);
  }

  // ── Component-configs helpers ─────────────────────────────────────────────
  //
  // Each component under `src/system/components/*.svelte` has an independent editor
  // artifact: component-configs/{comp}/{default.json,_working.json}. default.json
  // is regenerated from the component's `:global(:root)` block at dev startup and
  // on HMR, `_working.json` is the unsaved buffer, and any other file is a
  // user-saved preset.

  function componentNameFromFile(filePath: string): string {
    return path.basename(filePath, '.svelte').toLowerCase();
  }

  /**
   * A `.svelte` file is a theme-aware runtime component iff it declares its
   * tokens in a `:global(:root) { ... }` block. Editor companion files
   * (e.g. `Foo.editor.svelte` or `FooEditor.svelte`) and plain utility
   * components don't have that block, so they're skipped. This is the
   * cheapest, most semantic way to distinguish — no filename convention is
   * imposed on the consumer beyond what's already required for theme
   * awareness.
   */
  function isThemeAwareComponent(filePath: string): boolean {
    try {
      const source = fs.readFileSync(filePath, 'utf-8');
      return /:global\(:root\)\s*\{/.test(source);
    } catch {
      return false;
    }
  }

  function listComponentSourcePaths(): string[] {
    const byName = new Map<string, string>();
    // Earlier dirs (consumer) win over later (package) on name collision —
    // see COMPONENTS_SCAN_DIRS ordering.
    for (const dir of COMPONENTS_SCAN_DIRS) {
      if (!fs.existsSync(dir)) continue;
      for (const f of fs.readdirSync(dir)) {
        if (!f.endsWith('.svelte')) continue;
        const full = path.join(dir, f);
        if (!isThemeAwareComponent(full)) continue;
        const name = componentNameFromFile(f);
        if (!byName.has(name)) byName.set(name, full);
      }
    }
    return Array.from(byName.values());
  }

  function listComponentNames(): string[] {
    return listComponentSourcePaths().map(componentNameFromFile);
  }

  /**
   * Boot-time drift guardrail. Components reference Layer-1 primitives through
   * `var(--…)`; when the package's token vocabulary moves ahead of the
   * consumer's developer-authored `tokens.css`, those references resolve to
   * nothing and the editor renders blank/`—` slots. We never auto-write
   * `tokens.css` (that invariant stands), so the fix is to surface the drift
   * loudly and point at `npx live-tokens migrate`.
   */
  function warnOnTokenDrift(log: (msg: string) => void): void {
    let tokensCss = '';
    try {
      tokensCss = fs.readFileSync(CSS_PATH, 'utf-8');
    } catch {
      return; // No tokens.css to validate against — nothing to say.
    }
    let generatedCss = '';
    try {
      generatedCss = fs.readFileSync(GENERATED_CSS_PATH, 'utf-8');
    } catch {
      /* sidecar optional */
    }
    const componentSources = listComponentSourcePaths().map((p) => ({
      name: componentNameFromFile(p),
      source: fs.readFileSync(p, 'utf-8'),
    }));

    const missing = validateTokensCss({ tokensCss, generatedCss, componentSources });
    if (missing.length === 0) return;

    const lines = missing.map(
      (m) => `  ${m.token}  (referenced by ${m.referencedBy.join(', ')})`,
    );
    log(
      `[live-tokens] ${missing.length} token(s) referenced by components are not defined in ` +
        `${path.relative(process.cwd(), CSS_PATH)}:\n${lines.join('\n')}\n` +
        `  These render as blank/empty editor slots. Run \`npx live-tokens migrate\` to reconcile.`,
    );
  }

  /**
   * Opt-in (`autoMigrate`) boot step: apply pending *additive* migrations to the
   * developer-authored `tokens.css` and write it. Additive changes only add new
   * token names, so this stays backward-compatible; breaking migrations are left
   * for `warnOnTokenDrift` to surface and an explicit `live-tokens migrate`. This
   * is the one sanctioned path by which the plugin writes `tokensCssPath`.
   */
  function autoMigrateAdditive(log: (msg: string) => void): void {
    let before = '';
    try {
      before = fs.readFileSync(CSS_PATH, 'utf-8');
    } catch {
      return; // No tokens.css to migrate.
    }
    const { css, applied, changed } = runAdditiveTokensCssMigrations(before);
    if (!changed) return;
    fs.writeFileSync(CSS_PATH, css);
    log(
      `[live-tokens] autoMigrate applied ${applied.length} additive migration(s) to ` +
        `${path.relative(process.cwd(), CSS_PATH)}: ${applied.join(', ')}. Review the diff in git.`,
    );
  }

  /**
   * Regenerate `component-configs/{comp}/default.json` from the component's
   * `:global(:root)` block. Writes only if missing, stale (source mtime >
   * default mtime), or behind the current component-config schema, so a
   * migration retired above every stored `schemaVersion` still reaches this
   * file. Preserves createdAt on regeneration.
   */
  function generateDefaultConfig(comp: string, sourcePath: string): void {
    if (!fs.existsSync(sourcePath)) return;
    const r = componentResource(comp);
    r.ensureDir();
    const defaultPath = r.filePath('default');
    const sourceStat = fs.statSync(sourcePath);
    let createdAt = new Date().toISOString();
    let existingUpdatedAt: string | undefined;
    let existingAliases: Record<string, unknown> | undefined;
    let existingSchemaVersion: number | undefined;
    if (fs.existsSync(defaultPath)) {
      try {
        const existing = JSON.parse(fs.readFileSync(defaultPath, 'utf-8'));
        if (existing.createdAt) createdAt = existing.createdAt;
        if (typeof existing.updatedAt === 'string') existingUpdatedAt = existing.updatedAt;
        if (existing.aliases && typeof existing.aliases === 'object') {
          existingAliases = existing.aliases as Record<string, unknown>;
        }
        if (typeof existing.schemaVersion === 'number') existingSchemaVersion = existing.schemaVersion;
      } catch { /* overwrite */ }
      const defaultStat = fs.statSync(defaultPath);
      if (defaultStat.mtimeMs >= sourceStat.mtimeMs && existingSchemaVersion === CURRENT_COMPONENT_SCHEMA_VERSION) {
        return;
      }
    }
    const now = new Date().toISOString();
    const source = fs.readFileSync(sourcePath, 'utf-8');
    const body = extractGlobalRootBody(source);
    const aliases: Record<string, AliasDiskValue> = extractAliasDeclarations(body);
    const aliasesUnchanged =
      existingAliases !== undefined &&
      JSON.stringify(existingAliases) === JSON.stringify(aliases);
    // `derives from :global(:root)`, which is always current, so the stamp is
    // never migrated here — only ever brought up to date. `updatedAt` still
    // tracks the aliases alone: a schema-stamp-only rewrite is not a content
    // change.
    const schemaStampCurrent = existingSchemaVersion === CURRENT_COMPONENT_SCHEMA_VERSION;
    const defaultConfig = {
      name: 'default',
      component: comp,
      createdAt,
      updatedAt: aliasesUnchanged && existingUpdatedAt ? existingUpdatedAt : now,
      aliases,
      schemaVersion: CURRENT_COMPONENT_SCHEMA_VERSION,
    };
    if (aliasesUnchanged && schemaStampCurrent && existingUpdatedAt) {
      // Bump default.json's mtime so the source > default check stops firing,
      // but leave file bytes (including updatedAt) untouched.
      const t = new Date();
      fs.utimesSync(defaultPath, t, t);
      return;
    }
    fs.writeFileSync(defaultPath, JSON.stringify(defaultConfig, null, 2));
  }

  function ensureComponentConfigsDir(): void {
    if (!fs.existsSync(COMPONENT_CONFIGS_DIR)) {
      fs.mkdirSync(COMPONENT_CONFIGS_DIR, { recursive: true });
    }
    for (const sourcePath of listComponentSourcePaths()) {
      const comp = componentNameFromFile(sourcePath);
      const r = componentResource(comp);
      r.ensureDir();
      generateDefaultConfig(comp, sourcePath);
    }
  }

  /**
   * Pointer files from the pre-working-set model: an `_active`/`_production`
   * pair per layer and per component, where the theme pointers are now the only
   * ones left. Nothing reads them, so a stale one is inert — but their presence
   * is how a tree says it has not been healed yet, which decides both the
   * warning below and whether boot may bake.
   */
  function listLegacyPointers(): string[] {
    const legacy: string[] = [];
    const check = (dir: string) => {
      for (const name of ['_active.json', '_production.json']) {
        const p = path.join(dir, name);
        if (fs.existsSync(p)) legacy.push(path.relative(process.cwd(), p));
      }
    };
    check(COLORS_AND_TYPE_DIR);
    if (fs.existsSync(COMPONENT_CONFIGS_DIR)) {
      for (const entry of fs.readdirSync(COMPONENT_CONFIGS_DIR, { withFileTypes: true })) {
        if (entry.isDirectory()) check(path.join(COMPONENT_CONFIGS_DIR, entry.name));
      }
    }
    return legacy;
  }

  /** Warn, never delete: only `live-tokens migrate` decides what a pointer's
   *  content was worth. */
  function warnOnLegacyPointers(
    legacy: string[],
    bakeHeld: boolean,
    warn: (msg: string) => void,
  ): void {
    if (legacy.length === 0) return;
    warn(
      `[live-tokens] ${legacy.length} legacy pointer file(s) left from the pre-working-set data model, ` +
        `starting with ${legacy[0]}. They are no longer read. Run \`npx live-tokens migrate\` to heal the tree.` +
        (bakeHeld
          ? ` Until then this tree has named no production theme, so ${path.basename(GENERATED_CSS_PATH)} ` +
            'is left exactly as it is rather than rebuilt from the default.'
          : ''),
    );
  }

  /** The pre-0.48 layout is not a state any door here can read: `themes/` holds
   *  colors-and-type files, and a writer aimed at one would overwrite a saved
   *  palette with the package default. Boot stops instead. */
  function warnOnLegacyLayout(evidence: string, warn: (msg: string) => void): void {
    warn(
      `[live-tokens] This project still uses the data layout from 0.47 and earlier: ${evidence}. ` +
        'Since 0.48 the whole-theme theme files live in `themes/` and the colors and type live in ' +
        '`colors-and-type/`. Nothing in the data directory was written, the editor cannot save, and ' +
        `${path.basename(GENERATED_CSS_PATH)} is left exactly as it is. Run ` +
        '`npx live-tokens migrate` to move the directories and heal the tree, then restart the dev server.',
    );
  }

  /** A plain rename, unlike the pre-0.48 layout above: nothing inside changes
   *  shape, and a writer aimed at `sketch-styles/` can never destroy a file
   *  under the retired `sketch-presets/` name. Boot only warns, so the rest of
   *  the tree keeps working while a saved sketchstyle waits to be renamed. */
  function warnOnUnmigratedSketchStyles(warn: (msg: string) => void): void {
    const legacyDir = path.join(dataDirs.dataDir, 'sketch-presets');
    if (!fs.existsSync(legacyDir)) return;
    warn(
      `[live-tokens] Saved sketchstyles still live under the retired ` +
        `${path.basename(legacyDir)}/ directory name. Run \`npx live-tokens migrate\` to rename it ` +
        `to ${path.basename(SKETCH_STYLES_DIR)}/; until then they will not show up in the Sketchstyle view.`,
    );
  }

  // ── Themes helpers ────────────────────────────────────────────────────────

  /** Resolve a v1 theme's refs against the files on disk, package fallback
   *  included. Import passes its own bundle-scoped resolvers instead. */
  const diskThemeResolvers: ThemeResolvers = {
    readColorsAndType: (name) => colorsAndTypeResource.readJson(sanitizeFileName(name)),
    readComponentConfig: (comp, name) => readComponentConfig(comp, sanitizeFileName(name)),
    listComponentNames,
    normalizeColorsAndType: (colorsAndType) => normalizeColorsAndType(colorsAndType as any),
  };

  /** `null` covers "no such theme", "the file is there but won't parse" and
   *  "the file is not a theme at all": one unreadable file must not take the
   *  list door down with it. Doors that answer a single theme tell them apart
   *  via `respondUnreadableTheme`. */
  function readTheme(fileName: string) {
    let raw: unknown;
    try {
      raw = themesResource.readJson(fileName);
    } catch {
      return null;
    }
    if (!raw) return null;
    if (isColorsAndTypeShaped(raw)) return null;
    return normalizeTheme(raw, diskThemeResolvers);
  }

  /** Why `readTheme` answered `null`. Re-reads, so it runs on the error path
   *  alone. */
  function unreadableThemeReason(fileName: string): 'missing' | 'colors-and-type' | 'corrupt' {
    const resolved = themesResource.existingPath(fileName);
    if (resolved === null) return 'missing';
    try {
      if (isColorsAndTypeShaped(JSON.parse(fs.readFileSync(resolved, 'utf-8')))) {
        return 'colors-and-type';
      }
    } catch { /* falls through to corrupt */ }
    return 'corrupt';
  }

  function notAThemeError(fileName: string): string {
    return (
      `"${fileName}" is a colors-and-type file, not a theme. Before 0.48 those lived in ` +
      `themes/; move it to ${path.basename(COLORS_AND_TYPE_DIR)}/ or delete it. To build a ` +
      `theme, use the theme skill "create-theme".`
    );
  }

  function respondUnreadableTheme(res: any, fileName: string, missingError: string): void {
    switch (unreadableThemeReason(fileName)) {
      case 'missing':
        jsonResponse(res, 404, { error: missingError });
        return;
      case 'colors-and-type':
        jsonResponse(res, 422, { error: notAThemeError(fileName), code: 'CORRUPT_THEME' });
        return;
      case 'corrupt':
        jsonResponse(res, 422, {
          error: `Theme file "${fileName}" is not valid JSON`,
          code: 'CORRUPT_THEME',
        });
    }
  }

  function writeTheme(fileName: string, theme: EncapsulatedTheme): void {
    themesResource.ensureDir();
    fs.writeFileSync(themesResource.filePath(fileName), JSON.stringify(theme, null, 2));
  }

  /**
   * Rewrite local pointer-form themes to the encapsulated form. Eager, at
   * boot: from here on colors-and-type files and configs are freely deletable, so a theme
   * that still names them can lose its content between one boot and the next.
   */
  function migrateLocalThemes(warn: (msg: string) => void): void {
    // In the live-tokens repo the local data dir IS the package data dir.
    // Shipped data is regenerated deliberately, never as a boot side effect —
    // `npm test` boots this plugin too.
    if (path.resolve(THEMES_DIR) === path.resolve(packageThemesDir)) return;
    if (!fs.existsSync(THEMES_DIR)) return;
    for (const file of fs.readdirSync(THEMES_DIR)) {
      if (!file.endsWith('.json') || file.startsWith('_')) continue;
      const fileName = file.slice(0, -'.json'.length);
      // `default` is regenerated by ensureDefaultTheme before this runs,
      // so it is already current.
      if (fileName === 'default') continue;
      let raw: unknown;
      try {
        raw = JSON.parse(fs.readFileSync(path.join(THEMES_DIR, file), 'utf-8'));
      } catch {
        continue;
      }
      // Rewriting one would replace the palette it holds with the default.
      if (isColorsAndTypeShaped(raw)) {
        warn(`[live-tokens] ${notAThemeError(fileName)} It is left untouched.`);
        continue;
      }
      const { theme, dropped, migrated } = normalizeTheme(raw, diskThemeResolvers);
      if (!migrated) continue;
      writeTheme(fileName, theme);
      if (dropped.length > 0) {
        warn(
          `[live-tokens] Theme "${fileName}": ${dropped.join(', ')} no longer exists; ` +
            'those slices now use their defaults.',
        );
      }
    }
  }

  /**
   * Materialise the Default theme: the shipped colors and type plus EVERY
   * component's derived default config, by value. It is the written record of
   * the whole default state.
   *
   * Its source of truth is code (the colors-and-type file plus each component's
   * `:global(:root)`), so regenerating it on every boot is safe: deletion
   * outside the file manager heals, and a removed component cannot linger in it
   * the way `stat` did. Writes only on real drift, like `generateDefaultConfig`
   * — a boot that changes nothing leaves bytes and mtime alone.
   */
  function ensureDefaultTheme(warn: (msg: string) => void): void {
    let existing: any = null;
    try {
      existing = JSON.parse(fs.readFileSync(themesResource.filePath('default'), 'utf-8'));
    } catch { /* missing or corrupt — regenerate */ }
    // The one file this function overwrites without asking. On the pre-0.48
    // layout it is the consumer's default palette, and the layout detector is
    // not always the thing that catches that.
    if (isColorsAndTypeShaped(existing)) {
      warn(`[live-tokens] ${notAThemeError('default')} The Default theme was not materialised.`);
      return;
    }

    const colorsAndType = normalizeColorsAndType(colorsAndTypeResource.readJson('default') as any);
    const componentConfigs: Record<string, any> = {};
    for (const comp of listComponentNames()) {
      const cfg = readComponentConfig(comp, 'default');
      // Standalone `default.json` carries its own schema stamp; a
      // theme's is one field for the whole file, so the per-entry
      // stamp is stripped rather than embedded twice.
      if (cfg) {
        const { schemaVersion: _standaloneStamp, ...rest } = cfg as Record<string, unknown>;
        componentConfigs[comp] = rest;
      }
    }

    const contentUnchanged =
      JSON.stringify(existing?.colorsAndType) === JSON.stringify(colorsAndType) &&
      JSON.stringify(existing?.componentConfigs) === JSON.stringify(componentConfigs);
    if (
      existing?.schemaVersion === THEME_SCHEMA_VERSION &&
      existing?.componentSchemaVersion === CURRENT_COMPONENT_SCHEMA_VERSION &&
      contentUnchanged
    ) {
      return;
    }

    const now = new Date().toISOString();
    writeTheme('default', {
      name: 'Motion Proto',
      createdAt: typeof existing?.createdAt === 'string' ? existing.createdAt : now,
      // A stamp-only rewrite (componentSchemaVersion catching up) is not a
      // content change, so it doesn't bump this the way a real edit would.
      updatedAt: contentUnchanged && typeof existing?.updatedAt === 'string' ? existing.updatedAt : now,
      schemaVersion: THEME_SCHEMA_VERSION,
      colorsAndType,
      componentConfigs,
      componentSchemaVersion: CURRENT_COMPONENT_SCHEMA_VERSION,
    });
  }

  /** `productionPointerHeld` says the tree has not named a production theme and
   *  must not be told it runs the default — see the guard below. */
  function ensureThemesDir(warn: (msg: string) => void): { productionPointerHeld: boolean } {
    themesResource.ensureDir();
    // Runs before the migration and in every project, this repo included: the
    // Default set is derived, so regenerating shipped data here is the point
    // rather than a side effect.
    ensureDefaultTheme(warn);
    migrateLocalThemes(warn);

    // A tree still carrying the pre-working-set per-layer pointers has never
    // chosen a production theme; `live-tokens migrate` derives it from what
    // those pointers resolve to. Writing `default` here would let the boot bake
    // replace the theme the consumer ships before they can run the heal, so the
    // pointer waits. Reads resolve a missing pointer to `default` anyway.
    const productionPointerHeld =
      !fs.existsSync(themesResource.productionPath) && listLegacyPointers().length > 0;
    if (productionPointerHeld) {
      if (!fs.existsSync(themesResource.activePath)) themesResource.setActiveName('default');
    } else {
      themesResource.ensureMeta();
    }

    // Normalize: a pointer naming a theme that resolves neither locally nor in
    // the package falls back to default, which always exists by here.
    if (themesResource.existingPath(themesResource.getActiveName()) === null) {
      themesResource.setActiveName('default');
    }
    if (themesResource.existingPath(themesResource.getProductionName()) === null) {
      themesResource.setProductionName('default');
    }
    return { productionPointerHeld };
  }

  /** The open document. `null` only when its file is missing or corrupt; boot
   *  heals a dangling pointer, so that means someone deleted it mid-session. */
  function activeTheme(): EncapsulatedTheme | null {
    return readTheme(themesResource.getActiveName())?.theme ?? null;
  }

  /** `ColorsAndTypeSource` (imported above) is the door's own client-facing
   *  type, used here rather than redeclared, so the two cannot drift apart. */
  function resolveLiveColorsAndType(
    theme: EncapsulatedTheme | null,
  ): { data: any; source: ColorsAndTypeSource } | null {
    const working = colorsAndTypeResource.readWorking();
    if (working !== null) return { data: normalizeColorsAndType(working as any), source: 'working' };
    if (theme?.colorsAndType) return { data: theme.colorsAndType, source: 'theme' };
    const shipped = colorsAndTypeResource.readJson('default');
    if (!shipped) return null;
    return { data: normalizeColorsAndType(shipped as any), source: 'default' };
  }

  /**
   * Where a live component config came from. Every theme carries every
   * component by value (`normalizeTheme`'s fill), so there is no third,
   * shipped-default source left to report: a defaulted entry is what the
   * open document resolves to. `working` is genuine divergence from it —
   * applying a theme clears every buffer, saving removes any buffer whose
   * content the theme now supplies.
   */
  type ComponentLiveSource = 'working' | 'theme';

  /** One `themeFileApi(opts)` call builds this whole closure per plugin
   *  instance (once per dev-server boot, once per test's `boot()`), and every
   *  request handler below shares it — so a component logged once here stays
   *  logged for the life of that instance, across every later request, rather
   *  than warning again on each one. */
  const loggedMissingThemeEntries = new Set<string>();

  /** The saved layer below a working buffer: the theme's embedded copy, or
   *  the shipped default when the theme has none (an install whose theme
   *  predates a component, or a stale/deleted-theme pointer — completeness
   *  cannot fill a document that isn't there). Shared by the live and saved
   *  resolvers below so both fall back, and warn, the same way. */
  function resolveComponentConfigOrDefault(
    comp: string,
    theme: EncapsulatedTheme | null,
  ): ComponentConfigRead | null {
    const embedded = theme?.componentConfigs[comp];
    // The theme's one stamp covers its entries, so each leaves here carrying it.
    // Without it a client reads the entry as version 0 and replays every migration.
    if (embedded) {
      return { ...embedded, component: comp, schemaVersion: CURRENT_COMPONENT_SCHEMA_VERSION } as ComponentConfigRead;
    }
    if (!loggedMissingThemeEntries.has(comp)) {
      loggedMissingThemeEntries.add(comp);
      console.warn(
        `[live-tokens] "${comp}" has no entry in the open theme; resolving from its shipped default.`,
      );
    }
    return readComponentConfig(comp, 'default');
  }

  function resolveLiveComponentConfig(
    comp: string,
    theme: EncapsulatedTheme | null,
  ): { data: ComponentConfigRead; source: ComponentLiveSource } | null {
    const working = componentResource(comp).readWorking();
    if (working !== null) {
      return { data: currentComponentConfig(comp, working) as ComponentConfigRead, source: 'working' };
    }
    const cfg = resolveComponentConfigOrDefault(comp, theme);
    if (!cfg) return null;
    return { data: cfg, source: 'theme' };
  }

  /** The saved layer below a working buffer. Kept separate from the live
   * resolvers so buffer writes can decide whether they are a real delta. */
  function resolveSavedColorsAndType(theme: EncapsulatedTheme | null): any | null {
    if (theme?.colorsAndType) return theme.colorsAndType;
    const shipped = colorsAndTypeResource.readJson('default');
    return shipped ? normalizeColorsAndType(shipped as any) : null;
  }

  function resolveSavedComponentConfig(
    comp: string,
    theme: EncapsulatedTheme | null,
  ): ComponentConfigRead | null {
    return resolveComponentConfigOrDefault(comp, theme);
  }

  function sameJsonValue(a: unknown, b: unknown): boolean {
    if (a === null || b === null) return a === b;
    if (typeof a !== typeof b) return false;
    if (typeof a !== 'object') return a === b;
    if (Array.isArray(a) || Array.isArray(b)) {
      return Array.isArray(a) && Array.isArray(b) &&
        a.length === b.length && a.every((value, i) => sameJsonValue(value, b[i]));
    }
    const aRecord = a as Record<string, unknown>;
    const bRecord = b as Record<string, unknown>;
    const aKeys = Object.keys(aRecord).sort();
    const bKeys = Object.keys(bRecord).sort();
    return aKeys.length === bKeys.length &&
      aKeys.every((key, i) => key === bKeys[i] && sameJsonValue(aRecord[key], bRecord[key]));
  }

  /** Saving makes matching buffers redundant: the active theme is now their
   * durable source, so only genuine unsaved divergence remains on disk. */
  function pruneMatchingWorking(theme: EncapsulatedTheme | null): void {
    const colorsWorking = colorsAndTypeResource.readWorking();
    const savedColors = resolveSavedColorsAndType(theme);
    if (
      colorsWorking !== null && savedColors !== null &&
      sameJsonValue(normalizeColorsAndType(colorsWorking as any), savedColors)
    ) {
      colorsAndTypeResource.clearWorking();
    }
    for (const comp of listComponentNames()) {
      const r = componentResource(comp);
      const working = r.readWorking();
      if (
        working !== null &&
        sameJsonValue(currentComponentConfig(comp, working), resolveSavedComponentConfig(comp, theme))
      ) {
        r.clearWorking();
      }
    }
  }

  function clearAllWorking(): void {
    colorsAndTypeResource.clearWorking();
    if (!fs.existsSync(COMPONENT_CONFIGS_DIR)) return;
    for (const entry of fs.readdirSync(COMPONENT_CONFIGS_DIR, { withFileTypes: true })) {
      if (entry.isDirectory()) componentResource(entry.name).clearWorking();
    }
  }

  interface ComponentConfigRead {
    name?: string;
    component?: string;
    createdAt?: string;
    updatedAt?: string;
    aliases?: Record<string, AliasDiskValue>;
    config?: Record<string, unknown>;
    schemaVersion?: number;
  }

  function aliasValueToCss(v: AliasDiskValue): string {
    if (typeof v === 'string') return v.startsWith('--') ? `var(${v})` : v;
    return formatGradientValue(v.value);
  }

  function aliasValuesEqual(a: AliasDiskValue | undefined, b: AliasDiskValue | undefined): boolean {
    if (a === undefined || b === undefined) return a === b;
    if (typeof a === 'string' && typeof b === 'string') return a === b;
    if (typeof a !== typeof b) return false;
    return JSON.stringify(a) === JSON.stringify(b);
  }

  function readComponentConfig(comp: string, name: string): ComponentConfigRead | null {
    try {
      return componentResource(comp).readJson(name) as ComponentConfigRead | null;
    } catch {
      return null;
    }
  }

  // Build parameterized routes/regexes from API_BASE.
  // Escape regex metacharacters so custom apiBase values still work.
  const escapedBase = API_BASE.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const COLORS_AND_TYPE_ROUTE = `${API_BASE}/colors-and-type`;
  const COLORS_AND_TYPE_ACTIVE_ROUTE = `${API_BASE}/colors-and-type/active`;
  const COLORS_AND_TYPE_PRODUCTION_ROUTE = `${API_BASE}/colors-and-type/production`;
  const COLORS_AND_TYPE_WORKING_ROUTE = `${API_BASE}/colors-and-type/working`;
  const COMPONENT_CONFIGS_ROUTE = `${API_BASE}/component-configs`;
  const THEMES_ROUTE = `${API_BASE}/themes`;
  const THEMES_ACTIVE_ROUTE = `${API_BASE}/themes/active`;
  const THEMES_PRODUCTION_ROUTE = `${API_BASE}/themes/production`;
  const COLORS_AND_TYPE_BY_NAME_REGEX = new RegExp(`^${escapedBase}/colors-and-type/([a-z0-9\\-_]+)$`);
  const COMP_LIST_REGEX = new RegExp(`^${escapedBase}/component-configs/([a-z0-9\\-_]+)$`);
  const COMP_ACTIVE_REGEX = new RegExp(`^${escapedBase}/component-configs/([a-z0-9\\-_]+)/active$`);
  const COMP_PRODUCTION_REGEX = new RegExp(`^${escapedBase}/component-configs/([a-z0-9\\-_]+)/production$`);
  const COMP_WORKING_REGEX = new RegExp(`^${escapedBase}/component-configs/([a-z0-9\\-_]+)/working$`);
  const COMP_BY_NAME_REGEX = new RegExp(`^${escapedBase}/component-configs/([a-z0-9\\-_]+)/([a-z0-9\\-_]+)$`);
  const THEME_APPLY_REGEX = new RegExp(`^${escapedBase}/themes/([a-z0-9\\-_]+)/apply$`);
  const THEME_EXPORT_REGEX = new RegExp(`^${escapedBase}/themes/([a-z0-9\\-_]+)/export$`);
  const THEME_IMPORT_ROUTE = `${API_BASE}/themes/import`;
  const THEME_BY_NAME_REGEX = new RegExp(`^${escapedBase}/themes/([a-z0-9\\-_]+)$`);
  const SKETCH_STYLES_ROUTE = `${API_BASE}/sketch-styles`;
  const SKETCH_STYLE_BY_NAME_REGEX = new RegExp(`^${escapedBase}/sketch-styles/([a-z0-9\\-_]+)$`);
  // The adopt door: publishes the open theme. Production is one named theme,
  // so there is nothing per-layer to promote and nothing to name in the body.
  const PRODUCTION_ROUTE = `${API_BASE}/production`;
  const EVENTS_ROUTE = `${API_BASE}/events`;
  const A11Y_RUN_ROUTE = `${API_BASE}/a11y/run`;
  const A11Y_REPORT_ROUTE = `${API_BASE}/a11y/report`;
  const A11Y_CONFIRMED_ROUTE = `${API_BASE}/a11y/confirmed`;

  // ── Route handlers ────────────────────────────────────────────────────────
  // Each handler can throw — the route-table dispatcher centralises the 500
  // catch. Order in the routes table matters: the active/production patterns
  // MUST appear before the catch-all `:name` patterns (the table replaces
  // the previous "warning comment" with explicit ordering).

  // ── /api/colors-and-type ─────────────────────────────────────────────────

  async function handleListColorsAndType(_ctx: any) {
    const files = colorsAndTypeResource.listNames().map((fileName) => {
      const data = colorsAndTypeResource.readJson(fileName) as any;
      return {
        name: data?.name || fileName,
        fileName,
        updatedAt: data?.updatedAt || '',
        // Package-owned rows are the shipped presets and the default. The Load
        // window offers those as whole themes, so it lists only the rows a
        // local file backs — including a local copy of a shipped name, which
        // holds whatever the user did to it.
        isPackage: colorsAndTypeResource.isPackageFile(fileName),
      };
    });
    jsonResponse(_ctx.res, 200, { files });
  }

  /** The live colors and type: buffer, else the open theme's copy, else the
   *  shipped default. `_fileName` names the open theme — the document the
   *  payload belongs to — and `_source` says which of the three it came from. */
  async function handleGetActiveColorsAndType({ res }: any) {
    const resolved = resolveLiveColorsAndType(activeTheme());
    if (!resolved) {
      jsonResponse(res, 404, { error: 'Active colors and type not found' });
      return;
    }
    jsonResponse(res, 200, {
      ...resolved.data,
      _fileName: themesResource.getActiveName(),
      _source: resolved.source,
    });
  }

  // ── /api/colors-and-type/working ─────────────────────────────────────────
  // The unsaved buffer, one reserved slot per layer. Absence means "the open
  // theme's saved state, unedited", so GET answers 404 instead of inventing a
  // payload and DELETE is how the client drops back to saved.

  /** The buffer holds one JSON object; anything else is refused with 400.
   *  A stored scalar would make `readWorking`'s `null` ambiguous between
   *  "empty slot" and "stored falsy value". Answers `null` once it has replied. */
  async function readBufferBody(req: any, res: any): Promise<Record<string, unknown> | null> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(await readBody(req));
    } catch {
      parsed = undefined;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      jsonResponse(res, 400, { error: 'Body must be a JSON object', code: 'INVALID_BODY' });
      return null;
    }
    return parsed as Record<string, unknown>;
  }

  async function handleGetWorkingColorsAndType({ res }: any) {
    const raw = colorsAndTypeResource.readWorking();
    if (raw === null) {
      jsonResponse(res, 404, { error: 'No working colors and type' });
      return;
    }
    jsonResponse(res, 200, normalizeColorsAndType(raw as any));
  }

  async function handleSetWorkingColorsAndType({ req, res }: any) {
    const body = await readBufferBody(req, res);
    if (!body) return;
    const normalized = normalizeColorsAndType(body as any);
    const saved = resolveSavedColorsAndType(activeTheme());
    if (saved !== null && sameJsonValue(normalized, saved)) colorsAndTypeResource.clearWorking();
    else colorsAndTypeResource.writeWorking(body);
    jsonResponse(res, 200, { ok: true });
  }

  async function handleClearWorkingColorsAndType({ res }: any) {
    colorsAndTypeResource.clearWorking();
    jsonResponse(res, 200, { ok: true });
  }

  async function handleColorsAndTypeByName({ params, req, res }: any) {
    const [fileName] = params;
    if (rejectReservedName(res, fileName)) return;
    const filePath = colorsAndTypeResource.filePath(fileName);

    if (req.method === 'GET') {
      const raw = colorsAndTypeResource.readJson(fileName);
      if (!raw) {
        jsonResponse(res, 404, { error: 'Not found' });
        return;
      }
      const data = normalizeColorsAndType(raw as any);
      data._fileName = fileName;
      jsonResponse(res, 200, data);
      return;
    }

    if (req.method === 'PUT') {
      // `default` is live from the package and immutable, symmetric with
      // component-config and theme PUT. Without this guard a client could
      // write colors-and-type/default.json locally and fork the default the
      // live-from-package model treats as read-only. The editor's save flow
      // already redirects a Save on the active default into Save As, so no
      // legitimate client PUTs this path.
      if (fileName === 'default') {
        jsonResponse(res, 403, { error: 'Cannot overwrite the default colors and type (live from package)' });
        return;
      }
      const body = JSON.parse(await readBody(req));
      body.updatedAt = new Date().toISOString();
      // Preserve createdAt from existing file
      if (fs.existsSync(filePath)) {
        try {
          const existing = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
          if (existing.createdAt) body.createdAt = existing.createdAt;
        } catch { /* use body value or set below */ }
      }
      if (!body.createdAt) body.createdAt = body.updatedAt;
      fs.writeFileSync(filePath, JSON.stringify(body, null, 2));
      jsonResponse(res, 200, { ok: true, fileName });
      return;
    }

    if (req.method === 'DELETE') {
      if (fileName === 'default') {
        jsonResponse(res, 403, { error: 'Cannot delete the default colors and type' });
        return;
      }
      if (fs.existsSync(filePath)) {
        // A named file is a preset: nothing live points at it, so deleting it
        // cannot strand the running theme. Deleting a local file that shadows a
        // shipped preset restores the package version.
        fs.unlinkSync(filePath);
      } else if (colorsAndTypeResource.existingPath(fileName)) {
        // No local copy — only the package ships this file. Without this
        // guard the delete would report ok while it stays listed.
        jsonResponse(res, 403, {
          error: 'Cannot delete colors and type shipped with the package. Saving it creates a local copy; deleting that copy restores the shipped version.',
          code: 'PACKAGE_COLORS_AND_TYPE',
        });
        return;
      }
      jsonResponse(res, 200, { ok: true });
      return;
    }
  }

  // ── /api/component-configs ───────────────────────────────────────────────

  async function handleListComponents({ res }: any) {
    // Presence, not a parse: one corrupt buffer must not take the listing
    // down, and the door only has to say which layer each component's live
    // config comes from.
    const components = listComponentNames().map((comp) => ({
      name: comp,
      source: componentResource(comp).hasWorking() ? 'working' : 'theme',
    }));
    jsonResponse(res, 200, { components });
  }

  /** A component the running install does not have. Refusing it keeps a typo'd
   *  URL from creating a config directory for a component that will never
   *  exist. */
  function rejectUnknownComponent(res: any, comp: string): boolean {
    if (listComponentNames().includes(comp)) return false;
    jsonResponse(res, 404, { error: `Unknown component "${comp}"`, code: 'UNKNOWN_COMPONENT' });
    return true;
  }

  async function handleGetComponentActive({ params, res }: any) {
    const [comp] = params;
    // Before resolving, so a typo'd name 404s instead of warning about a
    // missing theme entry and interning itself in the log-once set.
    if (rejectUnknownComponent(res, comp)) return;
    const resolved = resolveLiveComponentConfig(comp, activeTheme());
    if (!resolved) {
      jsonResponse(res, 404, { error: 'Active config not found' });
      return;
    }
    jsonResponse(res, 200, {
      ...resolved.data,
      _fileName: themesResource.getActiveName(),
      _source: resolved.source,
    });
  }

  async function handleGetComponentWorking({ params, res }: any) {
    const [comp] = params;
    const raw = componentResource(comp).readWorking();
    if (raw === null) {
      jsonResponse(res, 404, { error: 'No working config' });
      return;
    }
    jsonResponse(res, 200, raw);
  }

  async function handleSetComponentWorking({ params, req, res }: any) {
    const [comp] = params;
    if (rejectUnknownComponent(res, comp)) return;
    const body = await readBufferBody(req, res);
    if (!body) return;
    const r = componentResource(comp);
    const saved = resolveSavedComponentConfig(comp, activeTheme());
    if (sameJsonValue(currentComponentConfig(comp, body), saved)) r.clearWorking();
    else r.writeWorking(body);
    jsonResponse(res, 200, { ok: true });
  }

  async function handleClearComponentWorking({ params, res }: any) {
    const [comp] = params;
    componentResource(comp).clearWorking();
    jsonResponse(res, 200, { ok: true });
  }

  async function handleComponentConfigByName({ params, req, res }: any) {
    const [comp, name] = params;
    if (rejectReservedName(res, name)) return;
    const r = componentResource(comp);
    const configPath = r.filePath(name);

    if (req.method === 'GET') {
      const raw = r.readJson(name);
      if (!raw) {
        jsonResponse(res, 404, { error: 'Not found' });
        return;
      }
      const data = raw as any;
      data._fileName = name;
      jsonResponse(res, 200, data);
      return;
    }

    if (req.method === 'PUT') {
      if (name === 'default') {
        jsonResponse(res, 403, { error: 'Cannot modify default config (regenerated from source)' });
        return;
      }
      const body = JSON.parse(await readBody(req));
      body.component = comp;
      body.name = body.name || name;
      body.updatedAt = new Date().toISOString();
      if (fs.existsSync(configPath)) {
        try {
          const existing = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
          if (existing.createdAt) body.createdAt = existing.createdAt;
        } catch { /* use body value or set below */ }
      }
      if (!body.createdAt) body.createdAt = body.updatedAt;
      r.ensureDir();
      fs.writeFileSync(configPath, JSON.stringify(body, null, 2));
      jsonResponse(res, 200, { ok: true, fileName: name });
      return;
    }

    if (req.method === 'DELETE') {
      if (name === 'default') {
        jsonResponse(res, 403, { error: 'Cannot delete default config' });
        return;
      }
      // A named config is a preset; the live state lives in `_working.json` and
      // the saved state in the theme, so nothing has to heal here.
      if (fs.existsSync(configPath)) fs.unlinkSync(configPath);
      jsonResponse(res, 200, { ok: true });
      return;
    }
  }

  async function handleListComponentConfigs({ params, res }: any) {
    const [comp] = params;
    const r = componentResource(comp);
    // Local dir is authoritative for "is this a real component" — it's derived
    // on boot by ensureComponentConfigsDir; the package ships no component JSON.
    if (!fs.existsSync(r.dir)) {
      jsonResponse(res, 404, { error: 'Component not found' });
      return;
    }
    const files = r.listNames().map((fileName) => {
      const data = r.readJson(fileName) as any;
      return {
        name: data?.name || fileName,
        fileName,
        updatedAt: data?.updatedAt || '',
        isPackage: sketchStylesResource.isPackageFile(fileName),
      };
    });
    jsonResponse(res, 200, { component: comp, files });
  }

  // ── /api/themes ──────────────────────────────────────────────────────────

  async function handleListThemes({ res }: any) {
    const activeFile = themesResource.getActiveName();
    const productionFile = themesResource.getProductionName();
    const files = [];
    for (const fileName of themesResource.listNames()) {
      const read = readTheme(fileName);
      if (!read) {
        console.warn(
          unreadableThemeReason(fileName) === 'colors-and-type'
            ? `[live-tokens] ${notAThemeError(fileName)} It is left out of the theme list.`
            : `[live-tokens] Theme "${fileName}" is unreadable and was left out of the list.`,
        );
        continue;
      }
      files.push({
        name: read.theme.name,
        fileName,
        updatedAt: read.theme.updatedAt,
        isActive: fileName === activeFile,
        isProduction: fileName === productionFile,
        isProtected: fileName === 'default',
      });
    }
    jsonResponse(res, 200, { files, activeFile, productionFile });
  }

  /** What the built site ships. Served whole, symmetric with `/themes/active`,
   *  so the client can compare live state against production by content.
   *  `_baked` says whether the generated CSS still holds this theme as saved. */
  async function handleGetProductionTheme({ res }: any) {
    const fileName = themesResource.getProductionName();
    const read = readTheme(fileName);
    if (!read) {
      respondUnreadableTheme(res, fileName, 'Production theme not found');
      return;
    }
    jsonResponse(res, 200, { ...read.theme, _fileName: fileName, _baked: bakeIsCurrent() });
  }

  async function handleGetActiveTheme({ res }: any) {
    const activeFile = themesResource.getActiveName();
    const read = readTheme(activeFile);
    if (!read) {
      respondUnreadableTheme(res, activeFile, 'Active theme not found');
      return;
    }
    jsonResponse(res, 200, { ...read.theme, _fileName: activeFile });
  }

  async function handleSetActiveTheme({ req, res }: any) {
    const body = JSON.parse(await readBody(req));
    const fileName = sanitizeFileName(body.name || 'default');
    if (themesResource.existingPath(fileName) === null) {
      jsonResponse(res, 404, { error: 'Theme not found' });
      return;
    }
    themesResource.setActiveName(fileName);
    pruneMatchingWorking(readTheme(fileName)?.theme ?? null);
    jsonResponse(res, 200, { ok: true, activeFile: fileName });
  }

  async function handleThemeByName({ params, req, res }: any) {
    const [fileName] = params;
    if (rejectReservedName(res, fileName)) return;
    const filePath = themesResource.filePath(fileName);

    if (req.method === 'GET') {
      const read = readTheme(fileName);
      if (!read) {
        respondUnreadableTheme(res, fileName, 'Not found');
        return;
      }
      jsonResponse(res, 200, { ...read.theme, _fileName: fileName });
      return;
    }

    if (req.method === 'PUT') {
      if (fileName === 'default') {
        jsonResponse(res, 403, { error: 'Cannot overwrite the default theme' });
        return;
      }
      const body = JSON.parse(await readBody(req));
      // Normalize the incoming body too, so what lands on disk is encapsulated
      // whatever form the client sent.
      const { theme } = normalizeTheme(body, diskThemeResolvers);
      theme.updatedAt = new Date().toISOString();
      if (fs.existsSync(filePath)) {
        try {
          const existing = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
          if (existing.createdAt) theme.createdAt = existing.createdAt;
        } catch { /* keep the body's value */ }
      }
      writeTheme(fileName, theme);
      if (themesResource.getActiveName() === fileName) pruneMatchingWorking(theme);
      jsonResponse(res, 200, { ok: true, fileName });
      return;
    }

    if (req.method === 'DELETE') {
      if (fileName === 'default') {
        jsonResponse(res, 403, { error: 'Cannot delete the default theme' });
        return;
      }
      if (fileName === themesResource.getProductionName()) {
        // The production theme is what the built site ships; deleting it would
        // leave `tokens.generated.css` describing a document nobody can read.
        jsonResponse(res, 403, {
          error: 'Cannot delete the theme that is in production. Adopt another theme first.',
          code: 'PRODUCTION_THEME',
        });
        return;
      }
      if (fs.existsSync(filePath)) {
        const deletingActive = themesResource.getActiveName() === fileName;
        const liveColors = deletingActive ? resolveLiveColorsAndType(activeTheme()) : null;
        const liveComponents: Record<string, ComponentConfigRead> = {};
        if (deletingActive) {
          for (const comp of listComponentNames()) {
            const resolved = resolveLiveComponentConfig(comp, activeTheme());
            if (resolved) liveComponents[comp] = resolved.data;
          }
        }
        fs.unlinkSync(filePath);
        a11yRuns.forget(fileName);
        // A package theme with the same name takes over; a local-only name
        // heals to Default. Convert the former live state into deltas from that
        // replacement so deleting the open document never changes the page.
        if (
          themesResource.existingPath(fileName) === null &&
          deletingActive
        ) {
          themesResource.setActiveName('default');
        }
        if (deletingActive) {
          const replacement = activeTheme();
          const savedColors = resolveSavedColorsAndType(replacement);
          if (liveColors && !sameJsonValue(liveColors.data, savedColors)) {
            colorsAndTypeResource.writeWorking(liveColors.data);
          } else {
            colorsAndTypeResource.clearWorking();
          }
          for (const comp of listComponentNames()) {
            const r = componentResource(comp);
            const live = liveComponents[comp] ?? null;
            const saved = resolveSavedComponentConfig(comp, replacement);
            if (live !== null && !sameJsonValue(live, saved)) r.writeWorking({ ...live });
            else r.clearWorking();
          }
        }
      } else if (themesResource.existingPath(fileName)) {
        // No local copy — only the package ships this theme. Without this
        // guard the delete would report ok while the theme stays listed.
        jsonResponse(res, 403, {
          error: 'Cannot delete a theme shipped with the package. Saving it creates a local copy; deleting that copy restores the shipped version.',
          code: 'PACKAGE_THEME',
        });
        return;
      }
      jsonResponse(res, 200, { ok: true });
      return;
    }
  }

  /**
   * Apply a theme: open it. Existing working deltas are cleared,
   * `themes/_active.json` names it, and the resolved state comes back in
   * one payload; the client hydrates that payload directly into its editor
   * store and host-page CSS variables.
   *
   * Nothing else moves. Production is a theme of its own, so trying a theme
   * cannot rewrite what the site ships, and no named file is written, so
   * sampling themes cannot litter the tree. Live reads fall through the empty
   * working slots to the active theme and then to component defaults.
   */
  async function handleApplyTheme({ params, res }: any) {
    const [fileName] = params;
    if (rejectReservedName(res, fileName)) return;
    const read = readTheme(fileName);
    if (!read) {
      respondUnreadableTheme(res, fileName, 'Theme not found');
      return;
    }
    const { theme, filled } = read;
    if (!theme.colorsAndType) {
      jsonResponse(res, 422, {
        error: 'This theme carries no colors and type. Build one with the theme skill "create-theme".',
      });
      return;
    }
    clearAllWorking();
    themesResource.setActiveName(fileName);

    // Data for components this install doesn't have is inert, but silence here
    // is what let a removed component sit in the default theme unnoticed.
    const knownComponents = listComponentNames();
    const skippedComponents = Object.keys(theme.componentConfigs).filter(
      (comp) => !knownComponents.includes(comp),
    );

    jsonResponse(res, 200, {
      ok: true,
      ...resolveLiveState(theme, fileName),
      skippedComponents,
      filled,
    });
  }

  /**
   * The whole live state as one payload: the open theme plus every layer
   * resolved through the same doors a GET would use, so the payload and a
   * follow-up read can never disagree. Apply answers with it, and the event
   * stream sends it after an outside write.
   */
  function resolveLiveState(theme: EncapsulatedTheme, fileName: string) {
    const componentConfigs: Record<string, any> = {};
    for (const comp of listComponentNames()) {
      const resolved = resolveLiveComponentConfig(comp, theme);
      if (resolved) componentConfigs[comp] = { ...resolved.data, _fileName: fileName, _source: resolved.source };
    }
    const colorsAndType = resolveLiveColorsAndType(theme);
    return {
      fileName,
      theme: { ...theme, _fileName: fileName },
      colorsAndType: colorsAndType && { ...colorsAndType.data, _fileName: fileName, _source: colorsAndType.source },
      componentConfigs,
    };
  }

  /**
   * Server-sent events: one `live-state` frame per outside change to a buffer
   * or the active pointer. The editor hydrates from it the way it does from
   * an Apply, so a CLI run shows up in an open tab without a reload, and a
   * Save afterwards writes what is on screen.
   */
  async function handleEvents({ req, res }: any) {
    res.statusCode = 200;
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.write(': connected\n\n');
    const unsubscribe = liveWatch.subscribe(() => {
      const activeFile = themesResource.getActiveName();
      const read = readTheme(activeFile);
      if (!read) return;
      const state = resolveLiveState(read.theme, activeFile);
      res.write(`event: live-state\ndata: ${JSON.stringify(state)}\n\n`);
    });
    eventClients.add(res);
    req.on('close', () => {
      unsubscribe();
      eventClients.delete(res);
    });
  }

  const eventClients = new Set<any>();
  const a11yRuns = a11yRunServer({
    root: process.cwd(),
    reportsDir: A11Y_REPORTS_DIR,
    openTheme: () => themesResource.getActiveName(),
    runCli: spawnCli(PACKAGE_CLI_PATH),
    broadcast: (report) => {
      const frame = `event: ${A11Y_EVENT}\ndata: ${JSON.stringify(report)}\n\n`;
      for (const client of eventClients) client.write(frame);
    },
  });

  async function handleStartA11yRun({ req, res }: any) {
    let body: unknown;
    try {
      body = JSON.parse(await readBody(req));
    } catch {
      body = undefined;
    }
    const answer = a11yRuns.start(body);
    jsonResponse(res, answer.status, answer.body);
  }

  async function handleConfirmA11yReview({ req, res }: any) {
    let body: unknown;
    try {
      body = JSON.parse(await readBody(req));
    } catch {
      body = undefined;
    }
    const answer = a11yRuns.confirm(body);
    jsonResponse(res, answer.status, answer.body);
  }

  async function handleGetA11yReport({ res }: any) {
    const answer = a11yRuns.report();
    jsonResponse(res, answer.status, answer.body);
  }

  /**
   * Export a theme for sharing: the theme already carries its colors and
   * type and its configs, so the bundle is the envelope plus provenance. Served with a
   * `Content-Disposition` attachment header so browsers save rather than
   * display. `liveTokensVersion` lets the UI warn on compatibility drift in a
   * future iteration.
   */
  async function handleExportTheme({ params, res }: any) {
    const [fileName] = params;
    if (rejectReservedName(res, fileName)) return;
    const read = readTheme(fileName);
    if (!read) {
      respondUnreadableTheme(res, fileName, 'Theme not found');
      return;
    }

    const bundle = {
      kind: 'theme-bundle' as const,
      schemaVersion: THEME_SCHEMA_VERSION,
      liveTokensVersion: PKG_VERSION,
      exportedAt: new Date().toISOString(),
      manifest: read.theme,
    };

    res.statusCode = 200;
    res.setHeader('Content-Type', 'application/json');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="${fileName}.bundle.json"`,
    );
    res.end(JSON.stringify(bundle, null, 2));
  }

  /**
   * Bind `nextAvailableName` (pure, in `./files/nameAllocator`) to a resource's
   * existence predicate: sanitise the base and walk suffixes until one is free.
   * Used by the import handler on name collision. Callers pass a package-aware
   * predicate (`existingPath(n) !== null`) so an imported file named `default`
   * is renamed (`default-2`) rather than written locally, where it would shadow
   * the read-only package default.
   */
  function nextAvailableName(
    exists: (name: string) => boolean,
    baseName: string,
  ): string {
    return allocNextAvailableName(exists, sanitizeFileName(baseName));
  }

  /**
   * Import a `ThemeBundle`: one validated theme file, no materialisation
   * — Apply is what turns embedded data into working files. Returns the final
   * theme filename plus a rename map so the UI can surface a collision
   * rename (`-2` / `-3` suffixes), and whatever the bundle failed to carry.
   * Does not auto-apply — the user clicks Load on the new row.
   *
   * v1 bundles (pointer theme + separately inlined colors and type and configs) still
   * import: their refs resolve inside the bundle, never against local files
   * that happen to share a name. A v1 bundle's top-level `theme` is that
   * inlined colors and type, which is why the envelope key stays `manifest`:
   * one key, both versions, no ambiguity.
   *
   * Kind and version come as a pair (`BUNDLE_KIND_BY_VERSION`): a real v1
   * bundle says `manifest-bundle`, so gating on the current kind alone would
   * reject every file a released install ever exported.
   */
  async function handleImportTheme({ req, res }: any) {
    let bundle: any;
    try {
      bundle = JSON.parse(await readBody(req));
    } catch {
      jsonResponse(res, 400, { error: 'Body is not valid JSON' });
      return;
    }
    if (!bundle || !Object.values(BUNDLE_KIND_BY_VERSION).includes(bundle.kind)) {
      jsonResponse(res, 400, {
        error: 'Not a theme bundle (kind discriminator missing or wrong)',
      });
      return;
    }
    if (bundle.kind !== BUNDLE_KIND_BY_VERSION[bundle.schemaVersion]) {
      jsonResponse(res, 400, {
        error: `Unsupported bundle: kind "${bundle.kind}" with schemaVersion ${bundle.schemaVersion}`,
      });
      return;
    }
    if (!bundle.manifest) {
      jsonResponse(res, 400, { error: 'Bundle missing theme' });
      return;
    }

    const bundleResolvers: ThemeResolvers = {
      readColorsAndType: () => bundle.theme,
      // A named ref resolves inside the bundle only — a v1 bundle's
      // `${comp}/${name}` map is itself the sender's data, and a stale name
      // must still land in `dropped` rather than quietly picking up this
      // install's copy. But `'default'` never named a bundled entry; v1
      // spelled "no override" that way (normalizeTheme.ts's pointer-
      // resolution loop treats it identically), so it always meant *this
      // install's* default, not something the bundle carries. The
      // completeness fill relies on that fall-through: without it,
      // `readComponentConfig(comp, 'default')` answers undefined for every
      // component (no bundle ever carries a `<comp>/default` entry), the
      // fill loop no-ops 25 times, and an incomplete bundle stays incomplete
      // forever.
      readComponentConfig: (comp, name) =>
        bundle.componentConfigs?.[`${comp}/${name}`] ??
        (name === 'default' ? readComponentConfig(comp, 'default') : undefined),
      // Installed components are a property of this install, not of the
      // bundle being imported, so the completeness fill uses the
      // same list the disk resolver does.
      listComponentNames,
      normalizeColorsAndType: (colorsAndType) => normalizeColorsAndType(colorsAndType as any),
    };
    const { theme, dropped, filled } = normalizeTheme(bundle.manifest, bundleResolvers);
    // Foreign data door: an embedded copy arrives unreconciled, which is what
    // normalizeColorsAndType's `_imported` palette path exists for.
    if (theme.colorsAndType) theme.colorsAndType = normalizeColorsAndType(theme.colorsAndType as any);
    if (!theme.colorsAndType) {
      jsonResponse(res, 400, { error: 'Bundle carries no theme' });
      return;
    }
    theme.updatedAt = new Date().toISOString();

    const renames: Record<string, string> = {};
    const originalName = sanitizeFileName(theme.name || 'imported');
    const finalName = nextAvailableName(
      (n) => themesResource.existingPath(n) !== null,
      originalName,
    );
    if (finalName !== originalName) {
      renames[`theme:${originalName}`] = finalName;
    }
    writeTheme(finalName, theme);

    jsonResponse(res, 200, {
      ok: true,
      theme: finalName,
      renames,
      dropped,
      filled,
    });
  }

  // ── /api/production ──────────────────────────────────────────────────────

  /**
   * Adopt the whole theme: publish the open theme. Production names one saved
   * document, so adopting is a pointer move plus a rebake of the generated CSS
   * and fonts from that document's embedded content.
   *
   * Publishes what is SAVED: buffer edits the client has not written into the
   * theme are invisible from here, which is what makes the bake reproducible.
   * The client saves first. The protected Default theme cannot record what
   * shipped, so it 409s and the client forks it and retries.
   */
  async function handleAdoptTheme({ res }: any) {
    const activeName = themesResource.getActiveName();
    if (activeName === 'default') {
      jsonResponse(res, 409, {
        error: 'Active theme is protected. Save As first.',
        code: 'ACTIVE_IS_PROTECTED',
      });
      return;
    }
    const read = readTheme(activeName);
    if (!read) {
      respondUnreadableTheme(res, activeName, 'Active theme not found');
      return;
    }

    themesResource.setProductionName(activeName);
    regenerateTokensCss();
    syncFontsToCss(read.theme.colorsAndType);

    jsonResponse(res, 200, {
      ok: true,
      productionTheme: {
        fileName: activeName,
        name: read.theme.name,
        updatedAt: read.theme.updatedAt,
      },
    });
  }

  // ── /api/sketch-styles ────────────────────────────────────────────────────

  async function handleListSketchStyles({ res }: any) {
    const files = sketchStylesResource.listNames().map((fileName) => {
      let data: any = null;
      // One unparseable file must not take the whole row down; it lists under
      // its own file name and the client can still delete it.
      try {
        data = sketchStylesResource.readJson(fileName);
      } catch { /* fall through to the file name */ }
      return {
        name: data?.name || fileName,
        fileName,
        updatedAt: data?.updatedAt || '',
        isPackage: sketchStylesResource.isPackageFile(fileName),
      };
    });
    jsonResponse(res, 200, { files });
  }

  async function handleSketchStyleByName({ params, req, res }: any) {
    const [fileName] = params;
    if (rejectReservedName(res, fileName)) return;
    const filePath = sketchStylesResource.filePath(fileName);

    if (req.method === 'GET') {
      const raw = sketchStylesResource.readJson(fileName) as any;
      if (!raw) {
        jsonResponse(res, 404, { error: 'Not found' });
        return;
      }
      jsonResponse(res, 200, { ...raw, _fileName: fileName });
      return;
    }

    if (req.method === 'PUT') {
      const body = JSON.parse(await readBody(req));
      if (!body || typeof body !== 'object' || !body.settings || typeof body.settings !== 'object') {
        jsonResponse(res, 400, { error: 'A sketchstyle needs a settings object' });
        return;
      }
      body.name = String(body.name || fileName);
      body.updatedAt = new Date().toISOString();
      if (fs.existsSync(filePath)) {
        try {
          const existing = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
          if (existing.createdAt) body.createdAt = existing.createdAt;
        } catch { /* a corrupt existing file just loses its createdAt */ }
      }
      if (!body.createdAt) body.createdAt = body.updatedAt;
      sketchStylesResource.ensureDir();
      fs.writeFileSync(filePath, JSON.stringify(body, null, 2));
      jsonResponse(res, 200, { ok: true, fileName });
      return;
    }

    if (req.method === 'DELETE') {
      if (fs.existsSync(filePath)) {
        // Deleting a local file that shadows a shipped sketchstyle restores the
        // package version, which is how a sketchstyle is reset to what it ships as.
        fs.unlinkSync(filePath);
      } else if (sketchStylesResource.existingPath(fileName)) {
        // Only the package ships this one. Without the guard the delete would
        // report ok while the theme stays listed.
        jsonResponse(res, 403, {
          error: 'Cannot delete a sketchstyle shipped with the package. Saving it creates a local copy; deleting that copy restores the shipped version.',
          code: 'PACKAGE_SKETCH_STYLE',
        });
        return;
      }
      jsonResponse(res, 200, { ok: true });
      return;
    }
  }

  // ── Method-not-allowed shims ─────────────────────────────────────────────
  // Routes that match the URL pattern but were called with the wrong method
  // need to return 405 instead of falling through to next(). We register a
  // catch-all 405 route per pattern after the real handlers.

  function methodNotAllowed({ res }: any) {
    jsonResponse(res, 405, { error: 'Method not allowed' });
  }

  // Build the route table. ORDER MATTERS:
  //   1. The active/production/working patterns must precede COMP_BY_NAME_REGEX so
  //      `/api/component-configs/button/active` doesn't match `:comp/:name`
  //      with `name='active'`.
  //   2. COMP_LIST_REGEX (`/api/component-configs/:comp`) must come after the
  //      :comp/:name routes because the latter is more specific.
  //   3. The retired per-layer pointer doors keep 405 shims. Dropping the
  //      patterns outright would hand `/colors-and-type/production` to the
  //      `:name` route, which would answer as if `production.json` were a file
  //      the user saved.
  /** Set at boot, read by every hook that writes. `null` on a healed tree,
   *  which is every tree that has run `live-tokens migrate`. */
  let legacyLayout: LegacyLayout | null = null;

  const routes: Route[] = [
    // Colors and type — list / active / production / working are exact strings;
    // they must run before COLORS_AND_TYPE_BY_NAME_REGEX
    { method: 'GET',    pattern: COLORS_AND_TYPE_ROUTE,            handler: handleListColorsAndType },
    { method: 'GET',    pattern: COLORS_AND_TYPE_ACTIVE_ROUTE,     handler: handleGetActiveColorsAndType },
    { method: 'PUT',    pattern: COLORS_AND_TYPE_ACTIVE_ROUTE,     handler: methodNotAllowed },
    { method: 'GET',    pattern: COLORS_AND_TYPE_PRODUCTION_ROUTE, handler: methodNotAllowed },
    { method: 'PUT',    pattern: COLORS_AND_TYPE_PRODUCTION_ROUTE, handler: methodNotAllowed },
    { method: 'POST',   pattern: COLORS_AND_TYPE_PRODUCTION_ROUTE, handler: methodNotAllowed },
    { method: 'DELETE', pattern: COLORS_AND_TYPE_PRODUCTION_ROUTE, handler: methodNotAllowed },
    { method: 'GET',    pattern: COLORS_AND_TYPE_WORKING_ROUTE,    handler: handleGetWorkingColorsAndType },
    { method: 'PUT',    pattern: COLORS_AND_TYPE_WORKING_ROUTE,    handler: handleSetWorkingColorsAndType },
    { method: 'DELETE', pattern: COLORS_AND_TYPE_WORKING_ROUTE,    handler: handleClearWorkingColorsAndType },
    { method: 'POST',   pattern: COLORS_AND_TYPE_WORKING_ROUTE,    handler: methodNotAllowed },

    // Component configs — list of components
    { method: 'GET',    pattern: COMPONENT_CONFIGS_ROUTE, handler: handleListComponents },

    // Component configs — :comp/active (must precede :comp/:name)
    { method: 'GET',    pattern: COMP_ACTIVE_REGEX,       handler: handleGetComponentActive },
    { method: 'PUT',    pattern: COMP_ACTIVE_REGEX,       handler: methodNotAllowed },
    { method: 'POST',   pattern: COMP_ACTIVE_REGEX,       handler: methodNotAllowed },
    { method: 'DELETE', pattern: COMP_ACTIVE_REGEX,       handler: methodNotAllowed },

    // Component configs — :comp/production, retired with the per-layer pointers
    { method: 'GET',    pattern: COMP_PRODUCTION_REGEX,   handler: methodNotAllowed },
    { method: 'PUT',    pattern: COMP_PRODUCTION_REGEX,   handler: methodNotAllowed },
    { method: 'POST',   pattern: COMP_PRODUCTION_REGEX,   handler: methodNotAllowed },
    { method: 'DELETE', pattern: COMP_PRODUCTION_REGEX,   handler: methodNotAllowed },

    // Component configs — :comp/working (must precede :comp/:name)
    { method: 'GET',    pattern: COMP_WORKING_REGEX,      handler: handleGetComponentWorking },
    { method: 'PUT',    pattern: COMP_WORKING_REGEX,      handler: handleSetComponentWorking },
    { method: 'DELETE', pattern: COMP_WORKING_REGEX,      handler: handleClearComponentWorking },
    { method: 'POST',   pattern: COMP_WORKING_REGEX,      handler: methodNotAllowed },

    // Component configs — :comp/:name (must precede :comp listing)
    { method: 'GET',    pattern: COMP_BY_NAME_REGEX,      handler: handleComponentConfigByName },
    { method: 'PUT',    pattern: COMP_BY_NAME_REGEX,      handler: handleComponentConfigByName },
    { method: 'DELETE', pattern: COMP_BY_NAME_REGEX,      handler: handleComponentConfigByName },
    { method: 'POST',   pattern: COMP_BY_NAME_REGEX,      handler: methodNotAllowed },

    // Component configs — list configs for :comp (broadest, runs last among comp routes)
    { method: 'GET',    pattern: COMP_LIST_REGEX,         handler: handleListComponentConfigs },

    // Colors and type — :name CRUD (broadest colors-and-type route, runs last)
    { method: 'GET',    pattern: COLORS_AND_TYPE_BY_NAME_REGEX, handler: handleColorsAndTypeByName },
    { method: 'PUT',    pattern: COLORS_AND_TYPE_BY_NAME_REGEX, handler: handleColorsAndTypeByName },
    { method: 'DELETE', pattern: COLORS_AND_TYPE_BY_NAME_REGEX, handler: handleColorsAndTypeByName },

    // Themes — list / active / production are exact strings, must run before regexes
    { method: 'GET',    pattern: THEMES_ROUTE,            handler: handleListThemes },
    { method: 'GET',    pattern: THEMES_ACTIVE_ROUTE,     handler: handleGetActiveTheme },
    { method: 'PUT',    pattern: THEMES_ACTIVE_ROUTE,     handler: handleSetActiveTheme },
    { method: 'GET',    pattern: THEMES_PRODUCTION_ROUTE, handler: handleGetProductionTheme },
    // Adopt is the one door that moves the production pointer; naming a theme
    // here would be a second, silent way to publish.
    { method: 'PUT',    pattern: THEMES_PRODUCTION_ROUTE, handler: methodNotAllowed },
    { method: 'POST',   pattern: THEMES_PRODUCTION_ROUTE, handler: methodNotAllowed },
    { method: 'DELETE', pattern: THEMES_PRODUCTION_ROUTE, handler: methodNotAllowed },

    // Themes — exact import route runs before :name regexes
    { method: 'POST',   pattern: THEME_IMPORT_ROUTE,      handler: handleImportTheme },
    { method: 'PUT',    pattern: THEME_IMPORT_ROUTE,      handler: methodNotAllowed },
    { method: 'GET',    pattern: THEME_IMPORT_ROUTE,      handler: methodNotAllowed },
    { method: 'DELETE', pattern: THEME_IMPORT_ROUTE,      handler: methodNotAllowed },

    // Themes — :name/apply (more specific than :name)
    { method: 'PUT',    pattern: THEME_APPLY_REGEX,       handler: handleApplyTheme },
    { method: 'POST',   pattern: THEME_APPLY_REGEX,       handler: methodNotAllowed },
    { method: 'GET',    pattern: THEME_APPLY_REGEX,       handler: methodNotAllowed },
    { method: 'DELETE', pattern: THEME_APPLY_REGEX,       handler: methodNotAllowed },

    // Themes — :name/export (more specific than :name)
    { method: 'GET',    pattern: THEME_EXPORT_REGEX,      handler: handleExportTheme },
    { method: 'PUT',    pattern: THEME_EXPORT_REGEX,      handler: methodNotAllowed },
    { method: 'POST',   pattern: THEME_EXPORT_REGEX,      handler: methodNotAllowed },
    { method: 'DELETE', pattern: THEME_EXPORT_REGEX,      handler: methodNotAllowed },

    // Themes — :name CRUD (broadest theme route, runs last)
    { method: 'GET',    pattern: THEME_BY_NAME_REGEX,     handler: handleThemeByName },
    { method: 'PUT',    pattern: THEME_BY_NAME_REGEX,     handler: handleThemeByName },
    { method: 'DELETE', pattern: THEME_BY_NAME_REGEX,     handler: handleThemeByName },

    // Production — the whole-theme adopt door
    { method: 'GET',    pattern: SKETCH_STYLES_ROUTE,        handler: handleListSketchStyles },
    { method: 'PUT',    pattern: SKETCH_STYLES_ROUTE,        handler: methodNotAllowed },
    { method: 'POST',   pattern: SKETCH_STYLES_ROUTE,        handler: methodNotAllowed },
    { method: 'DELETE', pattern: SKETCH_STYLES_ROUTE,        handler: methodNotAllowed },
    { method: 'GET',    pattern: SKETCH_STYLE_BY_NAME_REGEX, handler: handleSketchStyleByName },
    { method: 'PUT',    pattern: SKETCH_STYLE_BY_NAME_REGEX, handler: handleSketchStyleByName },
    { method: 'DELETE', pattern: SKETCH_STYLE_BY_NAME_REGEX, handler: handleSketchStyleByName },
    { method: 'POST',   pattern: SKETCH_STYLE_BY_NAME_REGEX, handler: methodNotAllowed },

    { method: 'GET',    pattern: EVENTS_ROUTE,            handler: handleEvents },
    { method: 'POST',   pattern: A11Y_RUN_ROUTE,          handler: handleStartA11yRun },
    { method: 'GET',    pattern: A11Y_RUN_ROUTE,          handler: methodNotAllowed },
    { method: 'PUT',    pattern: A11Y_RUN_ROUTE,          handler: methodNotAllowed },
    { method: 'DELETE', pattern: A11Y_RUN_ROUTE,          handler: methodNotAllowed },
    { method: 'GET',    pattern: A11Y_REPORT_ROUTE,       handler: handleGetA11yReport },
    { method: 'PUT',    pattern: A11Y_REPORT_ROUTE,       handler: methodNotAllowed },
    { method: 'POST',   pattern: A11Y_REPORT_ROUTE,       handler: methodNotAllowed },
    { method: 'DELETE', pattern: A11Y_REPORT_ROUTE,       handler: methodNotAllowed },
    { method: 'PUT',    pattern: A11Y_CONFIRMED_ROUTE,    handler: handleConfirmA11yReview },
    { method: 'GET',    pattern: A11Y_CONFIRMED_ROUTE,    handler: methodNotAllowed },
    { method: 'POST',   pattern: A11Y_CONFIRMED_ROUTE,    handler: methodNotAllowed },
    { method: 'DELETE', pattern: A11Y_CONFIRMED_ROUTE,    handler: methodNotAllowed },
    { method: 'PUT',    pattern: PRODUCTION_ROUTE,        handler: handleAdoptTheme },
    { method: 'GET',    pattern: PRODUCTION_ROUTE,        handler: methodNotAllowed },
    { method: 'POST',   pattern: PRODUCTION_ROUTE,        handler: methodNotAllowed },
    { method: 'DELETE', pattern: PRODUCTION_ROUTE,        handler: methodNotAllowed },
  ];

  /**
   * A file the editor owns and rewrites as you work: every JSON under the data
   * directory.
   *
   * Kept off the dev server's watcher, because a project that registers its
   * saved sketchstyles with `import.meta.glob` — which is what `create` writes
   * into `main.ts` — puts that directory in the module graph. Saving one then
   * invalidates the entry module, Vite reloads the page, and the Sketchstyle
   * view the save came from is torn down and rebuilt mid-edit. The same holds
   * for a theme JSON a built site imports by name.
   *
   * Nothing is lost by not watching them. The editor reads this directory over
   * its own API and re-lists after every write, so the page already holds what
   * a reload would fetch. The buffers and the active pointer have their own
   * watcher (`liveWatch`): a CLI run or a branch switch that moves one reaches
   * the page through `/events`, and the editor hydrates in place. Any other
   * JSON changed from outside still needs a reload. `tokens.generated.css` and
   * `fonts.css` stay watched: they are stylesheets the page really does
   * import, and CSS updates without a reload.
   */
  const isEditorOwnedJson = (file: string): boolean =>
    file.endsWith('.json') && path.resolve(file).startsWith(dataDirs.dataDir + path.sep);

  let buildLogger: Logger | null = null;
  let buildChecked = false;
  let productionCssLogger: Logger | null = null;

  return {
    name: 'theme-file-api',
    config() {
      // __PROJECT_ROOT__ powers the overlay's "Page Source" vscode:// links;
      // __APP_VERSION__ feeds the overlay's header version badge;
      // __LIVE_TOKENS_API_BASE__ keeps the client's REST URLs in sync with
      // whatever `apiBase` the plugin was constructed with.
      // __LIVE_TOKENS_STORAGE_SCOPE__ keeps each project's browser storage
      // apart: every project on one dev origin shares localStorage, and two
      // library versions reading each other's editor state crash.
      return {
        define: {
          __PROJECT_ROOT__: JSON.stringify(process.cwd()),
          __LIVE_TOKENS_STORAGE_SCOPE__: JSON.stringify(
            createHash('sha256').update(process.cwd()).digest('hex').slice(0, 8),
          ),
          __APP_VERSION__: JSON.stringify(PKG_VERSION),
          __LIVE_TOKENS_API_BASE__: JSON.stringify(API_BASE),
        },
        server: { watch: { ignored: [isEditorOwnedJson] } },
      };
    },
    configResolved(config) {
      buildLogger = config.command === 'build' && opts.checks !== false ? config.logger : null;
      productionCssLogger = config.command === 'build' && opts.productionCss !== false ? config.logger : null;
    },
    async buildStart() {
      // A build with several environments calls buildStart once for each.
      if (!buildLogger || buildChecked) return;
      buildChecked = true;
      const failure = await checkBeforeBuild({ root: process.cwd(), logger: buildLogger });
      if (failure) this.error(failure);
    },
    generateBundle: {
      // After Vite's own hooks, so the bundle holds the minified CSS and index.html.
      order: 'post',
      handler(output, bundle) {
        if (!productionCssLogger) return;
        const report = rewriteBundle(bundle, opts.productionCss || {}, output);
        if (report) productionCssLogger.info(formatReport(report));
      },
    },
    configureServer(server) {
      // Before every writer: the pre-0.48 layout has to be recognised while the
      // directories still hold what they held, and `ensureColorsAndTypeDir`
      // alone would leave a marker that hides it.
      legacyLayout = detectLegacyLayout({
        dataDir: dataDirs.dataDir,
        colorsAndTypeDir: COLORS_AND_TYPE_DIR,
        themesDir: THEMES_DIR,
        configuredManifestsDir: dataDirs.legacyManifestsDir,
      });

      if (legacyLayout) {
        warnOnLegacyLayout(legacyLayout.evidence, (msg) => server.config.logger.warn(msg));
      } else {
        ensureColorsAndTypeDir();
        ensureComponentConfigsDir();
        const { productionPointerHeld } = ensureThemesDir((msg) => server.config.logger.warn(msg));
        // 0.48 materialised every applied theme layer into `_working.json`.
        // On upgrade, exact copies are not unsaved work: remove them now that
        // live reads fall through to the active theme. Any differing buffer is
        // genuine divergence (or at least cannot safely be distinguished from
        // it) and stays untouched. An unreadable active theme also leaves every
        // buffer alone.
        const openTheme = activeTheme();
        if (openTheme) pruneMatchingWorking(openTheme);
        // Make sure the editor-owned sidecar exists and reflects current
        // production state before the first request lands. Without this, a
        // fresh checkout would import a stale (or missing) generated file. An
        // unhealed tree is the exception: baking there would answer a question it
        // has not been asked yet — unless the file is absent, in which case there
        // is no shipped sketchstyle to preserve and the default beats nothing at all.
        if (!productionPointerHeld || !fs.existsSync(GENERATED_CSS_PATH)) regenerateTokensCss();

        // Opt-in: bring tokens.css up to date with additive migrations first, so
        // the drift warning below only fires for genuinely breaking gaps.
        // `tokensCssPath` is hand-authored and lives outside the data tree, so
        // an isolated run leaves it alone rather than migrating a file it
        // cannot roll back.
        if (opts.autoMigrate && !ISOLATED_DATA_DIR) {
          autoMigrateAdditive((msg) => server.config.logger.info(msg));
        }

        // Surface Layer-1 token drift (consumer tokens.css behind the package's
        // component vocabulary) before the editor loads, so blank slots have an
        // explanation and a one-command fix.
        warnOnTokenDrift((msg) => server.config.logger.warn(msg));
        warnOnLegacyPointers(listLegacyPointers(), productionPointerHeld, (msg) =>
          server.config.logger.warn(msg),
        );
        warnOnUnmigratedSketchStyles((msg) => server.config.logger.warn(msg));
      }

      server.middlewares.use(async (req, res, next) => {
        // Reads degrade to the package defaults, which is wrong but harmless.
        // A write would land in a directory whose meaning has changed under it.
        if (legacyLayout && req.method !== 'GET' && (req.url ?? '').startsWith(API_BASE)) {
          jsonResponse(res, 409, {
            error:
              'This project still uses the data layout from 0.47 and earlier. Run ' +
              '`npx live-tokens migrate`, then restart the dev server.',
            code: 'LEGACY_LAYOUT',
          });
          return;
        }
        const handled = await dispatch(req, res, routes);
        if (!handled) next();
      });
      // A restart builds a new plugin, and the old run would go on unseen.
      server.httpServer?.once('close', () => a11yRuns.stop());
    },
    handleHotUpdate(ctx) {
      // Boot wrote nothing on the pre-0.48 layout, and an editor save while a
      // component file changes must not be the exception. Component defaults
      // are derived, so the next boot after `live-tokens migrate` rebuilds them.
      if (legacyLayout) return;
      // When a component source file changes, regenerate its default.json.
      // The editor's componentConfigService picks up the new defaults on its
      // next fetch; a full reload is not required since runtime state owns
      // the override layer.
      const normalized = path.resolve(ctx.file);
      if (!COMPONENTS_SCAN_DIRS.some((d) => normalized.startsWith(d))) return;
      if (!normalized.endsWith('.svelte')) return;
      // Editor companion files and utility components don't declare a
      // `:global(:root)` block; skip them the same way the boot scan does.
      if (!isThemeAwareComponent(normalized)) return;
      const comp = componentNameFromFile(normalized);
      generateDefaultConfig(comp, normalized);
    },
  };
}
