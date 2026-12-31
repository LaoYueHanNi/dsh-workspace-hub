<p align="center">
  <img src="./icon.svg" width="72" height="72" alt="Workspace Hub" />
</p>

<h1 align="center">@laoyuehanni/dsh-workspace-hub</h1>

<p align="center">
  Multi-project product panels and on-demand multi-directory requirement workspaces for DeepSeek Harness (dsh) 0.4.
</p>

<p align="center">
  <a href="./README.zh.md">中文文档</a> · <a href="./docs/SPEC-V1.md">Architecture Spec (V1)</a> · <a href="./CHANGELOG.md">Changelog</a>
</p>

## Installation

Requires DeepSeek Harness `^0.4.0-rc.1` and Node `>= 22.19`.

```sh
dsh plugin --profile web add @laoyuehanni/dsh-workspace-hub
```

Local development link:

```sh
pnpm install
pnpm run build:all
dsh plugin --profile web add link:/path/to/dsh-workspace-hub
```

## Verification

```sh
pnpm run typecheck && pnpm run check:decisions && pnpm run build:all && pnpm test
```

## License

Released under the [MIT License](./LICENSE).
