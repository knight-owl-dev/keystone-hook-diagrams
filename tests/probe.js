'use strict';

// probe.js — Verify the keystone-hook-diagrams image over its own protocol.
//
// The checks here read what comes back from a render, because nothing cheaper
// proves this image works. It is a service, so there is no `--version` to ask,
// and `describe` answers from constants — it touches neither mermaid nor
// Chromium, and succeeds on an image with no browser and no fonts.
//
// What can break lives past it: the `--mermaid-background` fallback a theme's
// background is read from, the `viewBox` attribute withIntrinsicSize matches. The
// last has no error path — a mermaid bump that reorders SVG attributes returns
// the SVG unchanged and mis-sizes every figure in the book.
//
// Runs inside the container over the socket; node builtins only.
//
// Usage: node probe.js [render|no-diagnostics|font-warning|labels]

const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

// Told the path, never guessing it: docker exec inherits the container's
// environment, so this is the same value the hook bound. A fallback would turn a
// renamed socket into a bare ENOENT on connect.
const SOCKET = (process.env.HOOK_SOCKET || '').trim();
if (!SOCKET) {
  console.error('HOOK_SOCKET is required: the path the hook bound');
  process.exit(1);
}

const MODE = process.argv[2] || 'render';

// The renderer lays out at 800 and captures at 3x; the SVG carries a nominal
// intrinsic width. Both are server.js constants, restated here so a change to
// either has to be deliberate.
const RASTER_WIDTH = 2400;
const NOMINAL_WIDTH = 1600;

const RASTER_FORMATS = ['pdf', 'docx', 'odt'];
const VECTOR_FORMATS = ['epub'];

// The brackets are the test: a title is escaped on the way out, because an
// unescaped one closes the markdown image early. The word is distinctive so its
// absence from the render means the title was blanked, not merely unmatched.
//
// The line break is the other test: an HTML label serializes it as a bare
// `<br>`, which breaks the SVG as XML.
const TITLE = 'Zebra [A] Marmalade';
const DIAGRAM = `---
title: ${TITLE}
---
flowchart LR
  A["Start<br/>here"] --> B[Finish]
`;

// The mistake an author actually makes: `theme` is a key inside `init`, not a
// directive of its own.
const UNKNOWN_DIRECTIVE = `%%{ theme: 'dark' }%%
flowchart LR
  A --> B
`;

// An arrow mermaid's grammar has no rule for, under frontmatter: a count from
// the diagram alone would call line 5 line 2.
const UNPARSABLE = `---
title: Broken
---
flowchart LR
  A -->< B
`;
const UNPARSABLE_FAULT = "line 5: mermaid could not parse 'A -->< B'";

// ── Reporting ────────────────────────────────────────────────────────

let failed = 0;

function report(ok, name, detail) {
  console.log(`  ${ok ? 'OK  ' : 'FAIL'}  ${name}  ${detail ?? ''}`.trimEnd());
  if (!ok) failed = 1;
}

function expect(condition, message) {
  if (!condition) throw new Error(message);
}

async function check(name, fn) {
  try {
    report(true, name, await fn());
  } catch (cause) {
    report(false, name, cause?.message);
  }
}

// ── The wire ─────────────────────────────────────────────────────────

// One request, one reply. Keystone writes and half-closes, so this does too —
// the server reads to end-of-stream, which never arrives if the socket stays
// writable.
function ask(request) {
  return new Promise((resolve, reject) => {
    const connection = net.createConnection(SOCKET);
    const chunks = [];

    connection.on('connect', () => connection.end(JSON.stringify(request)));
    connection.on('data', (chunk) => chunks.push(chunk));
    connection.on('error', reject);
    connection.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error(`reply was not JSON: ${raw.slice(0, 200)}`));
      }
    });
  });
}

function transform(format, content) {
  return ask({ op: 'transform', target: 'mermaid', format, content });
}

function decode(reply) {
  return Buffer.from(reply.assets[0].data, 'base64');
}

// ── Checks ───────────────────────────────────────────────────────────

// The corpus as well as DIAGRAM: each diagram type draws its own labels, and a
// new one may not draw them as SVG text.
//
// A readable assertion, not a parse: node has no XML parser. HTML labels are
// the one source of both faults — a void element XML rejects, and a
// `<foreignObject>` many readers draw as an empty box.
async function labelsAreSvgText() {
  const corpus = path.join(__dirname, 'corpus');
  const sources = [['probe', DIAGRAM]];
  for (const file of fs.readdirSync(corpus).sort()) {
    if (!file.endsWith('.mmd')) continue;
    const name = path.basename(file, '.mmd');
    sources.push([name, fs.readFileSync(path.join(corpus, file), 'utf8')]);
  }

  for (const [name, content] of sources) {
    await check(`labels are SVG text: ${name}`, async () => {
      const reply = await transform('epub', content);
      expect(!reply.error, JSON.stringify(reply.error));
      const svg = decode(reply).toString('utf8');
      expect(
        !svg.includes('<foreignObject'),
        'labels are HTML in foreignObject',
      );
      const unclosed = /<(br|hr|img)\b[^>]*(?<!\/)>/.exec(svg);
      expect(!unclosed, `unclosed ${unclosed?.[0]} — the SVG is not XML`);
    });
  }
}

async function main() {
  const described = await ask({ op: 'describe' });

  await check('describe', () => {
    expect(
      Array.isArray(described.protocols) && described.protocols.includes(1),
      `protocols ${JSON.stringify(described.protocols)}`,
    );
    expect(
      JSON.stringify(described.targets) === '["mermaid"]',
      `targets ${JSON.stringify(described.targets)}`,
    );
    return `protocols ${described.protocols.join(',')}  targets ${described.targets.join(',')}`;
  });

  // Rebuilt from the environment rather than read back from the reply. The
  // check is that the string tracks the image and its settings; a reply compared
  // to itself would pass on any string at all.
  const setting = (name, fallback, aliases = {}) => {
    const value =
      (process.env[`KEYSTONE_DIAGRAMS_${name}`] || '').trim() || fallback;
    return aliases[value] ?? value;
  };

  // Restated rather than imported, for the reason the whole string is rebuilt
  // here — an independent copy is what holds the hook to its defaults.
  const theme = setting('THEME', 'classic', {
    default: 'classic',
    dark: 'classic-dark',
  });
  const look = setting('LOOK', 'classic');
  const layout = setting('LAYOUT', 'layered', { dagre: 'layered' });
  const font = setting('FONT', 'Noto Sans, sans-serif');
  const version = (process.env.IMAGE_VERSION || '').trim();
  const expected =
    !version || version === 'local'
      ? null
      : `${version}/theme=${theme}/font=${font}/look=${look}/layout=${layout}`;

  await check('describe carries the cache identity', async () => {
    if (!expected) {
      expect(
        !described.identity,
        `an unversioned image sent '${described.identity}'`,
      );
      return 'omitted, this image carries no version';
    }
    expect(
      described.identity === expected,
      `got '${described.identity}', expected '${expected}'`,
    );
    // Nothing time-based or random. A string that moves between runs is a cache
    // that never hits, and nothing downstream would report it.
    const again = await ask({ op: 'describe' });
    expect(
      again.identity === described.identity,
      `a second describe said '${again.identity}'`,
    );
    return described.identity;
  });

  if (MODE === 'no-diagnostics') {
    await check('an installed font raises nothing', () => {
      expect(
        !described.diagnostics,
        `got ${JSON.stringify(described.diagnostics)}`,
      );
      return 'no diagnostics';
    });
    return;
  }

  if (MODE === 'font-warning') {
    await check('a missing font warns', () => {
      const diagnostics = described.diagnostics || [];
      expect(
        diagnostics.length === 1,
        `${diagnostics.length} diagnostics, expected 1`,
      );
      const [warning] = diagnostics;
      expect(warning.severity === 'warning', `severity ${warning.severity}`);
      expect(
        /KEYSTONE_DIAGRAMS_FONT/.test(warning.problem),
        `problem did not name the setting: ${warning.problem}`,
      );
      expect(
        Array.isArray(warning.offenders) && warning.offenders.length > 0,
        `offenders ${JSON.stringify(warning.offenders)}`,
      );
      // The old hand-formatted shape. Keystone rejects a diagnostic it cannot
      // read, so a site left behind would refuse rather than render.
      expect(
        warning.message === undefined,
        `still carries a formatted message: ${warning.message}`,
      );
      return warning.problem;
    });
    return;
  }

  if (MODE === 'labels') {
    await check('a hand-drawn book says how to draw one plain', async () => {
      const block = (config) =>
        `---\nconfig:\n  ${config}\n---\nflowchart LR\n  A --> B\n`;
      const refused = await transform('epub', block('look: classic'));
      expect(
        refused.error?.remedy?.includes('handDrawn: false'),
        JSON.stringify(refused.error),
      );
      const plain = await transform('epub', block('handDrawn: false'));
      expect(!plain.error, JSON.stringify(plain.error));
      return 'handDrawn: false';
    });
    await labelsAreSvgText();
    return;
  }

  // The partition is compared as sets: the engine keys a group on its
  // alphabetically first format, so order carries no meaning and asserting it
  // would fail on a change that means nothing.
  await check('describe declares the format partition', () => {
    const normalize = (groups) =>
      groups.map((g) => [...g].sort().join(',')).sort();
    expect(Array.isArray(described.formats), 'no formats partition');
    expect(
      JSON.stringify(normalize(described.formats)) ===
        JSON.stringify(normalize([RASTER_FORMATS, VECTOR_FORMATS])),
      `got ${JSON.stringify(described.formats)}`,
    );
    return JSON.stringify(described.formats);
  });

  // Every documented format, not one representative per group. The hook is
  // stateless and knows nothing of Keystone's cache, so testing it by that
  // grouping would assume the very thing the next check proves.
  const replies = {};
  for (const format of [...RASTER_FORMATS, ...VECTOR_FORMATS]) {
    await check(`transform ${format}`, async () => {
      const reply = await transform(format, DIAGRAM);
      expect(!reply.error, JSON.stringify(reply.error));
      expect(
        reply.assets && reply.assets.length === 1,
        'expected exactly one asset',
      );
      replies[format] = reply;
      return `${reply.assets[0].media_type}`;
    });
  }

  await check('the raster group shares one asset', () => {
    const [first, ...rest] = RASTER_FORMATS;
    expect(replies[first], `${first} did not render`);
    for (const format of rest) {
      expect(replies[format], `${format} did not render`);
      expect(
        replies[format].assets[0].data === replies[first].assets[0].data,
        `${format} differs from ${first} — the partition describe declares is a lie, ` +
          'and Keystone would serve a wrong asset for the formats it never asks about',
      );
    }
    return RASTER_FORMATS.join(' = ');
  });

  await check('the raster is a PNG at render resolution', () => {
    const png = decode(replies.pdf);
    expect(
      png.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')),
      'not a PNG',
    );
    const width = png.readUInt32BE(16);
    const height = png.readUInt32BE(20);
    expect(
      Math.abs(width - RASTER_WIDTH) <= 4,
      `width ${width}, expected ~${RASTER_WIDTH}`,
    );
    return `${width}x${height}`;
  });

  const svg = replies.epub ? decode(replies.epub).toString('utf8') : '';

  await check('the vector carries an intrinsic width', () => {
    expect(svg, 'epub did not render');
    expect(
      svg.includes(`width="${NOMINAL_WIDTH}"`),
      'no nominal width — withIntrinsicSize matched no viewBox, and every figure ' +
        "would size from mermaid's natural width instead",
    );
    return `width="${NOMINAL_WIDTH}"`;
  });

  await check('the vector paints one opaque background', () => {
    expect(svg, 'epub did not render');
    const painted = [
      ...svg.matchAll(/#ks-diagram\{background-color:([^}]+)\}/g),
    ].map((m) => m[1]);
    // Exactly one: none loses a light palette's strokes under night mode, and a
    // second would be a palette switch keyed to the OS.
    expect(
      painted.length === 1,
      `${painted.length} backgrounds, expected exactly one`,
    );
    expect(
      !/transparent|none/i.test(painted[0]),
      `the background paints nothing: ${painted[0]}`,
    );
    expect(
      !svg.includes('prefers-color-scheme'),
      'the SVG carries a palette keyed to the operating system',
    );
    return painted[0];
  });

  // The block's theme, not the book's: a light background under a dark palette is
  // unreadable, and nothing else would report it.
  await check('a block theme decides its background', async () => {
    const reply = await transform(
      'epub',
      `%%{init: {'theme': 'dark'}}%%\n${DIAGRAM.split('---\n')[2]}`,
    );
    expect(!reply.error, JSON.stringify(reply.error));
    const own = decode(reply).toString('utf8');
    const rule = /#ks-diagram\{background-color:([^}]+)\}/;
    const [dark, house] = [own, svg].map((source) => rule.exec(source)?.[1]);
    expect(dark && dark !== house, `block ${dark}, book ${house}`);
    return dark;
  });

  // An edge label is where the background is read from.
  await check('a block may recolor its edge labels', async () => {
    const reply = await transform(
      'epub',
      "%%{init: {'themeVariables': {'edgeLabelBackground': '#ffcc00'}}}%%\n" +
        'flowchart LR\n  A -->|x| B\n',
    );
    expect(!reply.error, JSON.stringify(reply.error));
    const recolored = decode(reply).toString('utf8');
    expect(recolored.includes('#ffcc00'), 'the override was not drawn');
    return '#ffcc00';
  });

  await check('a setting mermaid ignores is refused', async () => {
    const block = (config) =>
      `---\nconfig:\n  ${config}\n---\nflowchart LR\n  A --> B\n`;
    const ignored = [
      ["themeCSS: '.node rect{fill:red}'", 'themeCSS'],
      ['flowcharts: { padding: 4 }', 'flowcharts'],
      ['flowchart: { padding: wide }', 'flowchart.padding'],
      ['theme: midnight', 'midnight'],
      ['layout: sideways', 'sideways'],
      ['themeVariables: { primaryColor: redd }', 'primaryColor'],
      ['htmlLabels: true', 'html'],
      ['look: neo', 'look'],
    ].map(([config, name]) => [block(config), name]);
    ignored.push([
      "%%{init: {'theme': }}%%\nflowchart LR\n  A --> B\n",
      'init',
    ]);
    for (const [content, name] of ignored) {
      const { error } = await transform('epub', content);
      expect(
        error?.verbatim?.includes(name),
        `${name}: ${JSON.stringify(error)}`,
      );
    }
    // What the author gets anyway, so refusing would break a book for nothing.
    for (const config of [
      'htmlLabels: false',
      'flowchart: { htmlLabels: false }',
      'look: classic',
      'look: handDrawn',
      'layout: dagre',
      'theme: dark',
    ]) {
      const { error } = await transform('epub', block(config));
      expect(!error, `${config}: ${JSON.stringify(error)}`);
    }
    return `${ignored.length} refused`;
  });

  await check('an image is embedded or refused', async () => {
    const node = (img) =>
      `flowchart LR\n  A@{ img: "${img}", label: "logo", w: 60, h: 60 }\n`;
    const pixel =
      'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
    const remote = await transform('epub', node('https://example.com/a.png'));
    expect(remote.error, 'a remote image rendered, as a blank');
    const embedded = await transform('epub', node(pixel));
    expect(!embedded.error, JSON.stringify(embedded.error));
    expect(decode(embedded).includes(pixel), 'the embedded image was dropped');
    return remote.error.problem;
  });

  // withIntrinsicSize strips the root `style` such colors are declared in.
  await check('colors are literal', () => {
    expect(svg, 'epub did not render');
    expect(!/var\(--|color-mix\(|color\(from/.test(svg), 'colors need CSS');
    return 'no CSS variables';
  });

  await labelsAreSvgText();

  await check('the title is alt text, escaped', () => {
    expect(replies.epub, 'epub did not render');
    expect(
      replies.epub.body === '![Zebra \\[A\\] Marmalade](diagram.svg)',
      `body was ${replies.epub.body}`,
    );
    return replies.epub.body;
  });

  await check('the title is not drawn in the diagram', () => {
    expect(svg, 'epub did not render');
    expect(
      !svg.includes('Zebra'),
      'the title reached the render — the book would carry it twice',
    );
    return 'blanked before rendering';
  });

  await check('an unknown directive is refused', async () => {
    const reply = await transform('epub', UNKNOWN_DIRECTIVE);
    expect(reply.error, 'the block rendered instead of being refused');
    expect(!reply.body && !reply.assets, 'a refusal carried a body');
    expect(
      /unknown directive/.test(reply.error.problem),
      `error was: ${JSON.stringify(reply.error)}`,
    );
    // See the same assertion under font-warning.
    expect(
      reply.error.message === undefined,
      `still carries a formatted message: ${reply.error.message}`,
    );
    return reply.error.problem;
  });

  // The translation and the renderer's own text, both. Before callouts there
  // was one string, so naming the author's line meant discarding everything
  // mermaid said.
  //
  // The line is asserted exactly. A mermaid release that moves where it counts
  // from would otherwise point every author at a line near their fault, which
  // reads as correct until they look.
  await check('a parse error names the line, and quotes mermaid', async () => {
    const reply = await transform('epub', UNPARSABLE);
    expect(reply.error, 'the block rendered instead of being refused');
    expect(
      reply.error.problem === UNPARSABLE_FAULT,
      `problem was '${reply.error.problem}', expected '${UNPARSABLE_FAULT}'`,
    );
    expect(
      typeof reply.error.verbatim === 'string' && reply.error.verbatim,
      `verbatim ${JSON.stringify(reply.error.verbatim)}`,
    );
    return reply.error.problem;
  });

  // Two at once against one shared browser. Without serialization the second render
  // replaces the page while the first is still reading it, and the first comes
  // back either detached or as the other block's picture — so this compares
  // against the same block rendered alone, where a swap is the silent case.
  await check('concurrent transforms do not collide', async () => {
    const other = 'flowchart TD\n  X[Wide Node Here] --> Y[Y]\n  Y --> Z[Z]\n';
    const [mine, theirs] = await Promise.all([
      transform('pdf', DIAGRAM),
      transform('pdf', other),
    ]);
    expect(
      !mine.error && !theirs.error,
      JSON.stringify([mine.error, theirs.error]),
    );
    expect(
      mine.assets[0].data === replies.pdf.assets[0].data,
      'a block rendered alongside another returned different bytes than it did alone',
    );
    expect(
      mine.assets[0].data !== theirs.assets[0].data,
      'two blocks returned one asset',
    );
    return 'two in flight, both intact';
  });

  await check('an unknown op is refused', async () => {
    const reply = await ask({ op: 'nonsense' });
    expect(reply.error, 'no error for an operation protocol 1 does not have');
    return reply.error.problem;
  });

  // Reported, not asserted: `npm ci` already guarantees node_modules matches
  // the lock, and Chromium is unpinned by design.
  for (const pkg of ['@mermaid-js/mermaid-max', 'puppeteer-core']) {
    report(true, pkg, require(`/app/node_modules/${pkg}/package.json`).version);
  }
  report(true, 'node', process.version);
  try {
    const browser =
      process.env.PUPPETEER_EXECUTABLE_PATH || '/usr/bin/chromium-browser';
    report(
      true,
      'chromium',
      execFileSync(browser, ['--version'], { encoding: 'utf8' }).trim(),
    );
  } catch (cause) {
    report(false, 'chromium', cause?.message);
  }
}

main()
  .then(() => {
    console.log(failed ? 'FAIL' : 'OK');
    process.exit(failed);
  })
  .catch((cause) => {
    console.error(`probe failed: ${cause?.stack}`);
    process.exit(1);
  });
