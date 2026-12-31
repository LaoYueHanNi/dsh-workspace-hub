# DR: 仓库以 MIT 许可证开源

Status: implemented

## Problem

仓库已设为公开，`package.json` 也早已声明 `"license": "MIT"`，但根目录缺少 `LICENSE` 文件，README 中也没有任何许可证说明。没有仓库级许可证全文时，公开仓库默认仍是“保留所有权利”，外部用户与贡献者无法从仓库本身获得复制、修改、分发和商用的明确授权，npm 包声明也与仓库实际情况不一致。

## Decision

根目录新增标准 MIT License 全文，版权声明为 `Copyright (c) 2026 LaoYueHanNi`；`README.md` 与 `README.zh.md` 增加许可证章节，链接到 [`LICENSE`](../../../LICENSE)；`CHANGELOG.md` 的 `[Unreleased]` 记录此次开源动作。`package.json` 中已有的 `"license": "MIT"` 保持不变。

## Alternatives considered

- **Apache-2.0** —— 提供明确的专利授权与 NOTICE 要求，对企业采用更稳妥；但文本与合规负担更重，当前项目也没有需要单独处理的专利诉求，MIT 的简洁足够。
- **不添加 LICENSE 文件，仅保留 package.json 中的 MIT 声明** —— npm 元数据虽有声明，但 GitHub 仓库首页无法识别许可证，外部使用者缺少仓库级授权文本，公开仓库下默认保留所有权利，容易产生歧义。
- **GPL 系（GPL-3.0 / AGPL-3.0）** —— copyleft 会限制下游在闭源或商业产品中集成，与插件希望被更多 DSH 用户和生态项目采用的目标相悖。

## Consequences

- 任何人都可按 MIT 条款自由使用、修改、分发和商用本项目，只需保留版权声明与许可声明；项目方不对使用本软件产生的损害承担责任。
- 这是宽松型许可，不要求衍生作品开源，也不含专利授权条款；若未来考虑企业双许可或专利风险，需要重新评审本记录。
- GitHub、npm 与 README 的许可信息保持一致，外部贡献者与使用者可在仓库首页直接确认许可条款。
