// Find & replace for text in digitally created PDFs, built on MuPDF (WASM).
// Coordinates are page points with a top-left origin, as MuPDF reports them.

import type { ProcessedPage } from './pdfProcessor';

type MuPDF = typeof import('mupdf');
type Mat = [number, number, number, number, number, number];
export type Rect = [number, number, number, number];

let mupdfPromise: Promise<MuPDF> | null = null;
const loadMupdf = () => (mupdfPromise ??= import('mupdf'));

export interface TextMatch {
  pageIndex: number;
  text: string;
  /** Surrounding line text, for display */
  context: { before: string; after: string };
  rect: Rect;
  origin: [number, number];
  /** Glyph matrix (a b c d) in page space; includes the font size */
  matrix: [number, number, number, number];
  /** Width of the matched text along its baseline, in points */
  width: number;
  fontName: string;
  size: number;
  /** PDF colour operator for the fill colour, e.g. "0 0 0 rg" */
  colorOp: string;
  cssColor: string;
  pageW: number;
  pageH: number;
}

export interface TextReplacement extends TextMatch {
  id: string;
  /** Replacements made by the same search share a group and can be adjusted together */
  group?: string;
  /** The search text that produced this replacement (the group's label) */
  find?: string;
  replacement: string;
  /** Manual nudge in points (x right, y down) */
  dx: number;
  dy: number;
  align: 'left' | 'center' | 'right';
  /** Narrow the glyphs horizontally so the new text fits the old width */
  squeeze: boolean;
}

export interface EditResult {
  /** original = the PDF's own embedded font, system = full font from this computer, web = downloaded open font, substitute = lookalike */
  fontMode: 'original' | 'system' | 'web' | 'substitute';
  fontLabel: string;
  /** True when a downloaded metric-compatible font stands in for one that cannot be downloaded */
  standIn: boolean;
  /** Characters the PDF's embedded font does not contain */
  missing: string;
  newWidth: number;
  /** newWidth minus the original width; positive means the new text is wider */
  overflow: number;
  /** Bounds of the new text before the manual nudge is added */
  rect: Rect;
}

export interface ProvidedFont {
  data: Uint8Array;
  kind: 'system' | 'web';
  /** Name of the font actually supplied */
  label: string;
  standIn: boolean;
}

/** Supplies a full font for a PDF font name; chars are the characters it will need to draw. */
export type FontProvider = (fontName: string, chars: string) => Promise<ProvidedFont | null>;

interface Style {
  fontName: string;
  size: number;
  matrix: [number, number, number, number];
  colorOp: string;
  cssColor: string;
}

interface Line {
  text: string;
  /** Per char: origin x, origin y, bbox x0, y0, x1, y1, end x, end y */
  geom: Float32Array;
  style: Uint16Array;
}

interface Analysis {
  pages: { w: number; h: number; lines: Line[] }[];
  styles: Style[];
  /** font name → (unicode → glyph id), built from glyphs the document actually draws */
  glyphs: Map<string, Map<number, number>>;
  hasText: boolean;
}

const analysisCache = new WeakMap<ArrayBuffer, Promise<Analysis>>();

const posKey = (x: number, y: number, ucs: number) =>
  `${Math.round(x * 20)}_${Math.round(y * 20)}_${ucs}`;
const num = (v: number) => String(+v.toFixed(4));
const SUBSET_PREFIX = /^[A-Z]{6}\+/;
export const cleanFontName = (name: string) => name.replace(SUBSET_PREFIX, '');

async function analyze(source: ArrayBuffer): Promise<Analysis> {
  const mupdf = await loadMupdf();
  const doc = mupdf.Document.openDocument(new Uint8Array(source), 'application/pdf');
  const styles: Style[] = [];
  const styleIndex = new Map<string, number>();
  const glyphs = new Map<string, Map<number, number>>();
  const pages: Analysis['pages'] = [];
  let hasText = false;

  const styleId = (s: Style) => {
    const k = `${s.fontName}|${s.matrix.map(num).join(',')}|${s.colorOp}`;
    let id = styleIndex.get(k);
    if (id === undefined) {
      id = styles.length;
      styles.push(s);
      styleIndex.set(k, id);
    }
    return id;
  };

  try {
    const count = doc.countPages();
    for (let i = 0; i < count; i++) {
      const page = doc.loadPage(i);
      const b = page.getBounds();
      const list = page.toDisplayList(false);
      const drawn = new Map<string, { m: Mat; colorOp: string | null }>();

      const dev = new mupdf.Device({
        fillText(text, ctm, cs, color) {
          const op = cs.isGray() ? 'g' : cs.isRGB() ? 'rg' : cs.isCMYK() ? 'k' : null;
          const colorOp = op ? `${color.map(num).join(' ')} ${op}` : null;
          text.walk({
            showGlyph(font, trm, gid, ucs) {
              const m = mupdf.Matrix.concat(trm, ctm) as Mat;
              const name = font.getName();
              let gm = glyphs.get(name);
              if (!gm) glyphs.set(name, (gm = new Map()));
              if (ucs > 0 && gid > 0 && !gm.has(ucs)) gm.set(ucs, gid);
              drawn.set(posKey(m[4], m[5], ucs), { m, colorOp });
            },
          });
        },
      });
      list.run(dev, mupdf.Matrix.identity);
      dev.close();

      const lines: Line[] = [];
      let chars: string[] = [];
      let geom: number[] = [];
      let style: number[] = [];
      let dir: [number, number] = [1, 0];
      let last = -1;
      list.toStructuredText('preserve-whitespace').walk({
        beginLine(_bbox, _wmode, direction) {
          chars = []; geom = []; style = []; last = -1;
          dir = direction;
        },
        onChar(c, origin, font, size, quad, color) {
          const ucs = c.codePointAt(0) ?? 0;
          const g = drawn.get(posKey(origin[0], origin[1], ucs));
          if (g || last < 0) {
            const rgb = color.length === 3 ? color : color.length === 1 ? [color[0], color[0], color[0]] : [0, 0, 0];
            const cssColor = `rgb(${rgb.map(v => Math.round(v * 255)).join(',')})`;
            last = styleId({
              fontName: font.getName(),
              size,
              matrix: g
                ? [g.m[0], g.m[1], g.m[2], g.m[3]]
                : [size * dir[0], size * dir[1], size * dir[1], -size * dir[0]],
              colorOp: g?.colorOp ?? `${rgb.map(num).join(' ')} rg`,
              cssColor,
            });
          }
          const xs = [quad[0], quad[2], quad[4], quad[6]];
          const ys = [quad[1], quad[3], quad[5], quad[7]];
          // One UTF-16 unit per char keeps string offsets aligned with the geometry arrays
          chars.push(c.length === 1 ? c : '�');
          geom.push(origin[0], origin[1], Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys), quad[6], quad[7]);
          style.push(last);
        },
        endLine() {
          if (!chars.length) return;
          if (chars.some(ch => ch.trim())) hasText = true;
          lines.push({ text: chars.join(''), geom: Float32Array.from(geom), style: Uint16Array.from(style) });
        },
      });
      pages.push({ w: b[2] - b[0], h: b[3] - b[1], lines });
      list.destroy();
      page.destroy();
      // This runs on the main thread, also right after a file opens: let the UI breathe
      if (i % 4 === 3) await new Promise(resolve => setTimeout(resolve, 0));
    }
  } finally {
    doc.destroy();
  }
  return { pages, styles, glyphs, hasText };
}

function getAnalysis(source: ArrayBuffer): Promise<Analysis> {
  let p = analysisCache.get(source);
  if (!p) {
    p = analyze(source);
    analysisCache.set(source, p);
    p.catch(() => analysisCache.delete(source));
  }
  return p;
}

export async function findText(
  source: ArrayBuffer,
  query: string,
  opts: { matchCase: boolean; limit?: number }
): Promise<{ matches: TextMatch[]; hasText: boolean; truncated: boolean }> {
  const an = await getAnalysis(source);
  const matches: TextMatch[] = [];
  const limit = opts.limit ?? 2000;
  if (!query) return { matches, hasText: an.hasText, truncated: false };

  const norm = (s: string) => {
    const single = Array.from(s, c => (c.length === 1 ? c : '�')).join('');
    return opts.matchCase ? single : single.toLowerCase();
  };
  const needle = norm(query);
  const len = needle.length;
  let truncated = false;

  an.pages.forEach((page, pageIndex) => {
    for (const line of page.lines) {
      const hay = opts.matchCase ? line.text : line.text.toLowerCase();
      if (hay.length !== line.text.length) continue;
      let at = hay.indexOf(needle);
      while (at >= 0) {
        if (matches.length >= limit) { truncated = true; return; }
        const end = at + len - 1;
        const g = line.geom;
        let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
        for (let i = at; i <= end; i++) {
          x0 = Math.min(x0, g[i * 8 + 2]); y0 = Math.min(y0, g[i * 8 + 3]);
          x1 = Math.max(x1, g[i * 8 + 4]); y1 = Math.max(y1, g[i * 8 + 5]);
        }
        const st = an.styles[line.style[at]];
        const [a, b] = st.matrix;
        const xs = Math.hypot(a, b) || 1;
        const ox = g[at * 8], oy = g[at * 8 + 1];
        const width = ((g[end * 8 + 6] - ox) * a + (g[end * 8 + 7] - oy) * b) / xs;
        matches.push({
          pageIndex,
          text: line.text.slice(at, at + len),
          context: {
            before: line.text.slice(Math.max(0, at - 24), at),
            after: line.text.slice(at + len, at + len + 24),
          },
          rect: [x0, y0, x1, y1],
          origin: [ox, oy],
          matrix: st.matrix,
          width: Math.max(width, 0),
          fontName: st.fontName,
          size: st.size,
          colorOp: st.colorOp,
          cssColor: st.cssColor,
          pageW: page.w,
          pageH: page.h,
        });
        at = hay.indexOf(needle, at + len);
      }
    }
  });
  return { matches, hasText: an.hasText, truncated };
}

const KNOWN_SANS = /sans|roboto|arial|helvet|calibri|verdana|tahoma|segoe|lato|inter|montserrat|poppins|ubuntu|nunito|raleway|oswald|gotham|futura|avenir|myriad|frutiger|univers|gill|trebuchet|franklin|din\b|proxima|barlow|rubik|karla|manrope|mulish|quicksand|cabin|arimo|carlito/i;
const KNOWN_SERIF = /times|georgia|garamond|cambria|serif|roman|bookman|palatino|baskerville|caslon|minion|merriweather|playfair|lora|tinos|caladea|gelasio/i;

function base14Name(fontName: string, flags: { mono: boolean; serif: boolean; bold: boolean; italic: boolean }) {
  const bold = flags.bold || /bold|black|heavy|semibold|demi/i.test(fontName);
  const italic = flags.italic || /italic|oblique/i.test(fontName);
  if (flags.mono || /courier|mono|consol/i.test(fontName))
    return 'Courier' + (bold && italic ? '-BoldOblique' : bold ? '-Bold' : italic ? '-Oblique' : '');
  // The serif flag inside PDFs is often wrong (Roboto subsets claim it), so a known family name wins
  const serif = KNOWN_SANS.test(fontName) ? false : (KNOWN_SERIF.test(fontName) || flags.serif);
  if (serif)
    return 'Times' + (bold && italic ? '-BoldItalic' : bold ? '-Bold' : italic ? '-Italic' : '-Roman');
  return 'Helvetica' + (bold && italic ? '-BoldOblique' : bold ? '-Bold' : italic ? '-Oblique' : '');
}

/**
 * Applies every edit to a fresh copy of the source PDF: the original glyphs are removed from the
 * page content and the replacement is drawn at the same baseline with the same font matrix and colour.
 */
export async function applyTextEdits(
  source: ArrayBuffer,
  edits: TextReplacement[],
  fontProvider?: FontProvider
): Promise<{ buffer: ArrayBuffer; results: Record<string, EditResult> }> {
  const mupdf = await loadMupdf();
  const an = await getAnalysis(source);
  const doc = mupdf.Document.openDocument(new Uint8Array(source.slice(0)), 'application/pdf') as import('mupdf').PDFDocument;
  const results: Record<string, EditResult> = {};

  try {
    const byPage = new Map<number, TextReplacement[]>();
    for (const e of edits) {
      if (!byPage.has(e.pageIndex)) byPage.set(e.pageIndex, []);
      byPage.get(e.pageIndex)!.push(e);
    }

    // Embedded font objects, looked up per page before anything is modified
    const embedded = new Map<string, import('mupdf').Font>();
    const pageObjs = new Map<number, import('mupdf').PDFPage>();
    for (const pageIndex of byPage.keys()) {
      const page = doc.loadPage(pageIndex);
      pageObjs.set(pageIndex, page);
      const dev = new mupdf.Device({
        fillText(text) {
          text.walk({
            showGlyph(font) {
              const n = font.getName();
              if (!embedded.has(n)) embedded.set(n, font);
            },
          });
        },
      });
      page.runPageContents(dev, mupdf.Matrix.identity);
      dev.close();
    }

    // A subset font only reliably holds the glyphs the document already draws with it
    const embeddedGid = (fontName: string, cp: number): number => {
      const known = an.glyphs.get(fontName)?.get(cp);
      if (known) return known;
      const font = embedded.get(fontName);
      if (font && !SUBSET_PREFIX.test(fontName)) return font.encodeCharacter(cp);
      return 0;
    };
    const missingIn = (e: TextReplacement) =>
      [...new Set(Array.from(e.replacement))].filter(c => c !== ' ' && !embeddedGid(e.fontName, c.codePointAt(0)!));

    const providedFonts = new Map<string, { font: import('mupdf').Font; info: ProvidedFont } | null>();
    if (fontProvider) {
      // One request per font, covering every character its replacements will draw
      const wanted = new Map<string, Set<string>>();
      for (const e of edits) {
        if (!missingIn(e).length) continue;
        if (!wanted.has(e.fontName)) wanted.set(e.fontName, new Set());
        for (const ch of Array.from(e.replacement)) wanted.get(e.fontName)!.add(ch);
      }
      for (const [name, chars] of wanted) {
        let entry: { font: import('mupdf').Font; info: ProvidedFont } | null = null;
        try {
          const info = await fontProvider(cleanFontName(name), [...chars].join(''));
          if (info) entry = { font: new mupdf.Font(info.label, info.data), info };
        } catch {
          entry = null;
        }
        providedFonts.set(name, entry);
      }
    }

    const fontRefs = new Map<string, { ref: import('mupdf').PDFObject; resName: string }>();
    let addedFullFont = false;

    for (const [pageIndex, pageEdits] of byPage) {
      const page = pageObjs.get(pageIndex)!;

      for (const e of pageEdits) {
        const [x0, y0, x1, y1] = e.rect;
        const h = y1 - y0;
        const insetX = Math.min(0.4, (x1 - x0) / 4);
        const annot = page.createAnnotation('Redact');
        // Inset so glyphs that merely touch the match (neighbours, adjacent lines) survive
        annot.setRect([x0 + insetX, y0 + h * 0.3, x1 - insetX, y1 - h * 0.3]);
      }
      page.applyRedactions(false, mupdf.PDFPage.REDACT_IMAGE_NONE, mupdf.PDFPage.REDACT_LINE_ART_NONE, mupdf.PDFPage.REDACT_TEXT_REMOVE);

      const inv = mupdf.Matrix.invert(page.getTransform());
      const pageObj = page.getObject();
      let res = pageObj.getInheritable('Resources');
      if (res.isNull()) {
        res = doc.newDictionary();
        pageObj.put('Resources', res);
      }
      let fontDict = res.get('Font');
      if (fontDict.isNull()) {
        fontDict = doc.newDictionary();
        res.put('Font', fontDict);
      }

      let ops = '';
      for (const e of pageEdits) {
        const cps = Array.from(e.replacement, c => c.codePointAt(0)!);
        const missing = missingIn(e);
        const own = embedded.get(e.fontName);

        let font: import('mupdf').Font;
        let fontMode: EditResult['fontMode'];
        let fontKey: string;
        let gidOf: (cp: number) => number;
        const provided = missing.length ? providedFonts.get(e.fontName) ?? null : null;
        const system = provided?.font;
        if (!missing.length && own) {
          font = own; fontMode = 'original'; fontKey = e.fontName;
          gidOf = cp => embeddedGid(e.fontName, cp);
        } else if (system && cps.every(cp => cp === 32 || system.encodeCharacter(cp))) {
          font = system; fontMode = provided!.info.kind; fontKey = `${provided!.info.kind}:${e.fontName}`;
          gidOf = cp => system.encodeCharacter(cp);
          addedFullFont = true;
        } else {
          const name = base14Name(e.fontName, {
            mono: !!own?.isMono(), serif: !!own?.isSerif(), bold: !!own?.isBold(), italic: !!own?.isItalic(),
          });
          const sub = new mupdf.Font(name);
          font = sub; fontMode = 'substitute'; fontKey = `base14:${name}`;
          gidOf = cp => sub.encodeCharacter(cp);
        }

        const [a, b, c, d] = e.matrix;
        const xs = Math.hypot(a, b) || 1;
        const spaceGid = gidOf(32);
        const spaceAdv = spaceGid ? font.advanceGlyph(spaceGid, 0) : 0.28;

        // TJ array: hex glyph runs, with numeric gaps where the font has no space glyph
        let tj = '';
        let run = '';
        let widthEm = 0;
        const flush = () => { if (run) { tj += `<${run}>`; run = ''; } };
        for (const cp of cps) {
          const gid = gidOf(cp);
          if (!gid && cp === 32) {
            flush();
            tj += ` ${num(-spaceAdv * 1000)} `;
            widthEm += spaceAdv;
          } else {
            run += gid.toString(16).padStart(4, '0');
            widthEm += font.advanceGlyph(gid, 0);
          }
        }
        flush();

        const naturalW = widthEm * xs;
        const k = e.squeeze && naturalW > e.width && naturalW > 0 ? e.width / naturalW : 1;
        const newWidth = naturalW * k;
        const shift = e.align === 'center' ? (e.width - newWidth) / 2 : e.align === 'right' ? e.width - newWidth : 0;
        const ux = a / xs, uy = b / xs;
        const bx = e.origin[0] + ux * shift;
        const by = e.origin[1] + uy * shift;

        // Bounds of the new text: baseline run extended by ascent/descent along the glyph "up" axis
        const up = Math.hypot(c, d) || 1;
        const vx = c / up, vy = d / up;
        const asc = e.size * 0.8, desc = e.size * 0.25;
        const corners = [
          [bx + vx * asc, by + vy * asc], [bx - vx * desc, by - vy * desc],
          [bx + ux * newWidth + vx * asc, by + uy * newWidth + vy * asc],
          [bx + ux * newWidth - vx * desc, by + uy * newWidth - vy * desc],
        ];
        results[e.id] = {
          fontMode,
          fontLabel: fontMode === 'substitute' ? font.getName()
            : fontMode === 'original' ? cleanFontName(e.fontName) : provided!.info.label,
          standIn: fontMode === 'web' && provided!.info.standIn,
          missing: missing.join(''),
          newWidth,
          overflow: newWidth - e.width,
          rect: [
            Math.min(...corners.map(p => p[0])), Math.min(...corners.map(p => p[1])),
            Math.max(...corners.map(p => p[0])), Math.max(...corners.map(p => p[1])),
          ],
        };

        if (!tj) continue;
        let entry = fontRefs.get(fontKey);
        if (!entry) {
          entry = { ref: doc.addFont(font), resName: `PPF${fontRefs.size}` };
          fontRefs.set(fontKey, entry);
        }
        fontDict.put(entry.resName, entry.ref);
        const fitz: Mat = [a * k, b * k, c, d, bx + e.dx, by + e.dy];
        const user = mupdf.Matrix.concat(fitz, inv);
        ops += `q BT ${e.colorOp} /${entry.resName} 1 Tf ${user.map(num).join(' ')} Tm [${tj}] TJ ET Q\n`;
      }

      if (ops) {
        // Wrap the existing content in q/Q so its graphics state cannot leak into the new text
        const contents = pageObj.get('Contents');
        const arr = doc.newArray();
        arr.push(doc.addStream('q\n', {}));
        if (contents.isArray()) contents.forEach(item => arr.push(item));
        else if (!contents.isNull()) arr.push(contents);
        arr.push(doc.addStream(`\nQ\n${ops}`, {}));
        pageObj.put('Contents', arr);
      }
    }

    if (addedFullFont) {
      try { doc.subsetFonts(); } catch { /* keep the full font rather than fail the edit */ }
    }
    const out = doc.saveToBuffer('compress,garbage=2').asUint8Array();
    const buffer = new ArrayBuffer(out.byteLength);
    new Uint8Array(buffer).set(out);
    return { buffer, results };
  } finally {
    doc.destroy();
  }
}

// ── Full fonts from this computer (Chromium Local Font Access API) ──

interface LocalFont { postscriptName: string; fullName: string; family: string; style: string; blob(): Promise<Blob> }
let localFonts: Promise<Map<string, LocalFont>> | null = null;
const fontKey = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');

/** Call from a click handler: the browser only grants font access after a user gesture. */
export function primeSystemFonts(): void {
  const query = (window as any).queryLocalFonts as undefined | (() => Promise<LocalFont[]>);
  if (localFonts || !query) return;
  localFonts = query.call(window)
    .then(list => {
      const map = new Map<string, LocalFont>();
      for (const f of list) {
        for (const k of [f.postscriptName, f.fullName, `${f.family} ${f.style}`]) {
          const key = fontKey(k);
          if (key && !map.has(key)) map.set(key, f);
        }
      }
      return map;
    })
    .catch(() => { localFonts = null; return new Map<string, LocalFont>(); });
}

/** True when reading installed fonts will not raise a permission prompt. */
async function fontAccessGranted(): Promise<boolean> {
  if (navigator.userAgent.includes('Electron')) return true;
  try {
    const status = await navigator.permissions.query({ name: 'local-fonts' as PermissionName });
    return status.state === 'granted';
  } catch {
    return false;
  }
}

export const systemFontProvider: FontProvider = async (name, chars) => {
  if (!localFonts && await fontAccessGranted()) primeSystemFonts();
  if (!localFonts) return null;
  void chars;
  const map = await localFonts;
  const key = fontKey(name);
  const hit = map.get(key) ?? map.get(key.replace(/(mt|ps|psmt)$/, '')) ?? map.get(`${key}regular`);
  if (!hit) return null;
  return {
    data: new Uint8Array(await (await hit.blob()).arrayBuffer()),
    kind: 'system',
    label: hit.fullName || name,
    standIn: false,
  };
};

// ── Open fonts downloaded on demand (Fontsource files served by jsDelivr) ──
// Only the font family name leaves the browser; nothing from the document itself is sent.

const FONT_CDN = 'https://cdn.jsdelivr.net/fontsource/fonts';
/** Families the built-in base-14 fonts already match in metrics: no download needed. */
const BUILTIN_FAMILY = /^(arial|helvetica|times|courier|symbol|zapfdingbats)/;
/** Proprietary families with an open, metric-compatible equivalent. */
const STAND_INS: Record<string, { id: string; label: string }> = {
  calibri: { id: 'carlito', label: 'Carlito' },
  cambria: { id: 'caladea', label: 'Caladea' },
  georgia: { id: 'gelasio', label: 'Gelasio' },
};

interface ParsedFontName { words: string[]; weight: number; italic: boolean }

/** "TimesNewRomanPS-BoldItalicMT" → family words [times, new, roman], weight 700, italic. */
export function parseFontName(raw: string): ParsedFontName {
  const words = cleanFontName(raw)
    .replace(/[-_,]+/g, ' ')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z])([A-Z][a-z])/g, '$1 $2')
    .toLowerCase().split(/\s+/).filter(Boolean);
  let weight = 400;
  let italic = false;
  const noise = new Set(['mt', 'ps', 'psmt', 'regular', 'normal', 'std', 'lt']);
  while (words.length > 1) {
    const w = words[words.length - 1];
    const prev = words[words.length - 2];
    if (noise.has(w)) { words.pop(); continue; }
    if (w === 'italic' || w === 'oblique' || w === 'it') { italic = true; words.pop(); continue; }
    if (w === 'bold') {
      words.pop();
      if (prev === 'semi' || prev === 'demi') { weight = 600; words.pop(); }
      else if (prev === 'extra' || prev === 'ultra') { weight = 800; words.pop(); }
      else weight = 700;
      continue;
    }
    if (w === 'light') {
      words.pop();
      if (prev === 'extra' || prev === 'ultra') { weight = 200; words.pop(); }
      else weight = 300;
      continue;
    }
    const single: Record<string, number> = {
      thin: 100, extralight: 200, ultralight: 200, medium: 500, semibold: 600, demibold: 600, demi: 600,
      extrabold: 800, ultrabold: 800, heavy: 800, black: 900,
    };
    if (single[w]) { weight = single[w]; words.pop(); continue; }
    break;
  }
  return { words, weight, italic };
}

function subsetFor(chars: string): string {
  let ext = false;
  for (const ch of Array.from(chars)) {
    const cp = ch.codePointAt(0)!;
    if (cp >= 0x0400 && cp <= 0x04ff) return 'cyrillic';
    if (cp >= 0x0370 && cp <= 0x03ff) return 'greek';
    if ((cp >= 0x0100 && cp <= 0x024f) || (cp >= 0x1e00 && cp <= 0x1eff)) ext = true;
  }
  return ext ? 'latin-ext' : 'latin';
}

const webFontCache = new Map<string, Promise<Uint8Array | null>>();
function fetchFontFile(path: string): Promise<Uint8Array | null> {
  let p = webFontCache.get(path);
  if (!p) {
    p = fetch(`${FONT_CDN}/${path}`)
      .then(async r => (r.ok ? new Uint8Array(await r.arrayBuffer()) : null))
      .catch(() => null);
    webFontCache.set(path, p);
  }
  return p;
}

type WebFontPlan =
  | { status: 'builtin' }
  | { status: 'web'; id: string; label: string; standIn: boolean; weight: number; italic: boolean };

function planWebFont(fontName: string): WebFontPlan {
  const { words, weight, italic } = parseFontName(fontName);
  const key = words.join('');
  if (BUILTIN_FAMILY.test(key)) return { status: 'builtin' };
  const standIn = Object.keys(STAND_INS).find(k => key.startsWith(k));
  if (standIn) return { status: 'web', ...STAND_INS[standIn], standIn: true, weight, italic };
  const label = words.map(w => w[0].toUpperCase() + w.slice(1)).join(' ');
  return { status: 'web', id: words.join('-'), label, standIn: false, weight, italic };
}

export const webFontProvider: FontProvider = async (fontName, chars) => {
  const plan = planWebFont(fontName);
  if (plan.status !== 'web') return null;
  const subset = subsetFor(chars);
  const style = plan.italic ? 'italic' : 'normal';
  // Not every family ships every weight: fall back to the nearest of regular/bold
  const weights = [...new Set([plan.weight, plan.weight >= 600 ? 700 : 400])];
  for (const w of weights) {
    const data = await fetchFontFile(`${plan.id}@latest/${subset}-${w}-${style}.ttf`);
    if (data) return { data, kind: 'web', label: plan.label, standIn: plan.standIn };
  }
  return null;
};

/** The exact font from this computer when allowed, otherwise an open font from the web. */
export const documentFontProvider: FontProvider = async (fontName, chars) =>
  (await systemFontProvider(fontName, chars)) ?? (await webFontProvider(fontName, chars));

export interface FontReport {
  name: string;
  /** downloaded = same family fetched, standin = metric-compatible equivalent fetched,
   *  builtin = covered by a built-in match, none = a lookalike will be used */
  status: 'downloaded' | 'standin' | 'builtin' | 'none';
  label: string;
}

/**
 * Lists the fonts a document's text uses and downloads the ones available as open fonts, so the
 * first replacement does not wait on the network. Returns an empty list for scanned documents.
 */
export async function prefetchDocumentFonts(source: ArrayBuffer): Promise<FontReport[]> {
  const an = await getAnalysis(source);
  if (!an.hasText) return [];
  const names = [...an.glyphs.keys()];
  const report = await Promise.all(names.map(async (raw): Promise<FontReport> => {
    const name = cleanFontName(raw);
    const plan = planWebFont(raw);
    if (plan.status === 'builtin') return { name, status: 'builtin', label: 'Built-in match' };
    const got = await webFontProvider(raw, '');
    if (!got) return { name, status: 'none', label: 'Not available' };
    return { name, status: got.standIn ? 'standin' : 'downloaded', label: got.label };
  }));
  return report.sort((a, b) => a.name.localeCompare(b.name));
}

// ── Bake step ──

export interface BakeReplacementsResult {
  buffer: ArrayBuffer;
  results: Record<string, EditResult>;
  error?: string;
}

/** Stable signature of the replacement set, for deciding when a re-bake is needed. */
export function replacementSignature(pages: ProcessedPage[]): string {
  return JSON.stringify(
    pages
      .filter(p => p.replacements?.length)
      .map(p => ({ i: p.pageIndex, r: p.replacements }))
      .sort((a, b) => a.i - b.i)
  );
}

/**
 * First step of the bake pipeline: runs on the untouched source buffer, because match
 * coordinates were measured there. A failure returns the source unchanged so the rest
 * of the pipeline (and export) still works.
 */
export async function bakeReplacements(source: ArrayBuffer, pages: ProcessedPage[]): Promise<BakeReplacementsResult> {
  const edits = pages.flatMap(p => (p.replacements ?? []).map(r => ({ ...r, pageIndex: p.pageIndex })));
  if (!edits.length) return { buffer: source, results: {} };
  try {
    return await applyTextEdits(source, edits, documentFontProvider);
  } catch (err: any) {
    console.error('Find & replace bake failed:', err);
    return { buffer: source, results: {}, error: err?.message || 'Could not apply the text replacements.' };
  }
}
