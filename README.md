# keystone-hook-diagrams

A Docker image that renders [mermaid](https://mermaid.js.org/) diagrams in a
Keystone book. Published to GHCR at
`ghcr.io/knight-owl-dev/keystone-hook-diagrams`.

It is a service rather than a command: it starts, binds a Unix socket, and
answers a small JSON protocol for as long as a book is being built. Keystone
hands it a fenced code block and takes back Markdown plus the image that
Markdown references, so the publishing engine knows nothing about mermaid —
which is what lets a template add diagrams without an engine change.

Any template can wire it, and a project can wire it into one that has not.
[`core-diagrams`](https://github.com/knight-owl-dev/keystone-template-core-diagrams)
ships with it already wired.

The protocol and what a hook owes are in Keystone's manual:
<https://keystone.knight-owl.dev/engine/writing-a-hook/>

## What it carries

| | from | purpose |
| --- | --- | --- |
| [mermaid](https://mermaid.js.org/) | npm | turns diagram text into SVG |
| [puppeteer-core](https://pptr.dev/) | npm | drives a browser; ships none itself |
| Node, [Chromium](https://www.chromium.org/), Noto, Open Sans | [`node-chromium`](https://github.com/knight-owl-dev/devops/tree/main/images/node-chromium) | runs mermaid and paints the result, in the families a diagram can letter in |
| [tini](https://github.com/krallin/tini) | [`node-chromium`](https://github.com/knight-owl-dev/devops/tree/main/images/node-chromium) | PID 1: forwards signals to the server, reaps Chromium's orphans |

npm versions are pinned in `package-lock.json`, which `make resolve` regenerates
along with `package.json`. Both base images are pinned by manifest-list digest
inline in their `FROM` lines, where Renovate can see them. The build resolves
the dependency tree on `node:26-alpine3.24` and copies it onto `node-chromium`,
whose digest freezes Node, Chromium, tini and the fonts.

mermaid runs in a browser page. The server injects `mermaid.min.js` into a blank
one and calls it there, because mermaid measures text to lay a diagram out and so
needs font metrics and a DOM. The fonts are layout input, and the manual names
them as what `KEYSTONE_DIAGRAMS_FONT` can resolve — so adding or dropping one
changes a documented contract.

## The interface

`HOOK_SOCKET` is required and has no default: it names the path this hook binds,
mode `0666`, on a volume shared with the engine. Put it under `/hooks`, which
the image ships at `1777` so a non-root UID can own the socket on a volume
mounted there.

`describe` answers what this renderer is:

```json
{
  "protocols": [1],
  "targets": ["mermaid"],
  "identity": "v1.5.0/theme=neutral/font=Noto Serif, serif/look=classic/layout=layered",
  "formats": [["pdf", "docx", "odt"], ["epub"]]
}
```

The three raster formats share one answer, so a diagram renders once for all of
them. `identity` carries the image version and every setting under
[Configuration](#configuration).

An image built without a version sends no `identity`, and Keystone then caches
nothing. `make build` leaves `IMAGE_VERSION` at its default, so a local build's
reply carries none.

`transform` returns one image per block:

| format | asset | why |
| --- | --- | --- |
| `pdf` | PNG at 3× | the typesetter reads the file itself and cannot read SVG |
| `docx`, `odt` | PNG at 3× | avoids depending on the writer's SVG handling |
| `epub` | SVG | scales to whatever page the reader is on |

The EPUB SVG paints its own background, opaquely — mermaid draws none, and an
unpainted diagram loses its strokes on a night-mode page.

The diagram's `title:` frontmatter comes back as alt text; the title is blanked
before rendering so it is not drawn twice.

A diagnostic — `describe`'s complaint about the settings, or the refusal that
replaces a block this hook will not render — is an object keyed by callout
name, which Keystone lays out:

```json
{
  "problem": "unknown directive 'shade' on line 1",
  "choices": ["init", "initialize"],
  "because": "Mermaid ignores anything else without saying so."
}
```

`describe`'s carry `severity` beside the callouts; a refusal does not, because
refusing a block is always fatal. The vocabulary is
[Keystone's](https://keystone.knight-owl.dev/hooks/writing-a-hook/#writing-the-message).

## Configuration

Settings for the whole book, passed by the template from its `project.conf`.
Keystone forwards them without knowing what they are.

| variable | accepts | unset |
| --- | --- | --- |
| `KEYSTONE_DIAGRAMS_THEME` | `classic`, `classic-dark`, `base`, `forest`, `neutral` | `classic` |
| `KEYSTONE_DIAGRAMS_LOOK` | `classic`, `handDrawn` | `classic` |
| `KEYSTONE_DIAGRAMS_LAYOUT` | `layered`, `elk` | `layered` |
| `KEYSTONE_DIAGRAMS_FONT` | a CSS font stack | `Noto Sans, sans-serif` |

`default`, `dark` and `dagre` are accepted as other names for `classic`,
`classic-dark` and `layered`: mermaid 13 redrew those two themes and replaced
that engine.

A theme, look or layout mermaid does not know is refused rather than ignored,
because mermaid would silently draw its default and restyle the book. A font
that does not resolve is a warning: a stack is meant to fall through, and the
fallback is legible. Both arrive as `describe` diagnostics rather than
per-diagram errors — the project set them, so no one block is at fault.

A diagram is drawn in one palette, in every format and on every screen. There is
no second palette under `prefers-color-scheme`: that query reports the operating
system, while the reader's theme is a separate choice. WebKit ignores it for an
SVG referenced by `<img>` in any case, which is every reader on iOS. A book that
wants dark diagrams sets `classic-dark`.

### Per diagram

The settings above and the house style below are defaults. A block overrides
any of them, or sets anything else mermaid accepts, in its frontmatter
`config:` or an `%%{init: …}%%` directive; mermaid documents
[both](https://mermaid.js.org/config/configuration.html) and
[every key](https://mermaid.js.org/config/schema-docs/config.html).

| key | value | why |
| --- | --- | --- |
| `flowchart.minNodeWidth`, `state.minNodeWidth` | `0` | a padded node widens the diagram and shrinks its lettering |
| `gantt.useWidth` | `784` | mermaid's 1200 shrinks its lettering the same way |
| `architecture.layout` | `compass` | the other layouts ignore the sides an edge names |

A block's `theme` is mermaid's own name, so `default` and `dark` there draw
mermaid 13's palettes rather than the book's.

A block is refused when mermaid ignores one of its settings: a misspelled key, a
value it does not take, or one that mermaid 13 removed, like `themeCSS`. Under a
`handDrawn` book that includes `look: classic`; `handDrawn: false` draws one
block plain.

### What each setting draws

[The render page](https://knight-owl-dev.github.io/keystone-hook-diagrams/)
shows what the latest release draws at each layout, theme and look.

## Running it

The template wires it as a second service on a shared volume, hardened and
health-gated:

```yaml
services:
  keystone:
    # ...
    depends_on:
      diagrams:
        condition: service_healthy
    volumes:
      - hooks:/keystone/.hooks:ro

  diagrams:
    image: ghcr.io/knight-owl-dev/keystone-hook-diagrams:<tag>@sha256:<digest>
    healthcheck:
      test: ["CMD", "test", "-S", "/hooks/diagrams.sock"]
      interval: 30s
      start_interval: 1s
      timeout: 2s
      retries: 3
      start_period: 30s
    network_mode: none
    read_only: true
    cap_drop: [ALL]
    security_opt: ["no-new-privileges:true"]
    tmpfs: [/tmp]
    environment:
      HOME: /tmp
      HOOK_SOCKET: /hooks/diagrams.sock
      KEYSTONE_DIAGRAMS_THEME: ${KEYSTONE_DIAGRAMS_THEME:-}
      KEYSTONE_DIAGRAMS_FONT: ${KEYSTONE_DIAGRAMS_FONT:-}
      KEYSTONE_DIAGRAMS_LOOK: ${KEYSTONE_DIAGRAMS_LOOK:-}
    volumes:
      - hooks:/hooks

volumes:
  hooks:
    driver: local
    driver_opts:
      type: tmpfs
      device: tmpfs
      o: size=1m,mode=1777
```

There is no `user:` — the hook keeps the image's own UID, which is what makes
the `0666` socket meaningful. Keystone connects as whoever ran the build.

The image runs under its own tini, so the service sets no `init:`. On
`docker stop` the hook finishes the renders in flight and exits 143, well inside
the default grace period.

The tag and digest above are placeholders; pin both to a published release.

## Working on it

```bash
make build        # build keystone-hook-diagrams:local
make test-image   # run it; check the protocol, renders and lifecycle
make test-corpus  # render the corpus and check it against its lockfile
make corpus       # re-render it and rewrite the lockfile
make test         # the above, plus the bats suites
make scan         # Trivy, at the policy publish enforces
make lint         # hadolint, shellcheck, shfmt, biome, actionlint, markdownlint, cspell
```

[`tests/corpus/renders.sha256`](tests/corpus/renders.sha256) holds one hash
per corpus render and reflects `main`. A change to what the image draws fails
CI until `make corpus` is committed, so the lockfile's history records every
such change. CI uploads the renders for comparison against the page.
`CORPUS_OUT=<dir>` keeps them locally.

`make test-image` is what proves the image. `describe` answers from constants,
so only a render reaches mermaid and Chromium.
[`tests/test-image.sh`](tests/test-image.sh) owns the container lifecycle and
[`tests/probe.js`](tests/probe.js) the assertions.

`make resolve` regenerates `package.json` and `package-lock.json`;
`make resolve TOOLS=mermaid:13.0.0` pins one instead of taking latest.

## Releasing

`make release BUMP=patch` stamps [`version`](version) and opens a
`release/vX.Y.Z` PR. Merging it promotes tag `vX.Y.Z`, which builds, tests,
scans, pushes and signs the image, then deploys the render page. The tag, the
`version` file and the published image tag are always one number.

A release refuses when nothing that reaches the image has changed since the
last one.

## Why it is shaped this way

Each of these was a bug before it was a rule.

- **`/hooks` ships in the image at `1777`.** Docker seeds an empty named volume
  from whichever container mounts it first, and this one starts before the
  engine. Left to Docker the volume arrives `root:root 0755` and the bind fails.
- **The listener sets `allowHalfOpen`.** Keystone writes its request and
  half-closes. Without it Node tears down the whole socket when the readable side
  ends, and the reply is written to a socket that is already gone.
- **Chromium runs with `--no-sandbox`.** Its sandbox needs capabilities the
  template deliberately drops. The container is the sandbox.
- **One browser lives for the life of the container.** Every block waits on this
  hook against a 30 second budget. Warm, a render is about 60 ms; launching a
  browser per diagram would spend that budget on process startup. This is why it
  is a Node server rather than socat in front of a CLI.
- **The server handles its own signals.** Puppeteer's SIGTERM handler killed
  Chromium and left the server listening. Every stop then waited out the grace
  period for a SIGKILL, and any request in between failed.
- **The caller declares the healthcheck; the image ships none.** It tests for the
  socket, and only the caller knows that path. Started and listening are different
  moments, and Keystone looks once, before the build begins. Losing that race
  yields a green build and a book with every diagram rendered as a code block.
  `start_interval` is what makes it prompt: without it Docker looks every
  few seconds inside the start period, and healthy lands about four seconds after
  the socket appears. It needs Docker Engine 25.0 or newer.
- **Nothing renders at a fixed size, and there is no lettering-size setting.**
  The container a figure is placed in owns scaling; this image owns resolution.
  mermaid lays a diagram out around its text, so a larger requested size produces
  a wider diagram that is then scaled down further — measured, a 2.8× change
  reached the page as 1.9×, by a factor differing per diagram.
