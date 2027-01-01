# VIANES Brand Assets v1.0.0

[离线浏览](preview/index.html) · [PDF 手册](guidelines/Vianes-Brand-Guidelines-v1.0.pdf) · [Markdown 规范](guidelines/brand-guidelines.md) · [质量记录](validation/REPORT.md) · [许可证](licenses/README.md)

## 直接使用

解压后双击 preview/index.html。包内相对路径无需网络或服务器。PNG 文件名末尾的数字是输出宽度，非方形图按比例取整。备用小规格仅用于压力测试，请按手册最小尺寸选用。

| 任务 | 路径 |
| --- | --- |
| 独立图形、字标、横竖排、标语 | assets/logo 与 assets/raster |
| 客户端接入 | icons 下的平台目录，参阅 [接入说明](icons/README.md) |
| CSS、TypeScript、JSON、Tailwind v4 | design-tokens |
| 官网、社区、GitHub、商店 | marketing，含 [截图排版工具](marketing/app-stores/editor.html) |
| 视觉检查 | [5 张评审板](preview/boards/) 与 [渲染数据](validation/sizes.json) |
| 编辑排版 | [文字源](source/wordmark/editable.html) 和 [参数](source/wordmark/b2.json) |

## 本地构建

建议 macOS，Python 3.13、Node.js 22 或以上、GNU Make，需能显示中文的系统字体。首次安装依赖需要网络。构建过程不下载素材。

```sh
python3 -m venv .venv
source .venv/bin/activate
python -m pip install -r requirements.txt
npm ci
node node_modules/playwright-core/cli.js install chromium
make verify
make build
make validate
make preview
# 退出预览后
make release
```

- verify 比对现有清单、PDF 和验收图。build 重建资源、执行基础验证并更新清单。validate 另做 TypeScript 严格检查。preview 在本机 4173 端口提供 /preview/。release 执行完整验证并把 ZIP 和 SHA-256 写到上一级。
- 已有 Chromium 可以设置 BROWSER_EXE。安装完整 Xcode 时检查两种 Assets.car 与 ICNS，其他环境使用 PNG 帧封装 ICNS。AAPT2 环境变量可指向 Android SDK 的 aapt2，缺少的原生工具会从 checks.json 的 native 部分省略。报告随本机检测更新。跨机器字体回退、ICNS 和 PDF 元数据可能造成字节差异。
- 源文件为 source/mark、wordmark/b2.json、fonts、tokens 与 templates。source/geometry 是计算记录与图标布局派生。冻结来源以 baseline.sha256 守护。版本更新需同时检查源文件、依赖、文档、版本与验证阈值。未授权时不要变更母版或重签基线。
- scripts/identity.py 负责路径和组合，export.py 负责平台与传播，tokens.mjs 负责令牌，manual.py 与模板生成预览和手册，check.py 和 package.py 执行验证与发布。Markdown 保留为可维护正文，规范变更须同步手册排版源。manifest.json 对自身以外的交付文件记载大小及哈希。
- 官网及工作台沿用历史样张，未连接真实账户。商店空框及编辑器示例供本地替换。未附证书、可执行应用、商店审核或真机验收结论。
