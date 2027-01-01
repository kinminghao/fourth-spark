# 平台接入说明

所有资源均沿用同一母版。Apple 和自适应、可遮罩资源由系统决定最终外轮廓。仅在传统桌面、旧式启动器与普通 Web 图标内提供独立底板。

- **macOS** 将 macos/Assets.xcassets 合入应用，在 Xcode 中指定 AppIcon。传统打包使用 Vianes.icns。PNG 取自相同目录。64、32、16 px 的 Dock 与 Finder 比例见 [平台板](../preview/boards/board-03-platform-icons.png)。[Apple 图标配置](https://developer.apple.com/documentation/xcode/configuring-your-app-icon)。
- **iOS / iPadOS** 采用独立的 ios/Assets.xcassets，单尺寸 1024 的 universal 配置，Any / Dark / Tinted 三个 appearance。深色透明图层让系统绘制底色。不要将两个同名 AppIcon 同时设为同一目标的主图标。app-store.png 为不透明商店源图。使用 Xcode 26 的资产目录兼容工作流，未提供 Icon Composer 分层工程。[Apple 设计说明](https://developer.apple.com/design/human-interface-guidelines/app-icons)。
- **Windows** Win32 嵌入 vianes.ico，安装器与任务栏分别引用 installer.ico、taskbar.ico。通知区按底色使用 tray 中对应图标。打包应用的 Square44x44Logo 指向 Assets\AppList.png，Square150x150Logo 与 StoreLogo 引用对应资源基本名。随包保留限定名，按项目补齐清单和显示名称。[Microsoft 资源限定名](https://learn.microsoft.com/en-us/windows/apps/design/iconography/app-icon-construction)。
- **Linux** 合并 linux/share 到安装前缀下的 share。桌面文件需匹配实际 Exec 可执行文件与应用 ID，按发行版更新图标缓存。托盘可从 tray 选择单色位图。[freedesktop.org 主题规则](https://specifications.freedesktop.org/icon-theme/latest/)。
- **Android** 合入 res，建议 compileSdk 33 以上。application 中引用 android:icon="@mipmap/ic_launcher" 与 android:roundIcon="@mipmap/ic_launcher_round"。v26 引用独立前景与颜色资源，v33 增加系统着色用的单色层。旧系统用五档 PNG。[Adaptive Icon](https://developer.android.com/develop/ui/compose/system/icon_design_adaptive) 与 [Google Play 图标](https://developer.android.com/distribute/google-play/resources/icon-design-specifications)。
- **Web** 将 web 目录内容部署到站点根，head.html 为引用片段。若路径变化同步修改 manifest 和链接，按站点实际情况配置作用域与应用入口。[W3C Web App Manifest](https://www.w3.org/TR/appmanifest/)。

## 商店素材

marketing/app-stores 包含 macOS、iPhone、iPad、Microsoft、Google Play 的可编辑 SVG。导出前请用 [本地工具](../marketing/app-stores/editor.html) 选择真实截图，或替换 SVG 的 screenshot-slot 区域。它们仅是排版起点。Mac 2880 × 1800，iPhone 1320 × 2868，iPad 2064 × 2752，桌面 1920 × 1080，手机 1080 × 1920。Google Play feature 为 1024 × 500。根据具体设备与商店类型复核 [Apple 截图规格](https://developer.apple.com/help/app-store-connect/reference/app-information/screenshot-specifications/) 和 [Google Play 预览资产要求](https://support.google.com/googleplay/android-developer/answer/9866151?hl=en)。商店图标底稿供归档，Apple 最终使用构建上传的图标。
