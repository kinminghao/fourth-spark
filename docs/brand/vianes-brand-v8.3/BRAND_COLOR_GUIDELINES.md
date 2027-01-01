# VIANES · 品牌色彩规范 V8.3

**Ember Orange　#C34718　/　C3 Refined**

VIANES 用余烬橙标记品牌和发起操作的位置。工作台以白色、浅灰和石墨灰承载代码与任务。任务是否成功、需要检查或仍在运行，由状态图标、文字和独立状态色说明。

[离线色彩规范](preview/index.html)　·　[完整色阶](previews/color-system.png)　·　[标志用色](previews/logo-usage.png)　·　[浅色应用](previews/light-theme.png)　·　[深色应用](previews/dark-theme.png)　·　[组件状态](previews/component-states.png)

## 1　直接采用的品牌值

| 用途 | 语义 Token | 基础色 | HEX | 规则 |
| --- | --- | --- | --- | --- |
| 品牌主色 | `brand.primary` | Ember 600 | `#C34718` | 两个主题都保持不变，变更需品牌负责人确认 |
| 深底强调 | `brand.accent` | Ember 300 | `#FFAD69` | 石墨底标志及深色主题主操作 |
| 主色上的文字 | `brand.onPrimary` | Neutral 0 | `#FFFFFF` | 仅与正式主色配对 |
| 石墨色 | `brand.graphite` | Neutral 900 | `#17181C` | 深色工作台与双色标志左臂 |
| 暖浅底 | `brand.warmLight` | Ember 50 | `#FFF1E7` | 局部选中区域，正文使用 text.selected 或 text.link |
| 暖灰 | `brand.warmGray` | Warm Gray 50 | `#FAF9F7` | 少量辅助底色，工作区以中性灰为主 |

**最容易混用的两个值**　`brand.primary` 代表品牌身份。`action.primary` 随主题适配。需要显示品牌主色时取前者，实现按钮时取组件变量。深色模式的主按钮用杏橙配近黑字，不能沿用主色上的白字。

## 2　Ember 色阶

正式主色固定在 600，向浅色过渡时逐步提高明度，色相略向杏色移动。保留 50、300、600 三个锚点。其余级别在 OKLCH 中规划明度、色度与色相，遇到超出 sRGB 的目标时保持明度与色相并降低色度，再量化为 8 位 sRGB。下表用量化结果反算，L 与 C 保留六位，h 单位为度。

| 级别 | HEX | RGB | OKLCH（L / C / h） | 使用示例 |
| --- | --- | --- | --- | --- |
| 50 | `#FFF1E7` | 255 241 231 | 0.966452 / 0.020194 / 58.072 | 浅色选中底 |
| 100 | `#FFDDC3` | 255 221 195 | 0.919223 / 0.051240 / 59.490 | 浅色辅助层 |
| 200 | `#FFC79A` | 255 199 154 | 0.869081 / 0.086939 / 60.084 | 深色悬停 |
| 300 | `#FFAD69` | 255 173 105 | 0.813693 / 0.128054 / 59.248 | 深色主操作 |
| 400 | `#F7883E` | 247 136 62 | 0.736373 / 0.160031 / 51.100 | 深色按下 |
| 500 | `#E55F0D` | 229 95 13 | 0.647291 / 0.183823 / 44.120 | 传播渐变亮端 |
| 600 | `#C34718` | 195 71 24 | 0.562901 / 0.168168 / 38.677 | 正式主色 |
| 700 | `#9F3817` | 159 56 23 | 0.483821 / 0.143847 / 37.189 | 浅色悬停与链接 |
| 800 | `#7A2C16` | 122 44 22 | 0.403869 / 0.114156 / 36.272 | 浅色按下与选中文字 |
| 900 | `#562114` | 86 33 20 | 0.323669 / 0.082287 / 35.010 | 深暖辅助层 |
| 950 | `#2E140D` | 46 20 13 | 0.227791 / 0.044777 / 36.011 | 深色官网品牌底 |

[全部 86 个基础色的 HEX、RGB 和 OKLCH 表](exports/scales.csv) 覆盖 Ember 11 级、Neutral 15 级、Warm Gray 5 级以及五套各 11 级的功能色。Neutral 的 0 和 1000 分别为纯白、纯黑，额外的 25 与 850 用于代码区与深色浮层。暖灰单列，避免给默认主题引入持续暖色偏。灰度接近零色度时，h 记为 0。

## 3　标志的选择

几何母版为 [C3 Refined](tools/c3-refined.svg)，所有文件保留两条闭合路径和 512 × 512 坐标系。SVG 背景透明，负空间来自路径之间与路径内部的开口。保持等比缩放，保留原有画布留白。

| 文件 | 使用场景 | 着色方式 |
| --- | --- | --- |
| [标准主标](logo/brand-primary.svg) | 白色和常规浅色品牌环境 | 整体 Ember 600 |
| [黑色](logo/monochrome-black.svg) / [白色](logo/monochrome-white.svg) | 印刷、受限背景、反白 | 整体纯黑或纯白 |
| [深色背景主标](logo/dark-background.svg) | 石墨灰环境首选 | 整体 Ember 300 |
| [浅底双色](logo/dual-tone.svg) | 大尺寸辅助表达 | 左臂 Graphite，右臂与底座 Ember 600 |
| [深底双色](logo/dark-dual-tone.svg) | 深底辅助表达 | 左臂白色，右臂与底座 Ember 300 |
| [可选渐变](logo/gradient.svg) | 传播素材 | 两个实体共享同一条 Ember 700 → 500 渐变 |

小尺寸优先单色。16–32 px 的细缝仍受栅格化影响，本轮保留原始曲线与负空间。未提供操作系统图标包。宣传页及工作台中的文字沿用既有 Inter 示例，未定稿独立品牌字标。

## 4　主题与交互

| 语义角色 | 浅色 | 深色 |
| --- | --- | --- |
| surface.canvas | #FFFFFF | #17181C |
| surface.panel | #F7F7F9 | #101115 |
| surface.elevated | #FFFFFF | #1E2025 |
| surface.overlay | #FFFFFF | #282A32 |
| surface.selected | #FFF1E7 | #282A32 |
| text.primary / secondary / muted | #101115 / #393E49 / #565B68 | #F7F7F9 / #DDDFE4 / #A1A5B0 |
| border.strong | #747885 | #A1A5B0 |
| action.primary / hover / pressed | #C34718 / #9F3817 / #7A2C16 | #FFAD69 / #FFC79A / #F7883E |
| action.onPrimary | #FFFFFF | #101115 |
| action.focusRing | #C34718 | #FFAD69 |

主操作使用实心按钮和动词。示例里的悬停加下划线，按下增加内侧边线，键盘焦点用 3 px 外框并与控件间隔 3 px。选中项另带边线和较重字重。深色主题的选中卡片延续中性灰底，避免研发界面大面积染橙。输入框等需要识别边界的控件使用 border.strong。普通列表分隔使用 border.default 或 border.subtle。

| 状态 | 浅色前景 | 深色前景 | 非颜色信号 |
| --- | --- | --- | --- |
| Success | #146C43 | #61D69D | 圆形对勾、已完成 |
| Warning | #796000 | #F2D253 | 三角感叹号、需检查或警告数量 |
| Error | #B42449 | #FF87A1 | 圆形叉号、执行失败 |
| Info | #195BA4 | #86BDFF | 信息图标、任务信息 |
| Running | #5944B5 | #BBA6FF | 循环箭头、运行中及计时 |

状态前景分别采用 700 和 300，浅底徽标使用背景 50 和边框 600，深底徽标使用背景 950 和边框 400。选中哪个 Agent 与哪个 Agent 正在执行是两种独立状态。参见 [对比度与色觉验证](validation/accessibility-report.md)。

## 5　研发接入

解压后打开 [preview/index.html](preview/index.html)，无需网络。切换主题后可按 Token 名、CSS 变量或 HEX 搜索。点击名称复制路径，点击色值复制 HEX。产品场景为沿用 V8.2 的演示界面。组件页可测试悬停、按下、键盘焦点、选中、禁用及对话框。

颜色变化只在以下四份源文件中维护。文件使用嵌套 JSON、`$type`、`$value`、sRGB HEX 字符串和花括号别名。

1. [primitives.json](tokens/primitives.json) 定义 86 个基础颜色。
2. [semantic-light.json](tokens/semantic-light.json) 和 [semantic-dark.json](tokens/semantic-dark.json) 每套提供 61 个相同名称的语义 Token，直接指向基础层。
3. [components.json](tokens/components.json) 为 12 类组件提供共 79 个别名，只引用语义层。两套主题共用同一文件。

[汇总 JSON](tokens/design-tokens.json) 保留原始树、分主题解析值和数值坐标。解析别名时，以当前主题的语义树为组件查找域，以共享基础树为语义查找域。基础色命名如 `color.ember.600`，组件命名如 `component.primaryButton.background`。

**CSS**　引入 [colors.css](exports/colors.css) 后，在根节点或局部容器设置 `data-theme="light"` 或 `data-theme="dark"`。未指定时为浅色。

```css
.create-task {
  color: var(--component-primary-button-text);
  background: var(--component-primary-button-background);
}
.create-task:hover { background: var(--component-primary-button-hover); }
.create-task:active { background: var(--component-primary-button-pressed); }
.create-task:focus-visible {
  outline: 3px solid var(--component-primary-button-focus);
  outline-offset: 3px;
}
.create-task:disabled {
  color: var(--component-primary-button-disabled-text);
  background: var(--component-primary-button-disabled-background);
}
```

**TypeScript**　[colors.ts](exports/colors.ts) 提供主题与路径的字面量联合类型、解析结果及变量名映射。

```ts
import { getColor, cssVariables, type Theme, type ComponentToken } from "./exports/colors"

const key: ComponentToken = "component.primaryButton.background"
export const buttonFill = (theme: Theme) => getColor(theme, key)
export const buttonVariable = cssVariables[key]
```

**重建**　在本包根目录使用 Node.js 20 或更高版本运行以下命令。第一条不依赖第三方库。第二条需要本地安装 Playwright 和 Chromium。

```sh
node tools/build.mjs
node tools/render.mjs
```

构建会检查主色锚点、色阶明度、sRGB 往返、引用层级、两主题键名一致性、CSS 名称冲突、SVG 路径与对比度，再生成 JSON 汇总、CSS、TypeScript、CSV、标志、页面数据和机器可读报告。PNG 由第二条命令渲染。修改源值后需同步复核本规范与人工说明。字体与界面图标许可随 preview/assets 提供。

本轮结束于 V8.3 色彩工程交付。品牌负责人确认后再开展 V9 字标与图文组合设计。
