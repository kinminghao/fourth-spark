# VIANES Brand Guidelines V1.0

![VIANES](../marketing/github/readme-light.svg)

## 01　名称与理念

VIANES 由 Via（路径）与 Nexus（连接、交汇）而来。Vianes 是面向 AI 原生研发的跨平台多智能体工作台。不同智能体沿独立轨迹执行任务，设备与环境在一个工作空间协作。人负责目标、方向与最终决策。

正式字标用 **VIANES**，正文与产品名用 **Vianes**，包名、文件名和技术标识用 **vianes**。标语为 **Where paths converge.**，保留句点。中文释义为「让不同的轨迹在此交汇」。

## 02　标志与字体

[唯一 C3 Refined 母版](../source/mark/vianes-c3-refined.svg) 由两块闭合曲面构成。右侧回折形成逐渐收窄的通道。图形的非对称张力与底部水平切线使 V 轮廓保持稳定。512 方框内可见范围为 x 29.833–482.500、y 94.813–438.813。负空间直接透底。

正式字标为 B2 Geist 600，全大写。使用原生字偶距，整体字距 −0.012 em，保留原始 B2 在 VI、IA、AN、NE、ES 的额外微调 0、−6、0、0、−3（千分之一 em）。字形未经定制。字宽 3522.4，E 高 710，S 超出上下各 16，实际墨迹高 742。按 [B2 参数](../source/wordmark/b2.json) 生成闭合路径。编辑器仅用于文字源预览，发布使用转曲文件。

产品界面 Inter，代码和终端 Geist Mono。中文优先设备系统字体，可选 Noto Sans CJK。字体文件、版本和分发条件见 [许可](../licenses/README.md)。

## 03　锁定组合

以 E 的大写高度为 H。所有尺寸按可见轮廓计算，最小宽度按导出画布计算。除少量防裁切边距外，组合不内置安全区。参考 [测量记录](../source/geometry/metrics.json)。

| 形式 | 几何关系 | 最小宽度 |
| --- | --- | --- |
| 独立图形 | 保留原始 512 方框，图形可见高为 344 | 48 px |
| 字标 | 墨迹宽 4.961 H，高 1.045 H | 64 px |
| 横排 | 图高 1.283 H，间距 0.305 H，图形可见中心比字标中心低 0.040 H | 128 px |
| 竖排 | 图高 2.177 H，间距 0.483 H，水平中心对齐 | 96 px |
| 组合及标语 | Inter 450，字号为字标字号的 29%，墨迹垂直间隔 0.33 H | 256 px |

横向标语左对齐字标，竖向标语沿中轴居中。横竖排及字标四周至少留 0.5 H，独立图形留可见高度的 1/4。可将画布原有留白计入。原始图形重心偏上，禁止按黑色面积中心重新定位。

1× 下 12 px 仅做压力测试。16–32 px 的紧凑入口只用单色图形并接受曲线缝隙局部合并。高密度屏按物理倍率供图，保持视觉布局尺寸。非方形位图文件名标注宽度。详见 [实测记录](../validation/REPORT.md)。

## 04　背景与色阶

| 令牌 | 数值 | 用法 |
| --- | --- | --- |
| brand.primary | #C34718 | 浅底图形、主品牌识别 |
| brand.accent | #FFAD69 | 深底图形、暗色强调 |
| brand.graphite | #17181C | 字标、深色品牌画布 |
| brand.warmLight | #FFF1E7 | 浅色选中表面 |
| brand.white | #FFFFFF | 白底、深底字标 |

默认浅底用余烬橙与石墨，深底用强调橙与白。纯黑白版适合单色介质。双色方案左侧分别用石墨或白，右侧用对应主题品牌橙。传播用渐变沿 (32,95) 到 (480,360) 从 #9F3817 过渡到 #E55F0D。客户端不使用渐变。

![完整八组色阶和核心字体](../preview/boards/board-02-color-typography.png)

Ember、Neutral、Warm Gray 及五组功能色的 86 个色值见 [色阶 CSV](../design-tokens/scales.csv)，含 sRGB 与 OKLCH。浅深色共用语义键。成功、警告、错误、信息、运行分别绑定 status.success、warning、error、info、running 下的 foreground、background、border，始终配合文字和图标。运行中用进度信号，警告用三角及明确后果提示。主按钮用 component.primaryButton，避免以品牌橙表示异常。强调橙底请用深色文字。

## 05　平台、传播与禁例

[平台目录说明](../icons/README.md) 给出 macOS、Windows、Linux、iOS/iPadOS、Android 和 Web 的入口、遮罩与商店要求。标准应用图标为橙底白图。系统暗色专用前景采用强调橙。独立托盘使用黑或白。

GitHub 参考 [嵌入代码](../marketing/github/embed.md)。网站页头与页脚采用横向组合。公共分享使用 1200 × 630 的 OG 图，GitHub 仓库预览使用 1280 × 640。社区头像使用不带文字的方形图。商店模板须放入真实截图。

辅助曲线取自右侧轨迹的两段内缘。脚本通过重复间隔与透明度控制密度，在 graphics 中分别提供单线、汇聚轨迹、曲面和低对比背景。限定于传播边缘或大面积留白。不要将轨迹附加到 C3。

禁止拉伸、旋转、覆盖负空间、调整字形、重排字距、加投影、模糊、发光和低对比叠放。复杂背景使用纯色承载区。参见 [手册第 7 页](Vianes-Brand-Guidelines-v1.0.pdf#page=7)。

## 06　工程接入

[统一 JSON](../design-tokens/tokens.json) 的 primitives、semantic.light/dark、components 为三级颜色树。notation 与 resolved 是颜色转换和解析结果。foundations 下的 primitive、semantic、component 定义字体、字号、字重、间距和组件引用。组件覆盖按钮、输入框、状态徽标、卡片、标签、侧栏、提示框等。

```css
@import "./design-tokens/css/colors.css";
.panel {
  background: var(--surface-panel);
  color: var(--text-primary);
  font: var(--type-body-size) var(--type-body);
  padding: var(--component-sidebar-padding);
}
```

在根元素设置 data-theme="dark" 或 "light"。只需一种主题时选择 theme-light.css 或 theme-dark.css。Tailwind v4 先引入 tailwindcss，再引入 tailwind-theme.css。产品自托管字体时声明 @font-face 并保留许可证。TypeScript 调用 getColor("dark", "status.running.foreground")。还原源及构建步骤见 [README](../README.md)。
