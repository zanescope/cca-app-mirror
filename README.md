# cca-app-mirror

面向 **Codex Desktop**、**Claude Desktop** 与 **Antigravity Desktop** 的官方原版安装包**原样、可校验、自动同步镜像仓库**，原生适配 `CCA-App-Manager` 客户端。

## 安全与透明承诺

- **原样搬运、零修改**：所有安装包均由 GitHub Actions 直接从 OpenAI / Anthropic / Google 官方分发接口拉取，一字节不改，完整保留官方原厂数字签名（Windows Authenticode / macOS `codesign`）。
- **全量 SHA-256 校验**：每次同步自动产出 [catalog/catalog.json](catalog/catalog.json)、[catalog/SHA256SUMS.txt](catalog/SHA256SUMS.txt) 与 [catalog/catalog.sha256](catalog/catalog.sha256)，客户端下载前后严格校验体积与 SHA-256。
- **双轨分发架构**：
  1. **轨道 1（GitHub Releases）**：所有官方原版安装包归档至本仓库 Releases，海外可直连，国内用户可在客户端手动切换自定义 GitHub 代理前缀。
  2. **轨道 2（自建边缘加速 · 可选）**：支持通过 `worker/download-router.mjs` 接入自有 Cloudflare R2（全球零出站流量费）与国内 S3/OSS/COS 预签名 302 分流（按 `CF-IPCountry` 自动路由），直出 `200 OK` 清单与断点续传下载。

## 桌面版本与安装来源

Codex、Claude 官网版和 Antigravity 共用一条历史处理流程。每个客户端和平台的当前版本存放在 `entries`，其余稳定版存放在 `history`，由同一个 `stableHistory` 函数排序去重。版本完整时，镜像按日常同步结果滚动保留最近五版，无需另行查询历史。管理器只需读取 `catalog.json`。

对尚未积累够五版的旧目录，[历史恢复脚本](scripts/restore-desktop-history.mjs)在镜像同步过程中一次读取公开 Release 列表，并核对主分支历次发布的状态文件。仅当应用、平台、格式、版本、附件路径、大小和 SHA-256 均匹配时才回填。未通过包内检查的 MSIX 标签不能补位。只恢复归档记录，不重传旧文件，不复用滚动直链。真实库存不足的组合保留实际数量。

镜像按 [manager-rules.lock.json](manager-rules.lock.json) 固定的 CCA-App-Manager 提交生成 v1 清单。`version` 保留查找标签，`appVersion` 表示应用内部版本，`packageVersion` 表示安装包修订或构建号，`packageFormat` 标明格式。没有依据的字段省略。各平台按应用版本排序，同版保留最高包修订，按 SHA-256 去重，最多列出五个稳定版。历史记录只使用归档地址。

| Windows 安装方式 | 镜像记录 | 管理器比较对象 |
| --- | --- | --- |
| Codex 官方离线 MSIX 或微软商店安装 | 从同一份安装包的 `app/resources/app.asar` 读取三段应用版本，从 `AppxManifest.xml` 读取四段包版本 | 当前用户注册的 OpenAI.Codex 应用及包版本 |
| Codex 便携副本 | 同一份 MSIX 中的应用和包版本 | 当前选中副本的应用版本和已知来源包版本，独立于系统应用 |
| Claude 官网安装版 | 官网安装器版本和文件格式 | 官网安装实例 |
| Claude 商店版或便携副本 | 官网安装器不参与这两种副本的更新 | 商店版由微软商店更新，便携副本从本机商店版同步 |

Windows Codex 同步使用 Node.js 22 和 Python 3 标准库。先核对官方直链的包标识、架构、包版本、大小与 ETag，下载后只读检查实际包内容。历史附件的名称和 Release 标签可能来自较早的版本源，显示和判断以清单中的实测版本为准。更新检查无需预下载，安装前管理器仍会验证文件摘要、签名和实际版本。

## 自动同步规则与双仓校验

[Propose manager version rules](https://github.com/zanescope/cca-app-mirror/actions/workflows/sync-manager-rules.yml) 每六小时检查一次，也可以在 Actions 中选择 `main` 手动运行。它优先跟踪包含已锁定提交的管理器 `main`。合入主干前跟踪 `codex/review-0.1.0-7139`。两条分支均不包含固定提交时会停止，需人工检查分支历史。

只有[监控的规则、比较样本或判断逻辑](scripts/manager-rules.mjs)变化才创建或更新 `automation/manager-rules` 分支上的一个 PR。允许同步七个共享模块、独立命名的管理器参考生成器、比较样本和锁文件。管理器的前端和 Rust 代码留在原仓库。机器人不批准、不合并 PR，不改动正式附件、清单或管理器版本。仓库需要允许 Actions 创建 PR，未使用个人访问令牌。

[Verify manager and mirror](https://github.com/zanescope/cca-app-mirror/actions/workflows/verify-manager.yml) 对主分支和 PR 运行只读检查。工作流核对完整提交 SHA 和共享文件，用固定生成器从状态及历史重建桌面清单，再运行镜像测试、管理器镜像套件及前端版本用例。提议工作流也会在机器人分支上主动发起检查。审核时请确认检查对应最新提交。若 GitHub 另行要求批准运行 PR 工作流，可在检查变更后批准测试。

正式同步在下载前执行完整双仓校验，包括管理器的版本判断测试。生成新清单后、上传前再次核对桌面记录顺序、版本字段、下载源和摘要。失败时保留原清单。管理器来源仓库有新提交时，现有镜像继续使用上次合入的规则，直至新 PR 通过并合并。

在 Actions 的 Sync Official Installers Mirror 选择 `main` 并勾选 `verify_only`，即可在临时检出目录验证清单重建和完整双仓测试。此模式跳过安装包探测、Release 上传和仓库写入。

本地可执行 `node scripts/manager-rules.mjs check`、`node scripts/verify-manager-catalog.mjs` 和 `node --test tests/*.test.mjs`。若有处于锁定提交的管理器检出目录，向 `check` 追加该路径可同时核对上游文件。

## Claude Code 桌面运行组件

既有定时任务每半小时请求一次同步，实际启动时间由 GitHub 调度。手动选择 `claude-desktop` 可同步客户端及其绑定的组件，选择 `claude-code-runtime` 可仅补齐当前镜像。工作流仅在公开仓库主分支使用标准 Ubuntu 执行器。组件只上传到 GitHub Releases，不写入 Actions 缓存、制品、R2 或 S3。

流程只读解包 EXE、DMG、DEB 中的 app.asar，按安装包 SHA-256 复用检测结果。它依据客户端要求的版本检查 Anthropic 压缩版清单原文的 RSA-SHA512 签名及六个平台的大小和摘要。仅当正式签名清单完全匹配时才接受带提交号的预发布路径。绝不执行安装器或客户端脚本，也不跟踪独立 CLI 的 latest。

目录保留当前绑定和最近三组历史版本，旧版 Release 不删除。组件上传后通过 GitHub 回读，验证通过才提交目录。单项探测失败会保留原记录，其他应用可独立更新。使用 `node --test tests/*.test.mjs` 运行本地测试。设置 `GITHUB_REPOSITORY` 为仓库全名后，运行 `node scripts/verify-runtime.mjs` 可仅通过 GitHub 校验线上目录和每个组件，文件保存在 `staging/readback`。

Claude Code 组件保持原始字节，版权归 Anthropic 所有，使用受[上游许可条款](https://github.com/anthropics/claude-code/blob/main/LICENSE.md)约束。

## 在 `CCA-App-Manager` 中使用

在「安装与卸载 → 切换下载源」中选择或添加清单地址：

```text
https://raw.githubusercontent.com/zanescope/cca-app-mirror/main/catalog/catalog.json
```

如已部署自定义 Cloudflare Worker 镜像域名，只需直接填入根域名（如 `https://dl.example.com/`），客户端会自动补全 `/catalog.json`。

## 许可证与声明

本项目脚本与配置以 `AGPL-3.0-only` 开源。镜像分发的官方客户端安装包版权与许可仍归 OpenAI、Anthropic、Google 各自所有；本项目与上述厂商无任何官方从属关系。
