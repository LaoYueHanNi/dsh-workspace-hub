<p align="center">
  <img src="./icon.svg" width="72" height="72" alt="项目面板" />
</p>

<h1 align="center">@laoyuehanni/dsh-workspace-hub</h1>

<p align="center">
  面向 DeepSeek Harness（dsh）0.4 的多项目产品面板与按需求多目录工作区插件。
</p>

<p align="center">
  <a href="./README.md">English</a> · <a href="./docs/SPEC-V1.md">V1 完整架构规格书</a> · <a href="./CHANGELOG.md">更新日志</a>
</p>

## 安装

要求 DeepSeek Harness `^0.4.0-rc.1` 与 Node `>= 22.19`。

```sh
dsh plugin --profile web add @laoyuehanni/dsh-workspace-hub
```

本地源码联动调试：

```sh
pnpm install
pnpm run build:all
dsh plugin --profile web add link:/path/to/dsh-workspace-hub
```

## 本地验证

```sh
pnpm run typecheck && pnpm run check:decisions && pnpm run build:all && pnpm test
```

## 许可证

本项目基于 [MIT License](./LICENSE) 开源。
