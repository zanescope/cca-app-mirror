# cca-app-mirror

面向 **Codex Desktop**、**Claude Desktop** 与 **Antigravity Desktop** 的官方原版安装包**原样、可校验、自动同步镜像仓库**，原生适配 `CCA-App-Manager` 客户端。

## 安全与透明承诺

- **原样搬运、零修改**：所有安装包均由 GitHub Actions 直接从 OpenAI / Anthropic / Google 官方分发接口拉取，一字节不改，完整保留官方原厂数字签名（Windows Authenticode / macOS `codesign`）。
- **全量 SHA-256 校验**：每次同步自动产出 [catalog/catalog.json](catalog/catalog.json)、[catalog/SHA256SUMS.txt](catalog/SHA256SUMS.txt) 与 [catalog/catalog.sha256](catalog/catalog.sha256)，客户端下载前后严格校验体积与 SHA-256。
- **双轨分发架构**：
  1. **轨道 1（GitHub Releases）**：所有官方原版安装包归档至本仓库 Releases，海外可直连，国内用户可在客户端手动切换自定义 GitHub 代理前缀。
  2. **轨道 2（自建边缘加速 · 可选）**：支持通过 `worker/download-router.mjs` 接入自有 Cloudflare R2（全球零出站流量费）与国内 S3/OSS/COS 预签名 302 分流（按 `CF-IPCountry` 自动路由），直出 `200 OK` 清单与断点续传下载。

## 在 `CCA-App-Manager` 中使用

在「安装与卸载 → 切换下载源」中选择或添加清单地址：

```text
https://raw.githubusercontent.com/zanescope/cca-app-mirror/main/catalog/catalog.json
```

如已部署自定义 Cloudflare Worker 镜像域名，只需直接填入根域名（如 `https://dl.example.com/`），客户端会自动补全 `/catalog.json`。

## 许可证与声明

本项目脚本与配置以 `AGPL-3.0-only` 开源。镜像分发的官方客户端安装包版权与许可仍归 OpenAI、Anthropic、Google 各自所有；本项目与上述厂商无任何官方从属关系。
