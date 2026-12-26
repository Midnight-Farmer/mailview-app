# Third-party notices

Mailview's [MIT license](LICENSE) covers its own code. The following components retain their own terms. Version references come from the vendored files, [Cargo lockfile](src-tauri/Cargo.lock) and [web package manifest](web/package.json). This is a list of bundled assets and selected direct dependencies, not a complete inventory of transitive dependencies.

## Files included in the repository

| Component | License and notices |
| --- | --- |
| PDF.js viewer library and worker, [pdfjs-dist 4.10.38](ui/vendor/pdfjs/VERSION) | [Apache-2.0](ui/vendor/pdfjs/LICENSE) |
| PDF.js character maps | [Adobe three-clause redistribution terms](ui/vendor/pdfjs/cmaps/LICENSE) |
| PDF.js standard fonts | [Foxit / PDFium three-clause terms](ui/vendor/pdfjs/standard_fonts/LICENSE_FOXIT) and [Liberation, SIL Open Font License 1.1](ui/vendor/pdfjs/standard_fonts/LICENSE_LIBERATION) |
| Source Sans 3 | [SIL Open Font License 1.1](ui/fonts/SourceSans3-OFL.txt) |
| EB Garamond | [SIL Open Font License 1.1](ui/fonts/EBGaramond-OFL.txt) |
| JetBrains Mono | [SIL Open Font License 1.1](ui/fonts/JetBrainsMono-OFL.txt) |

## Native and web dependencies

| Component | Use | Upstream terms |
| --- | --- | --- |
| Harper (`harper-core` 3.2.0) | Offline spelling and grammar | [Apache-2.0](https://github.com/Automattic/harper/blob/v3.2.0/LICENSE) |
| Tauri 2.12.5 | Desktop app and system web view bridge | [MIT](https://github.com/tauri-apps/tauri/blob/tauri-v2.12.5/crates/tauri/LICENSE-MIT) or [Apache-2.0](https://github.com/tauri-apps/tauri/blob/tauri-v2.12.5/crates/tauri/LICENSE-APACHE-2.0) |
| Tauri notification plugin 2.8.1 | Desktop notifications | [Plugin workspace licenses](https://github.com/tauri-apps/plugins-workspace/blob/notification-v2.8.1/LICENSE.spdx): MIT and Apache-2.0 |
| React and React DOM 19.3.0 | Composer, palette and spelling suggestions | MIT ([React](https://unpkg.com/react@19.3.0/LICENSE), [React DOM](https://unpkg.com/react-dom@19.3.0/LICENSE)) |
| Base UI (`@base-ui/react` 1.9.0) | UI controls | [MIT](https://unpkg.com/@base-ui/react@1.9.0/LICENSE) |
| Tailwind CSS 4.3.3 | Generated styles | [MIT](https://unpkg.com/tailwindcss@4.3.3/LICENSE) |
| Lucide and Lucide React 1.57.0 | SVG paths in [the icon sprite](ui/index.html) and React controls | [ISC and MIT for Feather-derived icons](https://unpkg.com/lucide-react@1.57.0/LICENSE) |
| `class-variance-authority` 0.7.1 | Component variants | [Apache-2.0](https://unpkg.com/class-variance-authority@0.7.1/package.json) |
| `cn` 0.4.0 | CSS class names | [MIT](https://unpkg.com/cn@0.4.0/LICENSE) |
| `tw-animate-css` 1.4.0 | CSS animations | [MIT](https://unpkg.com/tw-animate-css@1.4.0/LICENSE) |

## MIT notices

- Tauri: Copyright (c) 2017 - Present Tauri Apps Contributors
- React and React DOM: Copyright (c) Meta Platforms, Inc. and affiliates.
- Base UI: Copyright (c) 2019 Material-UI SAS
- Tailwind CSS: Copyright (c) Tailwind Labs, Inc.
- Feather-derived Lucide icons: Copyright (c) 2013-present Cole Bemis
- `cn`: Copyright (c) 2026 shadcn
- `tw-animate-css`: Copyright (c) 2025 Wombosvideo

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.

## Lucide ISC notice

Copyright (c) 2026 Lucide Icons and Contributors

Permission to use, copy, modify, and/or distribute this software for any
purpose with or without fee is hereby granted, provided that the above
copyright notice and this permission notice appear in all copies.

THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES
WITH REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF
MERCHANTABILITY AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR
ANY SPECIAL, DIRECT, INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES
WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS, WHETHER IN AN
ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION, ARISING OUT OF
OR IN CONNECTION WITH THE USE OR PERFORMANCE OF THIS SOFTWARE.
