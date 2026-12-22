'use strict';

// server.js — A Keystone hook that renders mermaid fences.
//
// Two operations. `describe` introduces the hook and is asked nothing, so it is
// the one exchange no protocol version can change. `transform` returns content
// plus the assets that content references, choosing the asset by the format
// being built.
//
// Node owns the socket instead of socat because one Chromium then serves the
// whole build. mermaid renders in the page rather than through mermaid-cli,
// which launches a browser per invocation.
//
// https://keystone.knight-owl.dev/engine/writing-a-hook/

const net = require('node:net');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const puppeteer = require('puppeteer-core');
const { execFileSync } = require('node:child_process');

// Required, with no default: Keystone settles a language collision by sort order
// over socket filenames, so a name chosen here would take that lever from the
// caller. Checked before main(): a browser start is wasted on a container that
// cannot bind, and main()'s handler answers with a stack rather than a message.
const SOCKET = (process.env.HOOK_SOCKET || '').trim();
if (!SOCKET) {
  process.stderr.write(
    'HOOK_SOCKET is required: the path this hook binds, e.g. /hooks/diagrams.sock\n',
  );
  process.exit(1);
}

const PROTOCOLS = [1];
const TARGETS = ['mermaid'];

// The release tag, stamped in by the build. See identity().
const IMAGE_VERSION = (process.env.IMAGE_VERSION || '').trim();

// PDF takes a raster because the typesetter reads the file itself and cannot
// read SVG; DOCX and ODT take one to avoid depending on the writer's SVG
// handling. EPUB takes SVG, which scales to whatever page the reader is on.
const RASTER_FORMATS = new Set(['pdf', 'docx', 'odt']);
const VECTOR_FORMATS = new Set(['epub']);

// The same split, as `describe` states it: which formats share one answer, and
// nothing about what the answer is. Keystone's cache then recognizes the second
// and third of a group as questions it has already answered, so a book built in
// all three formats renders each diagram once.
//
// Built from the sets above rather than written out again — a format Keystone
// was told shares an answer, and that is answered differently here, would put
// one format's picture in another format's book.
const FORMAT_GROUPS = [[...RASTER_FORMATS], [...VECTOR_FORMATS]];

// Laid out at this width and captured at RASTER_SCALE, a diagram across a
// six-inch text block lands near 400 DPI.
const RASTER_WIDTH = 800;
const RASTER_SCALE = 3;

// The intrinsic width stamped on an SVG. Any value past a reader's text width
// does the job — see withIntrinsicSize.
const NOMINAL_WIDTH = 1600;

// Names books already set, and what draws them since mermaid 13: it gave
// `default` and `dark` new palettes, keeping the old ones as `classic` and
// `classic-dark`, and replaced the dagre engine with `layered`.
const THEME_ALIASES = new Map([
  ['default', 'classic'],
  ['dark', 'classic-dark'],
]);
const LAYOUT_ALIASES = new Map([['dagre', 'layered']]);

// One of the book's settings, from the template's project.conf by way of the
// compose file. Keystone passes it through without knowing what it is: a
// renderer's settings are the renderer's, and nothing in the engine or the
// protocol has a name for them.
//
// Unset and aliases resolve here rather than at each use, so nothing downstream
// can tell the spellings apart; identity() included, where two would cache one
// render under two keys.
//
// The defaults are ours. Left for mermaid to fill in, a value is whatever that
// release picks, and a book restyles on an image bump with nothing naming the
// change.
function bookSetting(name, fallback, aliases = new Map()) {
  const value =
    (process.env[`KEYSTONE_DIAGRAMS_${name}`] || '').trim() || fallback;
  return aliases.get(value) ?? value;
}

const PROJECT_THEME = bookSetting('THEME', 'classic', THEME_ALIASES);
const PROJECT_LOOK = bookSetting('LOOK', 'classic');
const PROJECT_LAYOUT = bookSetting('LAYOUT', 'layered', LAYOUT_ALIASES);

// The font default names a face this image carries. Mermaid's own asks for
// Arimo, Arial and Helvetica, so it would reach the page as whatever fontconfig
// aliases them to, and an EPUB as whatever the reading device has. Naming the
// face pins both.
const PROJECT_FONT = bookSetting('FONT', 'Noto Sans, sans-serif');

// Mermaid ignores a theme, look or layout it does not know and draws its
// default instead, so a typo in any would restyle a whole book in silence.
const THEMES = new Set([
  'classic',
  'classic-dark',
  'base',
  'forest',
  'neutral',
]);
const LOOKS = new Set(['classic', 'handDrawn']);
const LAYOUTS = new Set(['layered', 'elk']);

// There is deliberately no lettering size here. A figure is scaled by the
// container it is placed in, so a size set at render time does not survive to
// the page: mermaid lays a diagram out around its text, and the wider diagram a
// larger size produces is then scaled down further. Measured, a 2.8x change in
// the requested size reached the page as 1.9x, and by a factor that differed per
// diagram. What decides the size on the page is the width the wrapper gives it.
//
// `cssVariables: false` writes literal colors. Mermaid otherwise paints through
// `var()` and `color(from …)`, declared in the root `style` withIntrinsicSize
// strips, and an EPUB reader need not support either.
//
// `minNodeWidth` widens a short label to 120px by default, which widens the
// diagram and so, at the width the wrapper gives it, shrinks its lettering. 0
// fits each node to its text. A gantt has the same trouble at its default 1200:
// 784 is the width its 11px labels were drawn at before mermaid 13.
//
// An architecture edge names the sides it joins, which only `compass` honors;
// the book's layout would otherwise replace it.
function houseStyle() {
  return {
    theme: PROJECT_THEME,
    handDrawn: PROJECT_LOOK === 'handDrawn',
    layout: PROJECT_LAYOUT,
    output: { cssVariables: false },
    themeVariables: { fontFamily: PROJECT_FONT },
    flowchart: { minNodeWidth: 0 },
    state: { minNodeWidth: 0 },
    gantt: { useWidth: 784 },
    architecture: { layout: 'compass' },
  };
}

// What Keystone hashes into its cache key, and never reads — so the shape is
// ours. It has to be identical across runs, and different whenever a block
// would render differently.
//
// The version carries everything else that decides a picture — mermaid,
// Chromium, the raster geometry, the installed fonts — since the image fixes
// those, and an image cannot publish twice under one version
// (scripts/compute-build-matrix.sh).
//
// A `local` build promises neither: it restamps one version over an edited
// server.js. Sending none costs the cache and keeps the renders correct.
function identity() {
  if (!IMAGE_VERSION || IMAGE_VERSION === 'local') return null;
  // Every setting resolves, so this names what was drawn rather than what the
  // project happened to spell out.
  return `${IMAGE_VERSION}/theme=${PROJECT_THEME}/font=${PROJECT_FONT}/look=${PROJECT_LOOK}/layout=${PROJECT_LAYOUT}`;
}

// What is wrong with how this hook was configured, for `describe` to carry.
//
// It belongs there rather than in a transform: the settings come from the
// project that wired the hook in, so they are neither a block's fault nor
// something to discover on the first fence. `describe` is also asked whether or
// not the manuscript holds a diagram, so a book that misconfigured this and
// wrote none still hears about it.
//
// A value mermaid does not know is an error, because it would otherwise be
// ignored and the whole book restyled in silence. A font it cannot resolve is a
// warning: a stack is meant to fall through, and the fallback is legible.
function houseStyleDiagnostics() {
  const diagnostics = [];

  const wrong = (setting, value, kind, allowed) => ({
    problem: `this book sets ${setting} to '${value}', which is not a mermaid ${kind}`,
    choices: [...allowed].sort(),
    remedy: `Set ${setting} in project.conf, or leave it empty.`,
  });

  if (!THEMES.has(PROJECT_THEME)) {
    diagnostics.push({
      severity: 'error',
      ...wrong('KEYSTONE_DIAGRAMS_THEME', PROJECT_THEME, 'theme', THEMES),
    });
  }
  if (!LOOKS.has(PROJECT_LOOK)) {
    diagnostics.push({
      severity: 'error',
      ...wrong('KEYSTONE_DIAGRAMS_LOOK', PROJECT_LOOK, 'look', LOOKS),
    });
  }
  if (!LAYOUTS.has(PROJECT_LAYOUT)) {
    diagnostics.push({
      severity: 'error',
      ...wrong('KEYSTONE_DIAGRAMS_LAYOUT', PROJECT_LAYOUT, 'layout', LAYOUTS),
    });
  }

  const missing = unavailableFonts(PROJECT_FONT);
  if (missing.length) {
    diagnostics.push({
      severity: 'warning',
      problem: 'KEYSTONE_DIAGRAMS_FONT names fonts this renderer does not have',
      offenders: missing,
      effect: 'Diagrams will letter in whatever else that stack resolves to.',
      choices: installedFamilies(),
    });
  }

  return diagnostics;
}

// The weight and width names fontconfig appends to a family.
const WEIGHT_SUFFIX =
  /\s+(Thin|ExtraLight|Light|Medium|SemiBold|Bold|ExtraBold|Black|Condensed|Italic|Oblique)+$/i;

// The font families this image carries, as fontconfig reports them.
//
// Read once and cached: it shells out, and the answer cannot change while the
// container runs.
let families = null;
function installedFamilies() {
  if (families) return families;

  try {
    const listed = execFileSync('fc-list', [':', 'family'], {
      encoding: 'utf8',
    });
    const seen = new Set();
    for (const line of listed.split('\n')) {
      for (const name of line.split(',')) {
        // fontconfig names every weight and width as its own family, so the
        // eight faces of one typeface would otherwise read as eight choices.
        const family = name.trim().replace(WEIGHT_SUFFIX, '').trim();
        if (family) seen.add(family);
      }
    }
    families = [...seen].sort();
  } catch {
    // Without fontconfig there is nothing to check against, and refusing to
    // start over a diagnostic would be worse than not making it.
    families = [];
  }
  return families;
}

// The named families in a CSS stack that this renderer cannot resolve.
//
// Generic families are skipped: they are the fallback the stack exists to reach,
// and fontconfig answers for them whatever is installed.
const GENERIC_FAMILIES = new Set([
  'serif',
  'sans-serif',
  'monospace',
  'cursive',
  'fantasy',
  'system-ui',
  'ui-serif',
  'ui-sans-serif',
  'ui-monospace',
  'ui-rounded',
  'math',
  'emoji',
  'fangsong',
]);

function unavailableFonts(stack) {
  if (!stack) return [];

  const installed = installedFamilies();
  if (!installed.length) return [];

  const lowered = new Set(installed.map((f) => f.toLowerCase()));
  return stack
    .split(',')
    .map((name) => name.trim().replace(/^["']|["']$/g, ''))
    .filter((name) => name && !GENERIC_FAMILIES.has(name.toLowerCase()))
    .filter((name) => !lowered.has(name.toLowerCase()));
}

// Mermaid's own configuration directives. Anything else in `%%{…}%%` is a
// misspelling the format ignores in silence, which is the one thing only this
// hook can catch.
const DIRECTIVES = new Set(['init', 'initialize']);

// The id mermaid keys a diagram's CSS to, and so what withBackground's rule
// must select.
const ELEMENT_ID = 'ks-diagram';

// ── Reading the block ────────────────────────────────────────────────

// A refusal the author should see, as opposed to a fault in this hook.
//
// It carries the diagnostic object the reply sends. `message` is set from
// `problem` so an unexpected stack still reads.
class Refused extends Error {
  constructor(diagnostic) {
    super(diagnostic.problem);
    this.diagnostic = diagnostic;
  }
}

// Mermaid's own frontmatter, which is where a diagram states its title. The
// title becomes the image's alt text: a caption is the format's to name, and
// Keystone parses nothing inside the block.
//
// It is escaped on the way out, because the reply is markdown: a title holding
// a bracket or a backtick would otherwise close the image early and reach the
// book as literal text, taking the figure's width and identifier with it.
function readTitle(content) {
  const block = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*\r?\n/.exec(content);
  if (!block) return null;

  const title = /^title:[ \t]*(.+?)[ \t]*$/m.exec(block[1]);
  if (!title) return null;

  const bare = title[1].replace(/^(["'])([\s\S]*)\1$/, '$2');
  return bare.replace(/([\\`[\]])/g, '\\$1');
}

// Blank the title out of the frontmatter before rendering.
//
// Keystone owns the caption: the title comes back as the image's alt text and
// the figure handler sets it below the picture. Mermaid would otherwise also
// draw it inside the diagram, so the book carries it twice, in two typefaces.
//
// The line is emptied rather than removed. Mermaid's parse errors are
// positioned by line, and dropping one here would shift every number reported
// after it away from the block the author is looking at.
function withoutTitle(content) {
  const block = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*\r?\n/.exec(content);
  if (!block) return content;

  const blanked = block[0].replace(/^title:[ \t]*.*$/m, '');
  return blanked + content.slice(block[0].length);
}

// Refuse a directive mermaid will not act on. Mermaid ignores an unknown one
// silently, so a typo produces a diagram that renders and is quietly wrong.
function checkDirectives(content) {
  const lines = content.split('\n');

  for (let index = 0; index < lines.length; index += 1) {
    const found = /%%\{\s*(?:"([^"]+)"|'([^']+)'|([A-Za-z_][\w-]*))\s*:/.exec(
      lines[index],
    );
    if (!found) continue;

    const name = found[1] || found[2] || found[3];
    if (DIRECTIVES.has(name)) continue;

    throw new Refused({
      problem: `unknown directive '${name}' on line ${index + 1}`,
      choices: [...DIRECTIVES],
      because: 'Mermaid ignores anything else without saying so.',
    });
  }
}

// A mermaid failure, carried out of the page. An error crossing evaluate() keeps
// only its message, and the line and code are what refusalFrom() reads.
class MermaidFailure extends Error {
  constructor({ message, code, line }) {
    super(message);
    this.code = code;
    this.line = line;
  }
}

// Mermaid's syntax errors carry a caret drawing meant for a terminal. What is
// worth keeping is the position, which counts from the top of the block, and the
// author's own line is a better way to show it.
//
// Wherever a translation replaces mermaid's words, `verbatim` carries them as
// they arrived — beside the translation rather than instead of it. The one
// exception is below: "No diagram type detected" says nothing the sentence
// standing in for it does not.
//
// The last branch is any other throw out of renderSvg, which is not always
// mermaid's — a detached node or a dead execution context arrives here too. It
// names no culprit for that reason; `verbatim` is what says who spoke.
function refusalFrom(cause, content) {
  const verbatim = String(cause?.message ?? cause);

  if (/No diagram type detected/i.test(verbatim)) {
    return {
      problem: 'no diagram type on the first line',
      because:
        "A mermaid block opens with its type — 'flowchart LR', 'sequenceDiagram', 'gantt'.",
    };
  }

  if (cause?.code === 'SYNTAX') {
    const source = content.split('\n')[cause.line - 1];
    if (source === undefined) {
      return { problem: 'mermaid could not parse this diagram', verbatim };
    }
    const quoted = source.trim() ? `'${source.trim()}'` : 'this line';
    return {
      problem: `line ${cause.line}: mermaid could not parse ${quoted}`,
      verbatim,
    };
  }

  return { problem: 'this diagram did not render', verbatim };
}

// ── Rendering ────────────────────────────────────────────────────────

let browser = null;
let renderPage = null;
let rasterPage = null;
let server = null;

// Connections whose request has not ended. stop() drops them: there is no
// render to drain, and an idle one would hold server.close() until SIGKILL.
const unread = new Set();

// Renders run one at a time.
//
// The two pages above are shared, and a render is several round trips to one of
// them — set the content, size it, find the node, capture it. Two in flight
// interleave: the second replaces the page while the first is still reading it,
// and the first comes back as another block's picture or as "Node is detached
// from document". Keystone drives this serially, one connection per block, but
// nothing about a socket says one caller at a time and this image is publishable
// on its own.
//
// The chain is never left rejected, so one failed render does not strand the
// renders queued behind it.
let pending = Promise.resolve();

function serialize(work) {
  const done = pending.then(work, work);
  pending = done.then(
    () => {},
    () => {},
  );
  return done;
}

const MERMAID_BASE = { startOnLoad: false, securityLevel: 'strict' };

// One render, and the background its theme resolved to.
//
// The theme comes back from mermaid rather than from the book's settings,
// because an `init` directive in the block overrides the theme asked for — so
// what was rendered is the only reliable account of what was rendered.
async function renderSvg(content, style) {
  const outcome = await renderPage.evaluate(
    async (source, config, elementId) => {
      const { mermaid } = window;
      try {
        mermaid.initialize(config);
        const { config: resolved } = await mermaid.prepare(source);
        const { svg, warnings } = await mermaid.render(elementId, source);
        const { theme, themeVariables } = resolved;
        const override = themeVariables?.background;
        return { svg, warnings, theme, override };
      } catch (cause) {
        const { message, code, line } = cause;
        return { failure: { message: message ?? String(cause), code, line } };
      }
    },
    content,
    { ...MERMAID_BASE, ...style },
    ELEMENT_ID,
  );
  if (outcome.failure) throw new MermaidFailure(outcome.failure);

  const background = await themeBackground(outcome.theme, outcome.override);
  const { svg, warnings } = outcome;
  return { svg, warnings, background };
}

// The background of a theme, or the block's override of it. No other variable
// moves it, and one that recolors edge labels would hide it from the read below.
//
// No API returns it. An edge label is filled with it, so a one-label flowchart
// under that theme names it, as the fallback of the documented
// `--mermaid-background` variable.
async function themeBackground(theme, override) {
  const themeVariables = override ? { background: override } : {};
  const swatch = await renderPage.evaluate(
    async (config) => {
      window.mermaid.initialize(config);
      const { svg } = await window.mermaid.render(
        'ks-swatch',
        'flowchart LR\n  A -->|x| B',
      );
      return svg;
    },
    { ...MERMAID_BASE, theme, themeVariables },
  );

  const found = /--mermaid-background,((?:[^()]|\([^()]*\))+)\)/.exec(swatch);
  if (!found) throw new Error('mermaid no longer names its theme background');
  return found[1];
}

// Give the SVG an intrinsic size, large enough to fill the figure it is put in.
//
// Two things make this necessary. Keystone hands the reader an `<img>` whose
// source is the SVG, and an `<img>` is laid out from the file's intrinsic width
// and height — CSS written inside the file styles its contents, never the box
// the reader gives it. And the stylesheet caps a figure's image at the
// container rather than stretching it, which is right for a photograph, whose
// pixels run out.
//
// A diagram's pixels do not. Mermaid's natural width is a product of its font
// metrics — a four-label flowchart comes out a couple of hundred pixels wide —
// and honoring that would leave `width=80%` sizing a container around a
// picture that ignored it, with the caption shrink-wrapped to the picture. It
// would also disagree with the same book's PDF, where the raster does fill.
//
// So the width is nominal rather than natural: wide enough that the cap always
// binds, which makes the author's `width` the thing that decides, in every
// format. The height follows the viewBox, so nothing is stretched.
function withIntrinsicSize(svg) {
  const box = /viewBox="([\d.-]+) ([\d.-]+) ([\d.]+) ([\d.]+)"/.exec(svg);
  if (!box) return svg;

  const ratio = Number(box[4]) / Number(box[3]);
  const height = Math.round(NOMINAL_WIDTH * ratio);

  return svg
    .replace(/^(<svg\b[^>]*?)\swidth="[^"]*"/, '$1')
    .replace(/^(<svg\b[^>]*?)\sheight="[^"]*"/, '$1')
    .replace(/^(<svg\b[^>]*?)\sstyle="[^"]*"/, '$1')
    .replace(/^<svg\b/, `<svg width="${NOMINAL_WIDTH}" height="${height}"`);
}

// Paint the diagram's own background into the SVG, opaquely.
//
// Mermaid draws none, and the page behind an EPUB figure is the reader's to
// theme: unpainted, a light palette's strokes vanish under night mode.
function withBackground(diagram) {
  return diagram.svg.replace(
    /^<svg\b[^>]*>/,
    `$&<style>#${ELEMENT_ID}{background-color:${diagram.background}}</style>`,
  );
}

// Rasterize an SVG.
//
// Mermaid sizes an SVG to the diagram's natural extent, which for a small
// flowchart is a couple of hundred pixels — laid out across a six-inch text
// block that is nowhere near print resolution. The source is vector, so the
// size it is drawn at is free: it is laid out at RASTER_WIDTH and captured at
// RASTER_SCALE, which puts any diagram near 400 DPI wherever the author places
// it. The height follows the viewBox, so nothing is stretched. Returns base64:
// the bytes type puppeteer returns varies by Node version.
async function rasterize(diagram) {
  await rasterPage.setContent(
    `<!doctype html><html><body style="margin:0;background:${diagram.background}">${diagram.svg}</body></html>`,
    { waitUntil: 'load' },
  );

  const sized = await rasterPage.evaluate((width) => {
    const svgElement = document.querySelector('svg');
    if (!svgElement) return false;

    const box = svgElement.viewBox.baseVal;
    const ratio = box?.width ? box.height / box.width : 1;
    svgElement.setAttribute('width', String(width));
    svgElement.setAttribute('height', String(Math.round(width * ratio)));
    svgElement.style.maxWidth = 'none';
    return true;
  }, RASTER_WIDTH);
  if (!sized) throw new Error('the rendered SVG did not reach the raster page');

  const element = await rasterPage.$('svg');
  return element.screenshot({
    type: 'png',
    omitBackground: false,
    encoding: 'base64',
  });
}

// The warnings that mean a setting in the block did nothing. The rest are about
// the drawing, which is there to be looked at.
const IGNORED_SETTING =
  /^(CONFIG_(REMOVED|MOVED|UNKNOWN|SECURE)_KEY|LOOK_REMOVED|THEME_VARIABLE_DROPPED|THEME_UNAVAILABLE|LAYOUT_UNKNOWN|INVALID_DIRECTIVE|\w+_CONFIG_(INVALID|IGNORED))$/;

// Whether an ignored setting asks for what is drawn anyway. A warning does not
// carry the value, so the block is read for one that differs.
function isMoot(warning, content) {
  if (warning.path === 'html') {
    return !/htmlLabels["']?\s*:\s*["']?true/.test(content);
  }
  if (warning.code === 'LOOK_REMOVED' && PROJECT_LOOK === 'classic') {
    return !/\blook["']?\s*:\s*["']?(?!classic\b)\w/.test(content);
  }
  return false;
}

// Refuse a block whose settings mermaid ignored. It draws the diagram and only
// warns, and a reply carries an asset or a message, never both: rendering would
// leave the author a wrong picture and no word of why.
function checkSettings(warnings, content) {
  const ignored = warnings.filter(
    (warning) =>
      IGNORED_SETTING.test(warning.code) && !isMoot(warning, content),
  );
  if (!ignored.length) return;

  const remedies = ['Correct or remove it.'];
  if (ignored.some((warning) => warning.code === 'LOOK_REMOVED')) {
    remedies.push(
      "For a plain diagram in a hand-drawn book, set 'handDrawn: false'.",
    );
  }
  throw new Refused({
    problem: 'mermaid ignored a setting in this block',
    verbatim: ignored.map((warning) => warning.message).join('\n'),
    remedy: remedies.join(' '),
  });
}

// Refuse a diagram that points at an image instead of carrying it. Nothing here
// or in an EPUB's `<img>` can fetch one, and mermaid draws a blank in its place.
function checkImages(svg) {
  const found = /<image\b[^>]*\shref="(?!data:)([^"]*)"/i.exec(svg);
  if (!found) return;

  throw new Refused({
    problem: 'this diagram draws an image from outside the block',
    offenders: [found[1].replaceAll('&amp;', '&')],
    because: 'The renderer has no network.',
    remedy: 'Embed the image as a data: URI.',
  });
}

// ── The protocol ─────────────────────────────────────────────────────

async function transform(request) {
  const content = String(request.content ?? '');
  checkDirectives(content);

  // No title, no alt text: Pandoc builds a figure's caption out of it, so a
  // stand-in would caption every untitled diagram with the word "Diagram".
  const alt = readTitle(content) || '';
  const raster = RASTER_FORMATS.has(request.format);

  const drawable = withoutTitle(content);

  let diagram;
  try {
    diagram = await renderSvg(drawable, houseStyle());
  } catch (cause) {
    throw new Refused(refusalFrom(cause, content));
  }
  checkSettings(diagram.warnings, content);
  checkImages(diagram.svg);

  let reply;
  if (raster) {
    const png = await rasterize(diagram);
    reply = {
      body: `![${alt}](diagram.png)`,
      assets: [
        {
          name: 'diagram.png',
          media_type: 'image/png',
          data: png,
        },
      ],
    };
  } else {
    const svg = withIntrinsicSize(withBackground(diagram));
    reply = {
      body: `![${alt}](diagram.svg)`,
      assets: [
        {
          name: 'diagram.svg',
          media_type: 'image/svg+xml',
          data: Buffer.from(svg, 'utf8').toString('base64'),
        },
      ],
    };
  }

  process.stderr.write(
    `rendered a ${raster ? 'raster' : 'vector'} for '${request.format}'\n`,
  );
  return reply;
}

async function answer(request) {
  if (request.op === 'describe') {
    const reply = {
      protocols: PROTOCOLS,
      targets: TARGETS,
      formats: FORMAT_GROUPS,
    };
    const stamp = identity();
    if (stamp) reply.identity = stamp;
    const diagnostics = houseStyleDiagnostics();
    if (diagnostics.length) reply.diagnostics = diagnostics;
    return reply;
  }

  if (request.op === 'transform') {
    return serialize(() => transform(request));
  }

  // Nothing else exists in protocol 1. Saying so beats a silent empty reply,
  // which would reach the author as "returned no body".
  return {
    error: { problem: `this hook does not know the operation '${request.op}'` },
  };
}

// ── Listening ────────────────────────────────────────────────────────

// mermaid-max is mermaid with ELK and the hand-drawn look registered. Its browser
// build is ES modules that load in parts, which a page imports only from an
// origin, so the render page gets one answered from disk. `.invalid` never
// resolves, and anything else the page asks for is refused.
const MERMAID_ENTRY = require.resolve(
  '@mermaid-js/mermaid-max/dist/mermaid-max.esm.min.mjs',
);
const MERMAID_ORIGIN = 'http://mermaid.invalid';

async function serveMermaid(page) {
  await page.setRequestInterception(true);
  page.on('request', async (request) => {
    const { origin, pathname } = new URL(request.url());
    if (origin !== MERMAID_ORIGIN) return request.abort();
    if (pathname === '/') {
      return request.respond({
        contentType: 'text/html',
        body: '<!doctype html><html><body></body></html>',
      });
    }
    try {
      const file = path.join(path.dirname(MERMAID_ENTRY), pathname);
      const body = await fs.promises.readFile(file);
      return request.respond({ contentType: 'text/javascript', body });
    } catch {
      return request.respond({ status: 404 });
    }
  });
}

async function main() {
  browser = await puppeteer.launch({
    executablePath: process.env.PUPPETEER_EXECUTABLE_PATH,
    // The container is the sandbox: no network, a read-only root, every
    // capability dropped. Chromium's own sandbox needs capabilities this image
    // deliberately does not have.
    args: [
      '--no-sandbox',
      '--disable-dev-shm-usage',
      '--disable-gpu',
      `--user-data-dir=${path.join(process.env.HOME || '/tmp', 'chromium')}`,
    ],
    // stop() owns these. Puppeteer's SIGTERM kills Chromium and leaves the
    // server listening, so every request fails until Docker's SIGKILL.
    handleSIGTERM: false,
    handleSIGINT: false,
    handleSIGHUP: false,
  });

  renderPage = await browser.newPage();
  await serveMermaid(renderPage);
  await renderPage.goto(MERMAID_ORIGIN);
  await renderPage.evaluate(
    async (entry) => {
      window.mermaid = (await import(entry)).default;
    },
    `/${path.basename(MERMAID_ENTRY)}`,
  );

  rasterPage = await browser.newPage();
  await rasterPage.setViewport({
    width: 1200,
    height: 900,
    deviceScaleFactor: RASTER_SCALE,
  });

  // A stop during startup found no server to close.
  if (stopping) return;

  // A socket left by a hard kill would otherwise refuse every connection.
  fs.rmSync(SOCKET, { force: true });

  // allowHalfOpen, because the exchange is one round trip: Keystone writes the
  // request and half-closes to mark its end. Without this Node closes the whole
  // socket when the readable side ends, and the reply is written to a socket
  // that is already gone.
  server = net.createServer({ allowHalfOpen: true }, (connection) => {
    const chunks = [];
    unread.add(connection);
    connection.on('close', () => unread.delete(connection));
    connection.on('data', (chunk) => chunks.push(chunk));

    // Keystone writes the request and half-closes, so end is the whole request.
    connection.on('end', async () => {
      unread.delete(connection);
      let reply;
      try {
        reply = await answer(
          JSON.parse(Buffer.concat(chunks).toString('utf8')),
        );
      } catch (cause) {
        reply =
          cause instanceof Refused
            ? { error: cause.diagnostic }
            : {
                error: {
                  problem: 'this hook failed to render the block',
                  // `?? cause` because a thrown non-Error has no message, and
                  // the word 'undefined' behind Keystone's quote bar reads as
                  // something the renderer said.
                  verbatim: String(cause?.message ?? cause),
                },
              };
      }
      connection.end(JSON.stringify(reply));
    });

    connection.on('error', (cause) => {
      process.stderr.write(`connection failed: ${cause.message}\n`);
    });
  });

  server.listen(SOCKET, () => {
    // Keystone connects as whichever user ran the build, never as this one.
    fs.chmodSync(SOCKET, 0o666);
    process.stderr.write(`listening on ${SOCKET}\n`);
  });
}

// ── Stopping ─────────────────────────────────────────────────────────

// Drains before closing the browser: a render cut short reaches the author as a
// hook that did not answer. Docker's SIGKILL bounds a render that never ends.
let stopping = false;

async function stop(signal) {
  const code = 128 + os.constants.signals[signal];
  if (stopping) {
    // process.exit skips the unlink server.close() does, and a stale socket on
    // the shared volume passes the healthcheck before the next start clears it.
    fs.rmSync(SOCKET, { force: true });
    process.exit(code);
  }
  stopping = true;
  process.stderr.write(`${signal}: stopping\n`);

  try {
    if (server) {
      const closed = new Promise((resolve) => server.close(resolve));
      for (const connection of unread) connection.destroy();
      await closed;
    }
    await browser?.close();
  } finally {
    process.exit(code);
  }
}

for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
  process.on(signal, () => stop(signal));
}

main().catch((cause) => {
  process.stderr.write(`${cause?.stack}\n`);
  // A stop during startup closes the browser under main(); stop() exits.
  if (!stopping) process.exit(1);
});
