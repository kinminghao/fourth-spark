from identity import *
from html import escape
t=load('design-tokens/tokens.json')
r=load('validation/checks.json')
sizes=load('validation/sizes.json')
pages=[];boards={}
def img(p,w,extra=''):return f'<img src="../{p}" width="{w}" style="{extra}" alt="">'
def logo(kind,m,w,style=''):return img(f'assets/logo/{kind}/vianes-{kind}-{m}.svg',w,style)
def horizontal(w,mode='light'):return logo('horizontal',mode,w)
def iconic(w,mode='primary',style=''):return logo('mark',mode,w,style)
def grid(*cells,n=2,style=''):return f'<div class="grid" style="--cols:{n};{style}">'+''.join(cells)+'</div>'
def box(title,content,h,cl='',extra=''):return f'<div class="block {cl}" style="height:{h}px;{extra}"><div class="cap">{title}</div>{content}</div>'
def note(head,s):return '<div class="memo"><strong>'+head+'</strong>'+s+'</div>'
def text(s):return '<div class="story">'+s+'</div>'
def table(rows):return '<table class="table">'+''.join('<tr>'+''.join(f'<{k}>{v}</{k}>' for v in row)+'</tr>' for i,row in enumerate(rows) for k in ['td' if i else 'th'])+'</table>'
def page(title,cn,content,board=0):
    number=len(pages)+1
    if board:boards[board]=dict(page=number,file='board-0'+str(board)+'-'+title.lower().replace(' & ','-').replace(' ','-')+'.png',title=title)
    label=f'BOARD  0{board}' if board else 'GUIDELINES'
    pages.append(f'''<section class="page"><div class="mast">{horizontal(125)}<span class="micro">VIANES　/　{label}　　1.0</span></div><h2>{title}<span>{cn}</span></h2><div class="folio">{content}</div><div class="colophon"><span>VIANES　 /　 BRAND GUIDELINES　　 V1.0</span><span>{number:02}　/　@TOTAL</span></div></section>''')
pages.append(f'''<section class="page night"><img class="full" src="../graphics/backgrounds/dark.svg" style="object-fit:cover" alt=""><div class="mast">{horizontal(170,'dark')}<span class="cap">BRAND ASSETS　 /　 1.0.0</span></div><div style="position:absolute;left:58px;top:274px"><div class="covertext">Brand<br>Guidelines</div><div style="font-size:23px;margin-top:26px;color:#FFAD69">品牌使用规范　 V1.0</div></div><div style="position:absolute;right:102px;top:171px">{iconic(435,'accent')}</div><div style="position:absolute;bottom:58px;font:400 21px Mono">Where paths converge.</div></section>''')
page('Brand Identity','品牌识别',
grid(box('01  /  C3 REFINED',iconic(208),232,'ivory'),box('02  /  B2  ·  GEIST 600',logo('wordmark','graphite',334),232),style='grid-template-columns: .78fr 1.22fr')+
grid('<div>'+box('03  /  HORIZONTAL',horizontal(320,'dark'),124,'night','padding-top:40px')+box('04  /  WITH TAGLINE',logo('tagline','horizontal-light',308),148,'','margin-top:12px;padding-top:37px')+'</div>',box('05  /  VERTICAL',logo('vertical','light',232),284),style='margin-top:12px;grid-template-columns:1.22fr .78fr')+
text('Via 是路径，Nexus 是交汇。Vianes 让人、智能体与设备围绕同一研发目标协作。曲线保留各自的走向，底部平切让两条轨迹落在稳定的 V 形轮廓里。人掌握方向与最终决策。'),1)
page('Construction','图形与字标',
grid(box('C3  /  512 × 512',f'<div style="border:1px solid #dddfe4;position:relative">{iconic(254,"black")}<div style="position:absolute;inset:18.518% 5.371% 14.294% 5.827%;border:1px dashed #c34718"></div></div>',330),
box('B2  /  H = 710',f'<div style="border-block:1px solid #c34718;height:82px;display:flex;align-items:center">{logo("wordmark","black",409)}</div><div class="spec">VI　62.2　 IA　71.2　 AN　63　 NE　132.2　 ES　87</div>',330),style='grid-template-columns:.85fr 1.15fr')+
grid(note('图形　Dynamic Convergence','坐标范围 x 29.833–482.500、y 94.813–438.813。可见宽高为 452.667 × 344，宽高比 1.316。两条闭合路径之间直接透出背景，保留右侧渐收的开口。'),note('字标　Geist 600','全大写，字距 −0.012 em，保留原生字偶距与 B2 的 IA −0.006 em、ES −0.003 em。上图数字为相邻墨迹的横向间距，单位为 1/1000 em。S 上下各超出 16 单位。'))+
text('正式字标用 VIANES，正文和产品名称用 Vianes，文件、包与技术标识用 vianes。标语为 Where paths converge.，中文释义为「让不同的轨迹在此交汇」。'))
page('Lockups & Space','组合、留白与最小尺寸',
grid(box('HORIZONTAL  /  6.955 H',f'<div class="rule">{horizontal(421)}</div>',266),box('VERTICAL  /  4.961 H',f'<div class="rule">{logo("vertical","light",195)}</div>',266),style='grid-template-columns:1.2fr 1fr')+
text('以 E 的大写高度 H 为单位，从可见轮廓量起。横排图高 1.283 H，间距 0.305 H，图形中心比字标中心低 0.040 H。竖排图高 2.177 H，间距 0.483 H，左右居中。组合及字标四周至少留 0.5 H，独立图形留可见高度的 1/4。')+
table([['按输出宽度','图形','字标','横排','竖排','含标语'],['常规最小值','48 px','64 px','128 px','96 px','256 px'],['适用位置','独立识别','紧凑署名','导航栏','封面','传播横幅']])+
text('标语使用 Inter 450，字号为字标的 29%，与字标墨迹间隔 0.33 H。横排左对齐字标，竖排居中。最小值按 1× 像素验证，高密度屏保持布局尺寸并选择相应倍率资源。'))
def contrast(f,bg):
    def lum(h):
        c=[int(h[i:i+2],16)/255 for i in [1,3,5]]
        return sum(w*(s/12.92 if s<=.04045 else ((s+.055)/1.055)**2.4) for w,s in zip([.2126,.7152,.0722],c))
    a,b=sorted([lum(f),lum(bg)])
    return (b+.05)/(a+.05)
def fg(c):return white if contrast(c,white)>4.5 else black
def swatches():
    rows=''
    for name,ramp in t['primitives']['color'].items():
        rows+=f'<div class="tone"><b>{name}</b>'
        for n,node in ramp.items():
            c=node['$value'];rows+=f'<div style="background:{c};color:{fg(c)};border:1px solid #00000008">{n}<br>{c}</div>'
        rows+='</div>'
    return rows
def sample(theme):
    return f'<div class="sample" data-theme="{theme}"><div class="row">{horizontal(127,theme)}<b>{theme.title()}</b></div>'+states(theme)+'</div>'
def states(theme):
    return '<div class="statuses" data-theme="'+theme+'">'+''.join(f'<span style="background:var(--status-{k}-background);color:var(--status-{k}-foreground);border-color:var(--status-{k}-border)">{label}</span>' for k,label in zip('success warning error info running'.split(),['✓ Success','△ Warning','× Error','ⓘ Info','▷ Running']))+'</div>'
page('Color & Typography','完整色阶与字体系统',swatches()+grid(sample('light'),sample('dark'),style='margin-top:10px')+'''<div class="specimen"><div><em>GEIST　600 / BRAND</em>'''+logo('wordmark','graphite',120)+'''</div><div><em>INTER / UI</em>Workspace　Aa</div><div><em>GEIST MONO / CODE</em><span style="font-family:Mono">git status</span></div><div><em>SYSTEM / CJK</em>多智能体协作</div></div>''',2)
def roleTable():
    rows=[['状态','浅色前景 / 底色','对比度','深色前景 / 底色','对比度']]
    for k in ['success','warning','error','info','running']:
        row=[k.title()]
        for theme in ['light','dark']:
            a,c=[t['resolved'][theme]['status.'+k+'.'+v] for v in ['foreground','background']]
            row.extend([f'<code>{a} / {c}</code>',f'{contrast(a,c):.2f} ∶ 1'])
        rows.append(row)
    return table(rows)
page('Color in Use','主题与功能状态',
'<div class="tiles">'+''.join(f'<div style="background:{c};color:{fg(c)};border:1px solid #0000000d">{label}<code>{c}</code></div>' for label,c in zip(['Ember Orange','Accent','Graphite','Warm Light','White'],[orange,accent,ink,warm,white]))+'</div>'+
text('白底用余烬橙图形和石墨字标，石墨底用强调橙和白色字标。暖浅色用于选中底。按钮与选中态取交互语义，任务状态使用下列独立色对，并配图标和文字。')+roleTable()+
text(f'白字与余烬橙的对比度为 {contrast(white,orange):.2f}∶1，白字与强调橙仅 {contrast(white,accent):.2f}∶1。深色主题的强调橙按钮用近黑字。共核验 {r["contrast"]["tested"]} 组前景与背景，普通文本门槛 4.5∶1，必要边界 3∶1。禁用项与反例另列。'))
page('Logo Treatments','背景选择与使用禁例',
grid(*[box(label,iconic(108,k),154,cl) for label,k,cl in [('PRIMARY','primary',''),('ACCENT','accent','night'),('BLACK','black',''),('WHITE','white','night'),('DUAL LIGHT','dual-light',''),('DUAL DARK','dual-dark','night'),('GRADIENT','gradient','ivory'),('REVERSE','white','')]],n=4).replace('height:154px;"><div class="cap">REVERSE','height:154px;background:#c34718;"><div class="cap" style="color:white">REVERSE')+
text('界面首选单色。双色只沿两块原始实体分色。渐变从 #9F3817 到 #E55F0D，限宣传场景。照片或纹理上先布置纯色承载区。以下为禁止用法示意。')+
grid(box('×　横向拉伸',iconic(97,'primary','transform:scaleX(1.5)'),158),box('×　倾斜旋转',iconic(97,'primary','transform:rotate(-22deg)'),158),box('×　对比不足',iconic(97,'accent'),158,'ivory'),box('×　叠加阴影',iconic(97,'primary','filter:drop-shadow(5px 6px 3px #3337)'),158),n=4))
mac='icons/macos/Assets.xcassets/AppIcon.appiconset/'
ios='icons/ios/Assets.xcassets/AppIcon.appiconset/'
def row(*items):return '<div class="plat">'+''.join(items)+'</div>'
def plate(p,n,rr):return img(p,n,'border-radius:'+str(rr)+'%')
def pixels(sizes):return '<div class="pxtest">'+''.join(f'<div>'+img(f'assets/raster/mark/vianes-mark-primary-{n}.png',n)+str(n)+'</div>' for n in sizes)+'</div>'
page('Platform Icons','客户端图标与像素样张',
grid(box('macOS  /  Dock 64 · Finder 32 / 16',row(*[plate(mac+f'icon_{n}x{n}.png',n,22) for n in [64,32,16]]).replace('64x64.png','32x32@2x.png'),158),box('Windows  /  App · Taskbar · Tray',row(*[img('icons/windows/'+f,n) for f,n in [('png/vianes-64.png',64),('png/vianes-32.png',32),('tray/black-20.png',20)]]),158),box('Linux  /  hicolor',row(*[img(f'icons/linux/share/icons/hicolor/{n}x{n}/apps/vianes.png',n) for n in [64,32,16]]),158),n=3)+
grid(box('iOS · iPadOS  /  Any · Dark · Tinted',row(*[img(ios+m+'.png',68,'border-radius:23%;background:#17181c') for m in ['any','dark','tinted']]),158),box('Android  /  Adaptive · Legacy',row(*[f'<div style="width:74px;height:74px;display:grid;place-content:center;overflow:hidden;background:{orange};border-radius:{rr}%">'+img('source/geometry/icon-android-foreground.svg',111)+'</div>' for rr in [50,22]],img('icons/android/res/mipmap-xhdpi/ic_launcher.png',58)),158),box('Web  /  Maskable · PWA · Favicon',row(plate('icons/web/vianes-maskable-192.png',74,50),img('icons/web/vianes-any-192.png',58),img('icons/web/favicon-16.png',16)),158),n=3,style='margin-top:12px')+
'<div style="padding:14px 26px;background:#fafafb;margin-top:12px">'+pixels([12,16,20,24,32,48,64,96,128])+'</div>'+text('上方为系统容器比例示意。下方每个源像素占 1 CSS px，查看 2× 评审图时请缩至 50%。12–32 px 细缝可能闭合，仅用于紧凑入口。48 px 起可稳定分辨两块实体。'),3)
page('Platform Delivery','系统接入边界',
table([['平台','首选入口','接入要求'],['macOS','Assets.xcassets 或 Vianes.icns','16–512 pt，分别 1× / 2×。不预烘系统圆角。'],['Windows','vianes.ico / Assets','多帧 ICO、targetsize 与 scale 分开，托盘按底色切换。'],['Linux','share/icons/hicolor','同时安装 desktop 文件，确保 vianes 命令可执行。'],['iOS / iPadOS','Assets.xcassets','通用 1024，浅色不透明、深色透明、着色灰度。'],['Android','res/mipmap-anydpi-v26','v33 增加 monochrome，旧版使用五档密度 PNG。'],['Web','site.webmanifest','从站点根引用，子目录部署要同步调整 start_url。']])+
grid(note('容器与遮罩','普通方形容器将 512 母版等比缩至 76%。Android 前景为 54%，控制点包络半径 ≤ 31.67 dp，低于 33 dp。Web maskable 为 70%，半径 ≤ 38.01%，低于 40%。'),note('检查边界','平台编译记录见 validation/checks.json。遮罩样张只反映比例。发版前在真实系统复核明暗外观、系统着色、启动器裁切与高 DPI，商店图需另行提交审核。'))+
text('托盘优先黑或白。12 px 仅作压力测试，16–32 px 避免渐变和双色。不可拓宽负空间或改动 V 的顶点。'))

def frame(label,content,h):return f'<div class="appFrame" style="height:{h}px"><div class="cap">{label}</div>{content}</div>'
page('Brand Applications','应用场景',
grid(frame('01  /  WEBSITE','<div id="web"></div>',303),frame('02  /  WORKSPACE','<div id="desktop"></div>',303),style='grid-template-columns:1.46fr 1fr')+
grid(frame('03  /  GITHUB',img('marketing/github/social-preview.png',307),223),frame('04  /  MOBILE','<div style="background:white;width:158px;height:162px;padding:17px 12px;border-radius:14px">'+horizontal(94)+'<div style="margin:18px 0;font-size:13px">Workspace</div><div style="background:#fff1e7;padding:7px;font-size:12px;color:#7f2b0a">orbit-api</div></div>',223),frame('05  /  DOCS','<div style="background:white;width:210px;padding:17px">'+horizontal(105)+'<div style="font:12px Mono;margin-top:26px">01　/　GUIDE</div><b style="font-size:21px">Getting started</b><hr style="border:1px solid #edeef1"><span style="font:12px Mono">vianes</span></div>',223),frame('06  /  STORE',img('marketing/app-stores/google-play/feature.png',254),223),n=4,style='margin-top:12px;grid-template-columns:1.44fr .82fr 1fr 1.2fr')+
text('官网与工作台沿用既有界面样张。移动与文档为排版示例。商店使用品牌宣传图，截图模板只放经过确认的真实产品画面。'),4)
page('Supporting Graphics','辅助曲线与传播',
grid(box('01  /  CONVERGENCE',img('graphics/trajectories/converge.svg',236),216),box('02  /  SURFACE',img('graphics/patterns/surface.svg',228),216),box('03  /  FINE LINES',img('graphics/patterns/fine.svg',234),216),n=3)+
text('轨迹来自 C3 右侧内缘。沿切线方向排布曲线，保持低对比度。用在页边、横幅与技术封面，避开文字和标志安全区。辅助曲线须与正式标志分开，不能独立作为品牌签名。')+
grid(img('marketing/website/open-graph.png',520),img('marketing/website/social-share.png',520),style='justify-items:center'))
def metric(v,name):return f'<div style="flex:1;border-left:1px solid #dddfe4;padding-left:18px"><div style="font:500 46px Geist;letter-spacing:-.05em">{v}</div><div class="spec">{name}</div></div>'
tree='''vianes-brand/
├─ source/          C3 · B2 · fonts
├─ assets/          logo · raster
├─ icons/           6 platforms
├─ design-tokens/   JSON · CSS · TS
├─ marketing/       web · stores · social
├─ graphics/        curves · backgrounds
├─ guidelines/      PDF · Markdown
├─ preview/         HTML · boards
├─ scripts/         build · validation
├─ validation/      metrics · reports
├─ licenses/        OFL · ISC
└─ manifest.json    SHA-256'''
page('Engineering Assets','资源索引与验收',
'<div class="row" style="padding:8px 0 26px">'+''.join(metric(*pair) for pair in [(r['logos'],'LOGO SVG'),(r['logoPNG'],'LOGO PNG'),(r['platformPNG'],'PLATFORM PNG'),(r['colors'],'COLOR STEPS'),(str(r['contrast']['passed'])+' / '+str(r['contrast']['tested']),'CONTRAST PAIRS')])+'</div>'+
grid(box('',f'<pre style="margin-left:13px" class="guidecode">{tree}</pre>',392,'night'),
'<div>'+note('01　构建　 /　make build','从源文件校验值开始，先解析三层令牌，再用 HarfBuzz 排版、FontTools 转曲、resvg 渲染图形。')+note('02　验证　 /　make validate','检查路径、字体、PNG 尺寸与透明度、ICO 帧和遮罩安全区。对比度按 WCAG 2.2 的 sRGB 公式核算。')+note('03　发布　 /　make release','生成预览、手册与清单，逐文件比对 SHA-256，最后封装 ZIP。请从 source/ 维护设计来源。')+'</div>',style='gap:34px')+
text('文件级测试不能替代设备验收。完整记录见 validation/REPORT.md，字体与第三方授权见 licenses/。'),5)
page('Integration','接入与维护',
grid(box('CSS　 /　AUTO THEME','''<pre class="guidecode">@import "./design-tokens/css/colors.css";

.panel {
  background: var(--surface-panel);
  color: var(--text-primary);
  font: var(--type-body-size) var(--type-body);
}</pre>''',265),box('TYPESCRIPT　 /　SEMANTIC API','''<pre class="guidecode">import { getColor } from
  "./design-tokens/typescript/tokens"

const running = getColor(
  "dark", "status.running.foreground"
)</pre>''',265,'night'))+
grid(note('切换主题','在文档根设置 data-theme="dark" 或 "light"。组件使用语义名。Tailwind v4 从 css/tailwind-theme.css 引入映射。字体文件从 source/fonts 自托管。'),note('字体许可','Geist 1.800、Inter 4.001、Geist Mono 1.701 采用 SIL OFL 1.1。分发字体须随附声明和许可证。中文优先系统字体，可选 Noto Sans CJK。'))+
text('产品名 Vianes 与正式字标分别维护。发布时可按需复制对应平台目录，保留原始文件名与相对引用。独立发行产品不需要安装本套资源的构建工具。'))
html='''<!DOCTYPE html><html lang="zh-CN"><meta charset="utf-8"><title>VIANES Brand Guidelines V1.0</title><link rel="stylesheet" href="../design-tokens/css/colors.css"><link rel="stylesheet" href="../source/templates/product.css"><link rel="stylesheet" href="../source/templates/manual.css"><body>'''+''.join(pages).replace('@TOTAL',str(len(pages)))+'''<script src="../source/templates/product.js"></script><script>
document.querySelector('#web').innerHTML=fit(website('light'),1880,815,589)
document.querySelector('#desktop').innerHTML=fit(bench('dark'),1240,800,393)
</script></body></html>'''
put('guidelines/manual.html',html)
put('preview/boards/index.json',boards)

frames=load('marketing/app-stores/slots.json')
for f in frames:f['art']=P(f['file']).read_text()
put('marketing/app-stores/editor.html',P('source/templates/editor.html').read_text().replace('__DATA__',json.dumps(frames)))
catalog=sorted(str(p) for root in ['assets','icons','marketing','graphics','design-tokens'] for p in P(root).rglob('*') if p.is_file() and not p.name.startswith('.'))
ramps={name:{k:[v['$value'],fg(v['$value'])] for k,v in row.items()} for name,row in t['primitives']['color'].items()}
icons=[mac+'icon_512x512.png','icons/windows/png/vianes-256.png','icons/linux/share/icons/hicolor/scalable/apps/vianes.svg',ios+'any.png',ios+'dark.png',ios+'tinted.png','icons/android/google-play.png','icons/android/res/mipmap-xxxhdpi/ic_launcher_round.png','icons/web/favicon.svg']
put('preview/catalog.js','const DATA='+json.dumps(dict(files=catalog,ramps=ramps,boards=boards,icons=icons))+';')
put('preview/index.html',P('source/templates/index.html').read_text())
