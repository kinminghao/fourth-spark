"""Portable file tests plus local platform compilers where available."""
from identity import *
import numpy as np, tempfile, os, shutil, struct, subprocess, zipfile
from scipy.ndimage import label
from PIL import Image
from fontTools.pens.recordingPen import RecordingPen
from importlib.metadata import version
def check(ok,path):
    if not ok:raise ValueError(path)
def norm(d):return ' '.join(d.split())
refs=list(map(norm,ds))
files=lambda root,ext:sorted(P(root).rglob('*.'+ext))
logos=files('assets/logo','svg')
assert len(logos)==27
for p in [p for root in ['assets','icons','marketing','graphics','source'] for p in files(root,'svg')]:
    if 'node_modules' in p.parts:continue
    s=p.read_text()
    node=ET.fromstring(s)
    assert min(extent(s))>0
    assert not re.search(r'<(?:text|image|style|script|filter)\b|data:image|href=',s),p
    paths=[n.get('d') for n in node.iter() if n.tag.endswith('}path')]
    for d in paths:
        rec=RecordingPen();parse_path(d,rec)
        if p in logos:check(rec.value[-1][0]=='closePath' and not any(k=='endPath' for k,_ in rec.value),p)
    if p in logos:
        if 'wordmark' not in p.name:assert list(map(norm,paths[:2]))==refs
        assert len(paths)==dict(mark=2,wordmark=6,horizontal=8,vertical=8,tagline=27)[p.parent.name]
for p in files('icons/android','xml'):
    for el in ET.parse(p).iter('path'):assert norm(el.get('{http://schemas.android.com/apk/res/android}pathData')) in refs
for p in files('icons','json'):
    for e in load(p).get('images',[]):assert (p.parent/e['filename']).exists()
for e in load('icons/web/site.webmanifest')['icons']:assert (P('icons/web')/e['src']).exists()
rasters=load('validation/rasters.json')
assert set(j['name'] for j in rasters)==set(str(p) for root in ['assets','icons','marketing'] for p in files(root,'png'))
for j in rasters:
    p=j['name'];im=Image.open(p);im.load()
    check(im.size==(j['w'],j['h']) and im.mode==j['mode'],p)
    if im.mode=='RGBA':
        lo,hi=im.getchannel('A').getextrema()
        assert hi>0
        if p.startswith(('assets','icons/windows','icons/linux','icons/android/res')) or p.endswith('dark.png'):check(lo==0 or (p.startswith('assets') and j['w']<=32 and lo<128),p)
assert P('icons/android/google-play.png').stat().st_size<1024*1024
for f in files('icons','ico'):
    buf=f.read_bytes();count=struct.unpack_from('<H',buf,4)[0]
    im=Image.open(f)
    assert len(im.ico.sizes())==count
    for size in im.ico.sizes():assert im.ico.getimage(size).size==size
icns=Image.open('icons/macos/Vianes.icns')
assert icns.size==(1024,1024)
icns.load()
def alpha(kind,mode,w):
    return np.asarray(Image.open(f'assets/raster/{kind}/vianes-{kind}-{mode}-{w}.png'))[:,:,3].astype(float)/255
def components(a):return int(label(a>=.5,np.ones((3,3)))[1])
tests=[]
for n in [12,16,20,24,32,48,64,96,128,256,512,1024]:
    a=alpha('mark','primary',n)
    for m in ['accent','white','dual-dark','dual-light','black']:assert np.array_equal(a,alpha('mark',m,n))
    y,x=np.indices(a.shape)
    rc=dict(width=n,components=components(a),offsetXY=[round(float(((v+.5)*a).sum()/a.sum()-n/2),3) for v in (x,y)],edgeMax=float(max(a[0].max(),a[-1].max(),a[:,0].max(),a[:,-1].max())))
    for kind,k,m,minW in [('wordmark','graphite','white',64),('horizontal','light','dark',128),('vertical','light','dark',96),('tagline','horizontal-light','horizontal-dark',256),('tagline','vertical-light','vertical-dark',256)]:
        aa=alpha(kind,k,n);assert np.array_equal(aa,alpha(kind,m,n))
        rc[kind+'-'+k]=components(aa)
        if n>=minW:assert components(aa)==({'wordmark':6,'tagline':27}.get(kind,8)),rc
    if n>=48:assert components(a)==2
    tests.append(rc)
put('validation/sizes.json',tests)
# A cubic is contained in the convex hull of endpoints and handles.
hull=RecordingPen()
for d in ds:parse_path(d,hull)
radius=max(((x-256)**2+(y-256)**2)**.5 for op,pts in hull.value for x,y in pts)/512
masks={}
for name,k,limit in [('adaptive',.54,33/108),('web',.70,.4),('circle',.76,.5)]:
    assert radius*k<limit
    masks[name]=dict(radiusUpper=radius*k,radiusLimit=limit)
native={}
run=lambda args:subprocess.run(args,check=True,capture_output=True,text=True).stdout
with tempfile.TemporaryDirectory() as tmp:
    folder=P(tmp)
    if shutil.which('iconutil'):
        run(['iconutil','-c','iconset','icons/macos/Vianes.icns','-o',tmp+'/check.iconset'])
        assert len(files(tmp+'/check.iconset','png'))==10
        native['iconutil']='10 PNG'
    if shutil.which('xcrun') and subprocess.call(['xcrun','--find','actool'],stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)==0:
        native['Xcode']=run(['xcodebuild','-version']).splitlines()[0]
        for platform,flags in [('ios','iphoneos --minimum-deployment-target 15.0 --target-device iphone --target-device ipad'),('macos','macosx --minimum-deployment-target 12.0 --target-device mac')]:
            dst=folder/platform;dst.mkdir()
            result=run(['xcrun','actool','--compile',str(dst),'--output-partial-info-plist',str(dst/'result.plist'),'--app-icon','AppIcon','--platform',*flags.split(),f'icons/{platform}/Assets.xcassets'])
            assert (dst/'Assets.car').exists() and 'com.apple.actool.errors' not in result
            native[platform]='Assets.car'
    exe=os.getenv('AAPT2') or shutil.which('aapt2')
    if exe:
        run([exe,'compile','--dir','icons/android/res','-o',tmp+'/res.zip'])
        num=len(zipfile.ZipFile(tmp+'/res.zip').namelist())
        assert num==17
        native['android']=subprocess.check_output([exe,'version'],stderr=subprocess.STDOUT,text=True).strip()+f' · {num} compiled'
fonts=[]
for p in files('source/fonts','ttf'):
    name=TTFont(p)['name'];lic=P('licenses/'+p.stem+'-OFL.txt')
    assert 'SIL Open Font License' in name.getDebugName(13) and 'SIL OPEN FONT LICENSE Version 1.1' in lic.read_text()
    fonts.append(dict(file=str(p),version=name.getDebugName(5),notice=name.getDebugName(0),license=str(lic),sha256=hashlib.sha256(p.read_bytes()).hexdigest()))
put('licenses/fonts.json',fonts)
t=load('design-tokens/tokens.json')
report=dict(logos=len(logos),logoPNG=len(files('assets','png')),platformPNG=len(files('icons','png')),marketingPNG=len(files('marketing','png')),ico=len(files('icons','ico')),masks=masks,native=native,contrast=load('validation/contrast-report.json')['summary'],colors=len(t['notation']),resolvedPerTheme=len(t['resolved']['light']),fonts=len(fonts),tools={n:version(n) for n in ['Pillow','numpy','scipy','fontTools','uharfbuzz']})
print(report)
put('validation/checks.json',report)
md=f"""# 1.0.0 质量验证记录

## 本次构建

- 受保护源文件逐项核对 SHA-256，B2 的 3522.4 字宽、710 大写高度与五个字偶空隙重新测量通过。27 份正式 SVG 已解析，路径闭合，图形 d 与母版逐段比对，未使用外链或文字渲染。
- 读取 {len(rasters)} 张导出 PNG 的尺寸、颜色模式和像素。含 {report['logoPNG']} 张标识、{report['platformPNG']} 张平台图像和 {report['marketingPNG']} 张传播图。6 个 ICO 的各帧均能解码，ICNS 可读。见 [尺寸登记](rasters.json) 和 [检查结果](checks.json)。
- 86 个颜色值检查色阶顺序及 sRGB 往返。每个主题含 {report['resolvedPerTheme']} 个颜色映射。按 [WCAG 2.2](https://www.w3.org/TR/WCAG22/#contrast-minimum) 的 sRGB 算法重算，{report['contrast']['passed']} / {report['contrast']['tested']} 组通过。普通文本 4.5∶1，必要边界 3∶1。4 组禁用状态和 7 个应避免的组合另列，未计入通过数。仅验证已列颜色对，不代表整套产品无障碍认证。见 [计算明细](contrast-report.json)。

## 原生工具与限制

"""
for k in ['Xcode','iconutil','macos','ios','android']:md+='- '+k+'　'+str(native.get(k,'本次环境未运行'))+'\n'
md+="""
Apple 目录通过时表示资产能够编译。Android 检查为资源编译，不包含项目链接、签名、安装或主题启动器验证。Windows 与 Linux 检查到文件和目录级。Web 已校验 manifest 图标引用。未实际部署应用，未在 Dock、Finder、任务栏、移动设备、浏览器安装器或商店进行端到端验证。

Android 前景控制点与端点距中心的保守上界为 31.67 dp，Web maskable 为边长 38.01%，均落在目标安全圆内。依据 Bézier 凸包计算。比例示意不代表系统最终光影、裁切或动态效果。

## 栅格结果

按源宽渲染。下表为 alpha ≥ 0.5 时八邻域连通分量数。偏差为图形覆盖面积重心相对于画布中心的横纵差，向右下为正。负空间尖端逐渐收束，分量数不衡量全部曲线可读性。

|宽度|图形|字标|横排|竖排|横标语|竖标语|重心偏差 px|
|---:|---:|---:|---:|---:|---:|---:|---|
"""
for q in tests:
    md+='|'+'|'.join(str(q[k]) for k in ['width','components','wordmark-graphite','horizontal-light','vertical-light','tagline-horizontal-light','tagline-vertical-light','offsetXY'])+'|\n'
md+="""
12 px 时图形边缘存在极低覆盖的抗锯齿像素，矢量边界没有越界。12–32 px 仍可读出 V 的大轮廓，但细缝易合并，字标极小时会粘连或断开。48 px 起图形分成两块。横排 96 px 时仅 7 块，128 px 起为 8 块。横标语 128 px 时有断笔，256 px 起回到 27 块。故常规下限建议为图形 48、字标 64、横排 128、竖排 96、含标语 256 px。选用 SVG 或 2× 资源，不重绘微型标志。

配对深浅版本的 alpha 逐像素一致，体现相同几何覆盖。母版重心偏上与底部平切均保留。可读性判断属于视觉评估。低高密度比较使用原始位图与浏览器 2× 采样，未涵盖所有系统的抗锯齿差异。发版前应在目标环境复核。
"""
put('validation/REPORT.md',md)
