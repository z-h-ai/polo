/**
 * Theme Configuration
 *
 * App-level theme system with preset themes.
 * Light mode is default, with optional dark mode overrides.
 *
 * Storage locations:
 * - App override:   ~/.polo-ai/theme.json
 * - Preset themes:  ~/.polo-ai/themes/*.json
 */

/**
 * CSS color string - any valid CSS color format:
 * - Hex: #8b5cf6, #8b5cf6cc
 * - RGB: rgb(139, 92, 246), rgba(139, 92, 246, 0.8)
 * - HSL: hsl(262, 83%, 58%)
 * - OKLCH: oklch(0.58 0.22 293)
 * - Named: purple, rebeccapurple
 *
 * POO-434 复审 M4: 自定义主题请用 hex 或 rgb()，其它格式（hsl()/oklch()/命名色）
 * 不参与派生——themeToCSS 解析不了基色时不输出 --muted-foreground 与
 * --surface，沿用 index.css 的值（内置 DEFAULT_THEME 的 oklch 深色即走此路）。
 */
export type CSSColor = string;

/**
 * Core theme colors (6-color semantic system)
 */
export interface ThemeColors {
  background?: CSSColor;
  foreground?: CSSColor;
  accent?: CSSColor; // Brand purple (Execute mode)
  info?: CSSColor; // Amber (Ask mode, warnings)
  success?: CSSColor; // Green
  destructive?: CSSColor; // Red
}

/**
 * Surface colors for specific UI regions
 * All optional - fall back to `background` if not set
 */
export interface SurfaceColors {
  paper?: CSSColor; // AI messages, cards, elevated content
  navigator?: CSSColor; // Left sidebar background
  input?: CSSColor; // Input field background
  popover?: CSSColor; // Dropdowns, modals, context menus (always solid, no transparency)
  popoverSolid?: CSSColor; // Guaranteed 100% opaque popover bg (required for scenic mode)
}

/**
 * Theme mode - solid (default) or scenic (background image with glass panels)
 */
export type ThemeMode = 'solid' | 'scenic';

/**
 * Theme overrides - light mode default, optional dark overrides
 * App-level only (no workspace cascading)
 */
export interface ThemeOverrides extends ThemeColors, SurfaceColors {
  // Optional dark mode overrides (includes both semantic and surface colors)
  dark?: ThemeColors & SurfaceColors;

  /**
   * Theme mode: 'solid' (default) or 'scenic'
   * - solid: Traditional solid color backgrounds
   * - scenic: Full-window background image with glass panels
   */
  mode?: ThemeMode;

  /**
   * Background image URL for scenic mode
   * Remote URL to background image (JPEG, PNG, WebP recommended)
   * Required when mode='scenic', ignored otherwise
   */
  backgroundImage?: string;
}

/**
 * Deep merge two theme objects (source wins for defined values)
 */
const COLOR_KEYS: (keyof ThemeColors)[] = [
  'background',
  'foreground',
  'accent',
  'info',
  'success',
  'destructive',
];

const SURFACE_KEYS: (keyof SurfaceColors)[] = [
  'paper',
  'navigator',
  'input',
  'popover',
  'popoverSolid',
];

// Combined keys for merging (all color properties)
const ALL_COLOR_KEYS = [...COLOR_KEYS, ...SURFACE_KEYS] as const;

function mergeThemes(
  base: ThemeOverrides | undefined,
  override: ThemeOverrides | undefined
): ThemeOverrides {
  if (!base) return override || {};
  if (!override) return base;

  const result: ThemeOverrides = { ...base };

  // Merge top-level color properties (semantic + surface)
  for (const key of ALL_COLOR_KEYS) {
    if (override[key] !== undefined) {
      result[key] = override[key];
    }
  }

  // Merge scenic mode properties
  if (override.mode !== undefined) result.mode = override.mode;
  if (override.backgroundImage !== undefined)
    result.backgroundImage = override.backgroundImage;

  // Deep merge dark overrides
  if (override.dark) {
    result.dark = { ...base.dark };
    for (const key of ALL_COLOR_KEYS) {
      if (override.dark[key] !== undefined) {
        result.dark![key] = override.dark[key];
      }
    }
  }

  return result;
}

/**
 * Resolve theme from app-level source
 * (Workspace cascading has been removed for simplicity)
 */
export function resolveTheme(
  app?: ThemeOverrides
): ThemeOverrides {
  return mergeThemes(undefined, app) || {};
}

/**
 * Parsed sRGB color (8-bit channels, alpha 0-1). POO-434 安静纸面: the theme
 * pipeline needs actual channel values to derive muted-foreground contrast.
 */
export interface ParsedColor {
  r: number;
  g: number;
  b: number;
  a: number;
}

const HEX8_RE = /^#?([0-9a-f]{8})$/i;
const HEX6_RE = /^#?([0-9a-f]{6})$/i;
const HEX3_RE = /^#?([0-9a-f]{3})$/i;
// Accepts legacy commas and modern space/slash separators:
// rgba(0, 0, 0, 0.4), rgb(0 0 0 / 0.4), rgba(10 20 30, 0.5)
const RGB_FN_RE =
  /^rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)\s*(?:[/,]\s*([\d.]+%?)\s*)?\)$/i;

function clamp255(value: number): number {
  return Math.min(255, Math.max(0, Math.round(value)));
}

function parseAlpha(raw: string | undefined): number {
  if (raw === undefined) return 1;
  if (raw.endsWith('%')) {
    const pct = Number.parseFloat(raw.slice(0, -1));
    return Number.isNaN(pct) ? 1 : Math.min(1, Math.max(0, pct / 100));
  }
  const value = Number.parseFloat(raw);
  return Number.isNaN(value) ? 1 : Math.min(1, Math.max(0, value));
}

/**
 * Parse the color formats the bundled theme files actually use:
 * 6/3-digit hex, 8-digit hex (#rrggbbaa), rgb()/rgba() (comma or space
 * separated). Anything else (oklch(), hsl(), named colors) returns null —
 * callers fall back to theme-relative behavior instead of guessing.
 */
export function parseThemeColor(input: string): ParsedColor | null {
  const value = input.trim();
  let m = value.match(HEX8_RE);
  if (m) {
    const h = m[1]!;
    return {
      r: parseInt(h.slice(0, 2), 16),
      g: parseInt(h.slice(2, 4), 16),
      b: parseInt(h.slice(4, 6), 16),
      a: parseInt(h.slice(6, 8), 16) / 255,
    };
  }
  m = value.match(HEX6_RE);
  if (m) {
    const h = m[1]!;
    return {
      r: parseInt(h.slice(0, 2), 16),
      g: parseInt(h.slice(2, 4), 16),
      b: parseInt(h.slice(4, 6), 16),
      a: 1,
    };
  }
  m = value.match(HEX3_RE);
  if (m) {
    const h = m[1]!;
    return {
      r: parseInt(h[0]! + h[0]!, 16),
      g: parseInt(h[1]! + h[1]!, 16),
      b: parseInt(h[2]! + h[2]!, 16),
      a: 1,
    };
  }
  m = value.match(RGB_FN_RE);
  if (m) {
    return {
      r: clamp255(Number.parseFloat(m[1]!)),
      g: clamp255(Number.parseFloat(m[2]!)),
      b: clamp255(Number.parseFloat(m[3]!)),
      a: parseAlpha(m[4]),
    };
  }
  return null;
}

/** WCAG relative luminance of a color composited over an opaque backdrop. */
function luminanceOver(color: ParsedColor, backdrop: ParsedColor): number {
  const channel = (c: number, alpha: number, backdropChannel: number): number => {
    const v = (c * alpha + backdropChannel * (1 - alpha)) / 255;
    return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  };
  return (
    0.2126 * channel(color.r, color.a, backdrop.r) +
    0.7152 * channel(color.g, color.a, backdrop.g) +
    0.0722 * channel(color.b, color.a, backdrop.b)
  );
}

/** WCAG contrast ratio of `color` (alpha-composited) against an opaque `backdrop`. */
export function contrastRatioOver(color: ParsedColor, backdrop: ParsedColor): number {
  const la = luminanceOver(color, backdrop);
  const lb = luminanceOver(backdrop, backdrop);
  const [hi, lo] = la >= lb ? [la, lb] : [lb, la];
  return (hi + 0.05) / (lo + 0.05);
}

/** Opaque composite of `fg` (any alpha) over an opaque backdrop — the channels
 * the screen actually shows for a translucent color painted on it. */
function compositeOver(fg: ParsedColor, backdrop: ParsedColor): ParsedColor {
  return {
    r: Math.round(fg.r * fg.a + backdrop.r * (1 - fg.a)),
    g: Math.round(fg.g * fg.a + backdrop.g * (1 - fg.a)),
    b: Math.round(fg.b * fg.a + backdrop.b * (1 - fg.a)),
    a: 1,
  };
}

/** Linear interpolation between two opaque colors in sRGB space (the same
 * interpolation `color-mix(in srgb, …)` performs for opaque inputs). */
function mixChannels(
  a: ParsedColor,
  b: ParsedColor,
  keepA: number
): { r: number; g: number; b: number } {
  return {
    r: Math.round(a.r * keepA + b.r * (1 - keepA)),
    g: Math.round(a.g * keepA + b.g * (1 - keepA)),
    b: Math.round(a.b * keepA + b.b * (1 - keepA)),
  };
}

/**
 * POO-434 复审 M2: what `color-mix(in srgb, var(--foreground) keep%,
 * var(--background))` RENDERS on `backdrop`, exactly. CSS color-mix
 * premultiplies: the result keeps an alpha of `keep*fgA + (1-keep)` and its
 * channels divide by that alpha, so composited over a backdrop the effective
 * per-channel value is
 * `fg*keep*fgA + bg*(1-keep) + backdrop*keep*(1-fgA)`.
 * For an opaque foreground this collapses to the plain fg/bg mix (the backdrop
 * term vanishes); for a translucent one (#dbd7caee) it is the only faithful
 * reading — the fg fades toward whatever it sits on.
 */
function renderedMixChannel(
  fgChannel: number,
  fgAlpha: number,
  bgChannel: number,
  backdropChannel: number,
  keep: number
): number {
  return (
    fgChannel * keep * fgAlpha +
    bgChannel * (1 - keep) +
    backdropChannel * keep * (1 - fgAlpha)
  );
}

function renderedMixOver(
  fg: ParsedColor,
  bg: ParsedColor,
  backdrop: ParsedColor,
  keep: number
): ParsedColor {
  return {
    r: Math.round(renderedMixChannel(fg.r, fg.a, bg.r, backdrop.r, keep)),
    g: Math.round(renderedMixChannel(fg.g, fg.a, bg.g, backdrop.g, keep)),
    b: Math.round(renderedMixChannel(fg.b, fg.a, bg.b, backdrop.b, keep)),
    a: 1,
  };
}

// WCAG AA for normal text; the derivation walks with a small margin so the
// browser's own color-mix evaluation (premultiplied alpha for translucent
// foregrounds) cannot land below the line on rounding.
const AA_NORMAL_TEXT = 4.5;
const AA_DERIVE_MARGIN = 4.6;
/** Retention candidates, most-muted first: the derivation picks the first
 * retention that still clears AA, i.e. the quietest readable secondary. */
const MUTED_RETENTION_STEPS = [55, 60, 65, 70, 75, 80, 85, 90, 95];

/**
 * POO-434 复审 M1/M2/M4: derive the theme's secondary-text color from its own
 * foreground/background, verified against BOTH faces the color lands on — the
 * canvas (--background) and the derived card face (--surface, M1) — at the
 * strongest muting that measures ≥4.5:1 on both, with a translucent
 * foreground premultiplied onto each backdrop before comparing (M2).
 *
 * Returns null when the theme's colors cannot be resolved to channels at all
 * (oklch/hsl/named formats — M4): the caller then emits NO --muted-foreground
 * and index.css's own derived value applies. Returns 'var(--foreground)' when
 * the canvas is translucent (scenic glass — no measurable canvas) or the
 * theme's own body color already fails AA on either face: the text is never
 * faded further.
 */
function deriveMutedForegroundValue(
  colors: ThemeColors & SurfaceColors,
  isDark: boolean,
  surface: ParsedColor | null
): string | null {
  const fg = colors.foreground ? parseThemeColor(colors.foreground) : null;
  const bg = colors.background ? parseThemeColor(colors.background) : null;
  if (!fg || !bg) return null;
  if (bg.a < 1) return 'var(--foreground)';
  const backdrops: ParsedColor[] = surface && surface.a >= 1 ? [bg, surface] : [bg];
  for (const backdrop of backdrops) {
    if (contrastRatioOver(fg, backdrop) < AA_NORMAL_TEXT) return 'var(--foreground)';
  }
  for (const keepPercent of MUTED_RETENTION_STEPS) {
    const keep = keepPercent / 100;
    const clears = backdrops.every((backdrop) => {
      const rendered = renderedMixOver(fg, bg, backdrop, keep);
      return contrastRatioOver(rendered, backdrop) >= AA_DERIVE_MARGIN;
    });
    if (clears) {
      return `color-mix(in srgb, var(--foreground) ${keepPercent}%, var(--background))`;
    }
  }
  return 'var(--foreground)';
}

/**
 * POO-434 复审 M3(b): the derived card surface for the muted-contrast check —
 * the opaque channels the emitted `--surface` value actually renders as on
 * the theme's canvas. null when no solid card face can be derived (unparsable
 * colors, translucent canvas), in which case the surface leg is skipped.
 */
function deriveSurfaceColor(
  colors: ThemeColors & SurfaceColors,
  isDark: boolean
): ParsedColor | null {
  const bg = colors.background ? parseThemeColor(colors.background) : null;
  if (!bg || bg.a < 1) return null;
  if (colors.paper) {
    const paper = parseThemeColor(colors.paper);
    if (!paper) return null;
    return paper.a < 1 ? compositeOver(paper, bg) : paper;
  }
  const fg = colors.foreground ? parseThemeColor(colors.foreground) : null;
  if (!fg) return null;
  if (isDark) {
    // The emitted 6% mix premultiplied and rendered on the canvas (M2 math).
    const keep = 0.06;
    return {
      r: Math.round(fg.r * keep * fg.a + bg.r * (1 - keep * fg.a)),
      g: Math.round(fg.g * keep * fg.a + bg.g * (1 - keep * fg.a)),
      b: Math.round(fg.b * keep * fg.a + bg.b * (1 - keep * fg.a)),
      a: 1,
    };
  }
  // Light: 60% background toward white (both opaque — the plain mix).
  return {
    r: Math.round(bg.r * 0.6 + 255 * 0.4),
    g: Math.round(bg.g * 0.6 + 255 * 0.4),
    b: Math.round(bg.b * 0.6 + 255 * 0.4),
    a: 1,
  };
}

/**
 * POO-434 安静纸面, 复审 M3(b)/M4: derive the elevated card surface from the
 * theme's own background — one visible step toward white in light mode, one
 * subtle step toward the foreground in dark mode. An explicit paper color
 * wins. Returns null (emit NOTHING — index.css's own opaque --surface
 * applies) when the background cannot be resolved to channels (M4, oklch/
 * hsl/named) or is translucent: a scenic glass canvas must not get a derived
 * 40%-translucent black card, the pre-existing opaque face stays (M3(b)).
 */
function deriveSurfaceValue(
  colors: ThemeColors & SurfaceColors,
  isDark: boolean
): string | null {
  if (colors.paper) return 'var(--paper)';
  const bg = colors.background ? parseThemeColor(colors.background) : null;
  if (!bg || bg.a < 1) return null;
  return isDark
    ? 'color-mix(in srgb, var(--foreground) 6%, var(--background))'
    : 'color-mix(in srgb, var(--background) 60%, white)';
}

/**
 * Convert a theme color to RGB values string (e.g., "255, 128, 0")
 * Optionally darkens the color by a factor (0-1, where 0.7 = 70% brightness)
 * Returns null if the color cannot be parsed. Understands 6/3-digit hex,
 * 8-digit hex (#rrggbbaa) and rgb()/rgba() — alpha is dropped (these values
 * feed opaque shadow-border/tint colors).
 */
function hexToRgbValues(color: string, darkenFactor: number = 1): string | null {
  const parsed = parseThemeColor(color);
  if (!parsed) return null;
  const r = clamp255(parsed.r * darkenFactor);
  const g = clamp255(parsed.g * darkenFactor);
  const b = clamp255(parsed.b * darkenFactor);
  return `${r}, ${g}, ${b}`;
}

/**
 * Generate CSS variable declarations from theme
 * @param theme - Resolved theme object
 * @param isDark - Whether to apply dark mode overrides
 * @returns CSS string with variable declarations
 */
export function themeToCSS(theme: ThemeOverrides, isDark: boolean = false): string {
  const vars: string[] = [];

  // Get effective colors (merge dark overrides if in dark mode)
  const colors: ThemeColors & SurfaceColors =
    isDark && theme.dark ? { ...theme, ...theme.dark } : theme;

  // Semantic color variables
  if (colors.background) vars.push(`--background: ${colors.background};`);
  if (colors.foreground) {
    vars.push(`--foreground: ${colors.foreground};`);
    // Also output RGB version for shadow borders (only works with hex colors)
    const rgbValues = hexToRgbValues(colors.foreground);
    if (rgbValues) {
      vars.push(`--foreground-rgb: ${rgbValues};`);
    }
  }
  if (colors.accent) {
    vars.push(`--accent: ${colors.accent};`);
    // Also output darkened RGB version for shadow-tinted (only works with hex colors)
    // Use 70% brightness for a proper shadow effect
    const rgbValues = hexToRgbValues(colors.accent, 0.7);
    if (rgbValues) {
      vars.push(`--accent-rgb: ${rgbValues};`);
    }
  }
  if (colors.info) vars.push(`--info: ${colors.info};`);
  if (colors.success) vars.push(`--success: ${colors.success};`);
  if (colors.destructive) vars.push(`--destructive: ${colors.destructive};`);

  // POO-434 安静纸面: theme-derived secondary text and card surface. Both
  // emit theme-relative color-mix strings (or var() fallbacks), so they keep
  // following the injected theme variables at use time. 复审 M3(b)/M4: a
  // derivation that cannot be grounded (unparsable colors, translucent
  // scenic canvas for --surface) emits NOTHING and index.css's own value
  // applies — never a wrong guess.
  const derivedSurface = deriveSurfaceValue(colors, isDark);
  if (derivedSurface) {
    vars.push(`--surface: ${derivedSurface};`);
  }
  const derivedMuted = deriveMutedForegroundValue(colors, isDark, deriveSurfaceColor(colors, isDark));
  if (derivedMuted) {
    vars.push(`--muted-foreground: ${derivedMuted};`);
  }

  // Surface color variables (fall back to background if not set)
  // These enable fine-grained control over specific UI regions
  const bg = colors.background || 'var(--background)';
  vars.push(`--paper: ${colors.paper || bg};`);
  vars.push(`--navigator: ${colors.navigator || bg};`);
  vars.push(`--input: ${colors.input || bg};`);
  vars.push(`--popover: ${colors.popover || bg};`);
  // popoverSolid: guaranteed 100% opaque for scenic mode popovers
  // Falls back to popover, then background (should always be solid in scenic themes)
  vars.push(`--popover-solid: ${colors.popoverSolid || colors.popover || bg};`);

  // Theme mode (background image is set directly on document.documentElement.style
  // to avoid style sheet size limits with large data URLs)
  const mode = theme.mode || 'solid';
  vars.push(`--theme-mode: ${mode};`);

  return vars.join('\n  ');
}

/**
 * Hex equivalents of background colors for Electron BrowserWindow.
 * The main process cannot use CSS/oklch colors, so we provide hex values
 * that visually match the DEFAULT_THEME colors. POO-434 安静纸面: warm
 * paper white / warm near-black (index.css :root/.dark --background).
 */
export const BACKGROUND_HEX = {
  light: '#fbfbfa', // index.css :root --background (#fbfbfa, 暖白纸底)
  dark: '#0f0e0c', // matches oklch(0.165 0.0045 75) in index.css .dark
} as const;

/**
 * Get background color hex value for BrowserWindow backgroundColor.
 * Use this in the main process where CSS variables aren't available.
 */
export function getBackgroundColor(isDark: boolean): string {
  return isDark ? BACKGROUND_HEX.dark : BACKGROUND_HEX.light;
}

/**
 * Default theme values (matches current index.css 安静纸面 palette)
 */
export const DEFAULT_THEME: ThemeOverrides = {
  background: '#fbfbfa',
  foreground: '#17181a',
  accent: 'oklch(0.62 0.13 293)',
  info: 'oklch(0.75 0.16 70)',
  success: 'oklch(0.55 0.17 145)',
  destructive: 'oklch(0.58 0.24 28)',
  dark: {
    background: 'oklch(0.165 0.0045 75)',
    foreground: 'oklch(0.95 0.004 85)',
    accent: 'oklch(0.65 0.22 293)',
    info: 'oklch(0.78 0.14 70)',
    success: 'oklch(0.60 0.17 145)',
    destructive: 'oklch(0.65 0.22 28)',
  },
};

// ============================================
// Preset Themes
// ============================================

/**
 * Shiki theme configuration for syntax highlighting
 */
export interface ShikiThemeConfig {
  light?: string;
  dark?: string;
}

/**
 * Extended theme file format with metadata
 * Used for preset themes stored as JSON files
 */
export interface ThemeFile extends ThemeOverrides {
  name?: string;
  description?: string;
  author?: string;
  license?: string;
  source?: string;
  supportedModes?: ('light' | 'dark')[];
  shikiTheme?: ShikiThemeConfig;
}

/**
 * Preset theme with ID and path
 */
export interface PresetTheme {
  id: string; // filename without .json (e.g., 'dracula')
  path: string; // full path to theme.json
  theme: ThemeFile; // parsed theme data
}

/**
 * Default Shiki themes (used when no preset is selected)
 */
export const DEFAULT_SHIKI_THEME: ShikiThemeConfig = {
  light: 'github-light',
  dark: 'github-dark',
};

/**
 * Get Shiki theme name for current mode
 */
export function getShikiTheme(
  shikiConfig: ShikiThemeConfig | undefined,
  isDark: boolean
): string {
  const config = shikiConfig || DEFAULT_SHIKI_THEME;
  return isDark ? config.dark || 'github-dark' : config.light || 'github-light';
}
