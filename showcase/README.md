# Aidy · 十分钟后，我再来找你。

[打开本地网页](site/index.html) · [一分钟宣传片](site/Aidy.mp4) · [分镜与台词](site/story.txt)

[矢量图标](site/aidy.svg) · [透明 PNG](site/aidy.png) · [Windows 多尺寸图标](Aidy.ico)

[浅色预览](preview.jpg) · [深色预览](night.jpg) · [分享封面](site/share.jpg) · [页尾](footer.jpg) · [内测与赞赏预览](community.jpg)

## 交互演示

访客可以选择多久后回来问、告诉 Aidy 现在的进度，再看它如何跟进。网页把等待压缩到三秒。短片用同一份作品集串起日程、实际投入和次日回顾。

首屏的月亮、十分钟刻度与页尾字标互相呼应。首次打开采用深色。选择浅色、深色或跟随系统后，浏览器会记住偏好。

内测群、赞赏码均未开放，仅在 [预览模式](site/index.html?preview=community#community) 展示不可扫码的占位图。开启相应入口前，在 `#group` 或 `#support` 中换入真实图片和说明，将相应图片加入 `package_site.py` 的文件清单，并同步更新显示条件和验收脚本。

## 发布

- `site/` 是完整的静态站点。可双击 `index.html` 离线体验。视频、图片、脚本、样式和下载文件均使用相对路径，无需 npm 或后端服务。
- 公开托管时保留文件名大小写，入口为 `index.html`。托管服务需要支持 MP4 和 HTTP 字节范围请求。确定最终域名后可将 `og:image` 改为该域名下 `share.jpg` 的绝对 URL。部署包 `Aidy-site.zip` 仅包含新版站点，未打包旧版、制作脚本或测试数据。
- 网站测试版为 Windows x64 安装包，未签名。当前版本、构建提交、文件大小和两份下载的 SHA-256 记录在 [release.json](studio/release.json)。安装包、对应源码压缩包和整站压缩包属于构建产物，未提交到 Git。新检出的仓库需先构建，再部署，避免下载链接失效。
- 部署建议使用验证过的 `Aidy-site.zip` 解压内容。托管服务需要支持约 127 MB 的 EXE 文件。保留同目录中的源码压缩包和 `LICENSE.txt`，源码内附原始 README、构建输入、说明及网站版图标。

### 更新 Windows 下载

在仓库根目录运行，需先安装依赖。修改桌面应用后先提交相应文件，并为新包选择未用过的版本号。以下流程只构建网站用的文件，保留本机运行目录和快捷方式。

```powershell
$version = '0.1.1-beta.1'
$out = "tmp/web-release-$version-$(Get-Date -Format yyyyMMddHHmmss)"
if (Test-Path -LiteralPath $out) { throw '请选择新的构建目录' }
$flags = @('--publish','never','--x64',"-c.directories.output=$out","-c.extraMetadata.version=$version",'-c.win.icon=showcase/Aidy.ico')
node ./node_modules/electron-builder/out/cli/cli.js --win nsis @flags
if ($LASTEXITCODE) { throw '安装包构建失败' }
node ./scripts/build-portable.js --prepackaged "$out/win-unpacked" @flags
if ($LASTEXITCODE) { throw '便携版构建失败' }
python -B showcase/studio/prepare_release.py "$out" $version
if ($LASTEXITCODE) { throw '安装包验证失败' }
python -B showcase/studio/package_site.py
```

安装包内的程序会在隔离数据目录中进行启动检查。下载区文字、版本号及校验值由脚本同步写入。站点打包时会再次检查构建输入是否过期，再用 Chrome 从本地 HTTP 服务下载并比对文件。公开部署只需站点压缩包中的内容，无需上传构建目录或便携版。

## 素材边界

- Aidy 的宣传图标将聊天气泡、表盘、消息提醒组合成一枚图标，矢量源文件为 `site/aidy.svg`，影片使用同图导出的 `site/aidy.png`。微信模拟对话里的用户头像 `site/me.png` 为用户提供的原图。小猫抱钟插画与影片风景为本项目生成，首屏暮色湖景由 Canvas 程序绘制，陪伴模式的夜景与页尾字标为原创矢量绘图，音乐、交互音效和动效为本次编写。参考作品仅用于研究节奏与叙事，未复用其代码、音频、画面或产品素材。
- 对话、活动与时间线均为虚构。控制中心由仓库 HTML / CSS 加载示例状态呈现，日报由调度器和现有日报模板渲染。影片包含示意交互，并非微信实录。
- 轻量日程表示指尖时光接入后的安排视图，轻量时间日志根据时间线设计。没有宣称自带两款完整应用或被动监测所有活动。
- 第 41–55 秒和网页「长期陪伴」是愿景。没有已验证的按天数自动学习承诺。
- 标题嵌入 Noto Sans SC 900 字形子集，许可见 `site/OFL.txt`。浅色和深色偏好由浏览器在本地保存。
- 在线站点无需访问 Aidy 服务、聊天、凭据或个人目录。请勿上传项目根目录。

## 维护与验证

在仓库根目录执行。制作环境为 Windows、Node.js 24、Playwright Core 1.59.1、Chrome、FFmpeg、Python 3.13、NumPy、SciPy、Inter 和微软雅黑。仅修改网页无需重新渲染影片。工作文件写入 `tmp/aidy-film/`。

```powershell
node showcase/studio/icon.cjs
node showcase/studio/fixtures.cjs
python showcase/studio/score.py
node showcase/studio/render.cjs --sample
node showcase/studio/render.cjs
node showcase/studio/twilight.cjs
node showcase/studio/preview.cjs
node showcase/studio/verify.cjs
python showcase/studio/package_site.py
```

`fixtures.cjs` 在独立目录中模拟次日 00:29 和 00:30，验证日报和日记文件。渲染使用 Chrome 截图适配器，未运行个人桌面进程。正式影片为 1920 × 1080，30 fps，60 秒。分镜在 `studio/film.js`，音乐在 `studio/score.py`。网页检查支持传入完整 HTTP 网址，覆盖手机与桌面宽度、三种模拟时长、两条回复路径、视频播放和跳转、键盘关闭、回顾切换与大图查看。
