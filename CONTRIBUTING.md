# Contributing

## Prerequisites

- Node.js 22.22 or newer (typescript-language-server 6, used by the TypeScript 6 fixture, needs it)

The sources are TypeScript (`.mts`) that Node runs as committed by stripping the types; there is no build step. Only erasable syntax is allowed (no enums, namespaces or parameter properties), which `erasableSyntaxOnly` in `tsconfig.json` enforces. `scripts/launch.mjs` stays plain JavaScript so it can tell users on a Node without type stripping what is wrong instead of failing with a syntax error.
- Claude Code 2.1.288 or newer, for `claude plugin validate` and for trying the plugin in a session

## Develop and test

```bash
npm install                                               # dev dependencies: TypeScript 7 and type definitions
npm run typecheck                                         # tsc over scripts and tests
npm run fixtures                                          # installs TypeScript 7, TypeScript 6, tsrs and an aliased setup under test/fixtures
npm test                                                  # resolver units, initialize handshakes, diagnostics and exit paths against TypeScript 7, TypeScript 6 and tsrs, process handling and bridge edge cases against fake servers
claude plugin validate --strict .claude-plugin/plugin.json
claude plugin validate --strict .claude-plugin/marketplace.json
```

To try a change against a real project, start Claude Code in that project with the checkout loaded as a plugin, and disable the official TypeScript plugin for that session:

```bash
claude --plugin-dir /path/to/typescript-native-lsp --settings '{"enabledPlugins":{"typescript-lsp@claude-plugins-official":false}}'
```

`claude --debug` shows the launcher's `[typescript-native-lsp]` lines when the server starts. `node scripts/launch.mjs --resolve` from inside a project prints what the launcher would start and why.

CI runs the same tests on Linux, macOS and Windows with Node 22, 24 and 26, and validates both manifests. Every Monday it also runs them with the TypeScript 7 fixture on `typescript@next` and the tsrs fixture on the latest tsrs; a failure there is advance notice of a change in one of those servers, not a broken build.

Dependabot keeps the actions, the dev dependencies and the `ts7` and `ts6` fixtures current, staying within each fixture's TypeScript major. It skips `npm:` aliases, so the `aliased` fixture is bumped by hand, and it does not move between tsrs versions, which are all semver prereleases, so the `tsrs` fixture is bumped by hand too, once the weekly run against the latest tsrs passes.

## Where things live

- `scripts/launch.mjs` is the entry point Claude Code spawns; it checks that Node can run TypeScript and starts `scripts/main.mts`, which decides between the proxy and running the server directly. `scripts/resolve.mts` decides which server to run.
- `scripts/proxy.mts` sits between Claude Code and the server and runs a list of features that each work around one gap in Claude Code's LSP client. Each feature is an appendix to be deleted once its gap closes upstream; the TODO at the top of each file names the issues. When no feature is left and idle shutdown is gone too, delete the proxy and let `main.mts` exec the server.
- `scripts/server.mts` runs the server process: lifecycle, signals, and idle shutdown with the replay that makes a restart invisible to the client. `test/idle-shutdown.test.mts` covers it.
- `scripts/protocol.mts` holds the LSP message types and the framing both pipes use.
- `scripts/document-sync.mts` keeps open documents in line with disk. To remove it: delete the file, its entry in `main.mts`, the `document_sync` option (in `plugin.json`, `.lsp.json` and the Options tables of the README and `docs/configuration.md`), the "Files changed outside Claude Code" section of the README and the "Document sync" section of `docs/how-it-works.md`. `test/document-sync.test.mts` is written against the behaviour and must keep passing afterwards.
- `scripts/diagnostics-bridge.mts` turns the native server's pull diagnostics into pushes. To remove it: delete the file, its entry in `main.mts`, the `diagnostics_bridge` option (in `plugin.json`, `.lsp.json` and the Options tables of the README and `docs/configuration.md`), `test/diagnostics-bridge.test.mts`, `test/helpers/fake-native-server.mjs`, the Diagnostics section of the README and the "Diagnostics bridge" section of `docs/how-it-works.md`. `test/diagnostics.test.mts` is written against the behaviour and must keep passing afterwards.
- `scripts/file-watching.mts` has the native server check its files against disk on platforms where it does not watch them itself, which is everywhere but macOS and Windows. It depends on how TypeScript 7.1 and later treat a file-change event for a created directory, which no specification promises; `test/file-watching.test.mts` pins it against the real servers, on Linux only, and the weekly `typescript-next` run tells when a nightly changes it. To remove it: delete the file and `test/file-watching.test.mts`; in `main.mts` its entries (`FeatureName`, the switch, the block that enables it, `rereadsCreatedDirectories`, the import in `loadFeatures`) and its mentions in the header; the `file_watching` option in `plugin.json` and `.lsp.json`; in `test/launch.test.mts` the `watching` constant and its uses, and `TYPESCRIPT_NATIVE_LSP_FILE_WATCHING` in the defaults test and the "every feature off" test; `workspace/didChangeWatchedFiles` in `protocol.mts`; the Options rows in the README and `docs/configuration.md`, the "File watching on Linux" section of `docs/how-it-works.md` and its paragraph in the README; and rewrite the README's Limitations entry about file changes for what TypeScript then does on Linux. Before changing it on macOS or Windows, run its tests in a Linux container with its own `npm ci` and `npm run fixtures`, with the ts7 fixture on TypeScript 7.1 or newer.
- `scripts/content-mappers.mts` sets `runExternalCode` in the native server's `initialize`, so the server runs the content mappers a tsconfig.json declares, unless the `content_mappers` option is off. It is not a workaround for a client gap: the option reaches the launcher as a string, and the server reads a boolean that `tsc --lsp` takes nowhere but `initialize`. A `--runExternalCode` flag for `tsc --lsp`, as `tsc --api` has, would let the launcher pass it as an argument instead. `test/content-mappers.test.mts` runs `test/helpers/content-mapper.mjs`, a minimal mapper, on the ts7 and tsrs fixtures once they are on TypeScript 7.1 or newer.
- `test/helpers/project.mts` creates throwaway projects: on a fixture's `node_modules` for tests that change files, or with a fake server from `test/helpers/` standing in for TypeScript 7. `test/helpers/fake-server.mjs` is that fake for the proxy's process handling, where a test needs a server that answers slowly or misbehaves.
- `test/helpers/lsp-session.mts` drives the launcher as Claude Code does. Sessions run with the plugin's own `TYPESCRIPT_NATIVE_LSP_*` variables cleared and global roots emptied, so a developer's shell or global installs cannot steer a test.
- `.lsp.json` is the server configuration Claude Code reads. It passes each plugin option declared under `userConfig` in `.claude-plugin/plugin.json` to the launcher as an environment variable (`idle_shutdown_seconds` as `TYPESCRIPT_NATIVE_LSP_IDLE_SECONDS`, `document_sync` as `TYPESCRIPT_NATIVE_LSP_DOCUMENT_SYNC`, `diagnostics_bridge` as `TYPESCRIPT_NATIVE_LSP_DIAGNOSTICS`, `file_watching` as `TYPESCRIPT_NATIVE_LSP_FILE_WATCHING`, `content_mappers` as `TYPESCRIPT_NATIVE_LSP_CONTENT_MAPPERS`); tests and direct runs set those variables themselves. A test in `test/launch.test.mts` keeps the two files and the launcher's defaults in line.
- `test/fixtures/claude-code-client.json` is what Claude Code sends in `initialize`, so session tests behave like the real client; sessions send `.lsp.json`'s `initializationOptions` in its place, as Claude Code passes them through. To refresh it after a Claude Code release, point a throwaway plugin's `.lsp.json` at a script that appends every incoming message to a file and answers `initialize` with empty capabilities, run `claude -p` with `--plugin-dir` on any TypeScript file, and copy the captured `clientInfo`, `initializationOptions` and `capabilities`.
- The "Choosing the server" section of `docs/how-it-works.md` is the specification for the resolution order. Change both together.
- The README is the short version: what the plugin is for, how to install and configure it, and a paragraph per feature. Detail goes into `docs/` (`how-it-works.md`, `configuration.md`, `troubleshooting.md`), and the README links to it. Keep the README's section headings stable: release notes and issues link to them.

## Releasing

Changes note themselves in `CHANGELOG.md` under `## Unreleased` as they land. To release, run `npm version major|minor|patch` on a clean `main`: its `version` hook (`tools/release-version.mts`) writes the new version into `.claude-plugin/plugin.json` and turns the `Unreleased` heading into the version, and npm commits everything as `chore: release <version>` and tags it `v<version>`. With nothing under `Unreleased` the hook fails and nothing is committed; `git checkout package.json package-lock.json` undoes npm's own bump. Then push the commit and the tag, and create the GitHub release with the version as its title and its changelog section as its body. Claude Code updates installed copies only when the version in `plugin.json` changes.

## Pull requests

Using AI tools to prepare a change is fine, and expected for a plugin like this. Say so in the pull request description, and be able to explain every part of the change yourself. Keep the README's Limitations section honest: if a change fixes or introduces a known limit, update it.
