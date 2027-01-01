from identity import *
from PIL import Image
import subprocess,sys,struct,shutil,tempfile
jobs=[]
def png(name,source,w,h=None,mode='RGBA'):
    jobs.append(dict(name=str(name),source=str(source),w=w,h=h or w,mode=mode))
def flush():
    subprocess.run(['node','scripts/render.mjs'],input=json.dumps(jobs).encode(),check=True)
    for j in jobs:
        if j['mode']!='RGBA':
            im=Image.open(j['name'])
            assert im.getchannel('A').getextrema()==(255,255)
            im.convert(j['mode']).save(j['name'])
    put('validation/rasters.json',[{k:v for k,v in j.items() if k!='source'} for j in jobs])
sizes=[12,16,20,24,32,48,64,96,128,256,512,1024]
for p in sorted(P('assets/logo').glob('*/*.svg')):
    w,h=extent(p.read_text())
    for n in sizes:png(f'assets/raster/{p.parent.name}/{p.stem}-{n}.png',p,n,round(h/w*n))
def rect(col,w=512,h=512,r=0):return f'<rect width="{w}" height="{h}" rx="{r}" fill="{col}"/>'
def tile(k=.76,mode='white',bg=orange,r=0):
    return svg(512,512,(rect(bg,r=r) if bg else '')+group(mark(mode),(1-k)*256,(1-k)*256,k))
app=tile();desk=tile(r=96);night=tile(.76,'accent',ink);mask=tile(.70)
for name,s in [('base',app),('dark',night),('desktop',desk),('maskable',mask),('android-foreground',tile(.54,'white',None))]:
    put('source/geometry/icon-'+name+'.svg',s)
def catalog(platform):
    root='icons/'+platform+'/Assets.xcassets/'
    put(root+'Contents.json',{'info':{'version':1,'author':'xcode'}})
    return root+'AppIcon.appiconset/'
mac=catalog('macos');ios=catalog('ios')
entries=[]
for n in [16,32,128,256,512]:
    for mult in [1,2]:
        name=f'icon_{n}x{n}'+('@2x' if mult==2 else '')+'.png'
        png(mac+name,app,n*mult,mode='RGB')
        entries.append(dict(filename=name,size=f'{n}x{n}',scale=f'{mult}x',idiom='mac'))
def contents(root,entries):put(root+'Contents.json',dict(images=entries,info=dict(version=1,author='xcode')))
contents(mac,entries)
entries=[]
for mode,src,color in [('any',app,'RGB'),('dark',tile(.76,'accent',None),'RGBA'),('tinted',tile(.76,'white',black),'L')]:
    name=mode+'.png';png(ios+name,src,1024,mode=color)
    e=dict(filename=name,platform='ios',idiom='universal',size='1024x1024')
    if mode!='any':e['appearances']=[dict(appearance='luminosity',value=mode)]
    entries.append(e)
contents(ios,entries)
png('icons/ios/app-store.png',app,1024,mode='RGB')
win='icons/windows/'
winSizes=[16,20,24,30,32,36,40,48,60,64,72,80,96,256]
for n in winSizes+[128,512,1024]:
    png(win+f'png/vianes-{n}.png',desk,n)
    if n in winSizes:
        for suffix,src in [('',desk),('_altform-unplated',tile(.84,'accent',None)),('_altform-lightunplated',tile(.84,'primary',None))]:
            png(win+f'Assets/AppList.targetsize-{n}{suffix}.png',src,n)
for pct in [100,125,150,200,400]:
    for label,n in [('AppList',44),('Square150x150Logo',150),('StoreLogo',50)]:
        png(win+f'Assets/{label}.scale-{pct}.png',desk,round(n*pct/100))
linux='icons/linux/share/'
hi=linux+'icons/hicolor/'
put(hi+'scalable/apps/vianes.svg',desk)
put(hi+'symbolic/apps/vianes-symbolic.svg',svg(512,512,mark('black')))
for n in [16,22,24,32,36,48,64,72,96,128,192,256,512,1024]:png(hi+f'{n}x{n}/apps/vianes.png',desk,n)
put(linux+'applications/vianes.desktop','[Desktop Entry]\nType=Application\nName=Vianes\nIcon=vianes\nExec=vianes\nTerminal=false\nCategories=Development;')
for p in ['windows','linux']:
    for mode in ['black','white']:
        for n in [16,20,22,24,32,40,48,64,96,128,256]:
            png(f'icons/{p}/tray/{mode}-{n}.png',svg(512,512,mark(mode)),n)
android='icons/android/res/'
ns='xmlns:android="http://schemas.android.com/apk/res/android"'
for label,col in [('foreground',white),('monochrome',black)]:
    paths=''.join(f'<path android:fillColor="{col}" android:pathData="{d}"/>\n' for d in ds)
    put(android+f'drawable/vianes_{label}.xml',f'<vector {ns} android:width="108dp" android:height="108dp" android:viewportWidth="512" android:viewportHeight="512">\n<group android:pivotX="256" android:pivotY="256" android:scaleX="0.54" android:scaleY="0.54">\n{paths}</group></vector>')
put(android+'values/colors.xml',f'<resources><color name="vianes_background">{orange}</color></resources>')
for level in [26,33]:
    mono='<monochrome android:drawable="@drawable/vianes_monochrome"/>' if level==33 else ''
    xml=f'<adaptive-icon {ns}>\n<background android:drawable="@color/vianes_background"/>\n<foreground android:drawable="@drawable/vianes_foreground"/>\n{mono}\n</adaptive-icon>'
    for icon in ['ic_launcher','ic_launcher_round']:put(android+f'mipmap-anydpi-v{level}/{icon}.xml',xml)
for density,n in zip(['mdpi','hdpi','xhdpi','xxhdpi','xxxhdpi'],[48,72,96,144,192]):
    for label,r in [('',96),('_round',256)]:png(android+f'mipmap-{density}/ic_launcher{label}.png',tile(.76,'white',orange,r),n)
png('icons/android/google-play.png',app,512)
web='icons/web/';put(web+'favicon.svg',desk)
for n in [16,32,48]:png(web+f'favicon-{n}.png',desk,n)
png(web+'apple-touch-icon.png',app,180,mode='RGB')
pwa=[]
for n in [192,512]:
    for label,src in [('any',desk),('maskable',mask)]:
        name=f'vianes-{label}-{n}.png'
        png(web+name,src,n)
        pwa.append(dict(src=name,sizes=f'{n}x{n}',type='image/png',purpose=label))
put(web+'site.webmanifest',dict(name='Vianes',short_name='Vianes',start_url='/',display='standalone',theme_color=orange,background_color=white,icons=pwa))
put(web+'head.html','<link rel="icon" href="/favicon.ico" sizes="any">\n<link rel="icon" href="/favicon.svg" type="image/svg+xml">\n<link rel="apple-touch-icon" href="/apple-touch-icon.png">\n<link rel="manifest" href="/site.webmanifest">')
def ico(file,pattern,sizes):
    head=struct.pack('<HHH',0,1,len(sizes));data=b''
    for n in sizes:
        blob=P(pattern.format(n)).read_bytes()
        head+=struct.pack('<BBBBHHII',n%256,n%256,0,0,1,32,len(blob),6+16*len(sizes)+len(data))
        data+=blob
    put(file,head+data)
def bundle():
    ico(web+'favicon.ico',web+'favicon-{}.png',[16,32,48])
    for name in ['vianes','installer','taskbar']:ico(win+name+'.ico',win+'png/vianes-{}.png',sorted(winSizes+[128]))
    for col in ['black','white']:ico(win+'tray/'+col+'.ico',win+'tray/'+col+'-{}.png',[16,20,24,32,40,48,64,96,128,256])
    out='icons/macos/Vianes.icns'
    if shutil.which('iconutil'):
        with tempfile.TemporaryDirectory() as tmp:
            folder=P(tmp)/'Vianes.iconset';folder.mkdir()
            for f in P(mac).glob('*.png'):shutil.copy(f,folder)
            subprocess.run(['iconutil','-c','icns',str(folder),'-o',out],check=True)
    else:
        data=b''
        for key,e in zip('icp4 ic11 icp5 ic12 ic07 ic13 ic08 ic14 ic09 ic10'.split(),load(mac+'Contents.json')['images']):
            blob=P(mac+e['filename']).read_bytes()
            data+=struct.pack('>4sI',key.encode(),len(blob)+8)+blob
        put(out,struct.pack('>4sI',b'icns',8+len(data))+data)
def asset(kind,mode):return P(f'assets/logo/{kind}/vianes-{kind}-{mode}.svg').read_text()
# Two open segments of the original inside edge. No auxiliary path enters the master.
sweep=re.sub(r'\s+',' ',ds[1])
arc='M 400.733 246.133 C 350.667 297.227 289.447 331.52 227.333 331.647'
arc2='M 386.147 236.353 C 356.553 266.153 294.453 320.12 227.333 331.647'
assert 'C 289.447 331.52 350.667 297.227 400.733 246.133' in sweep and arc2[arc2.index('C '):] in sweep
def tracks(col,count=9,opacity=.4):
    return ''.join(f'<path d="{arc}" transform="translate({-227.333+i*1.55} {-331.647+i*1.9})" fill="none" stroke="{col}" opacity="{opacity}" stroke-width=".32"/>' for i in range(count))
put('graphics/trajectories/converge.svg',svg(192,112,group(tracks(orange,11,1),1,89)))
put('graphics/trajectories/arc.svg',svg(180,92,group(f'<path d="{arc}" stroke="{orange}" stroke-width=".6" fill="none"/>',-225,-243)))
put('graphics/patterns/surface.svg',svg(180,92,group(f'<path d="{arc2} Q 336 302 400.733 246.133 C 350.667 297.227 289.447 331.52 227.333 331.647Z" fill="{orange}"/>',-225,-243)))
put('graphics/patterns/fine.svg',svg(200,120,group(tracks(ink,16,.14),1,88)))
def background(w,h,mode):
    bg,fg={'light':(white,orange),'dark':(ink,accent),'brand':(orange,white)}[mode]
    return rect(bg,w,h)+group(tracks(fg,13,.32 if mode!='light' else .22),w*.50,h*.95,w*.0041)+group(tracks(fg,7,.19),-w*.15,h*.32,w*.0032)
for mode in ['dark','light','brand']:put('graphics/backgrounds/'+mode+'.svg',svg(1600,800,background(1600,800,mode)))
def banner(path,w,h,mode,ratio):
    art=asset('tagline','horizontal-'+('light' if mode=='light' else 'dark'))
    if mode=='brand':art=art.replace(accent,white)
    a,bh=extent(art);width=w*ratio
    s=svg(w,h,background(w,h,mode)+placed(art,(w-width)/2,(h-width*bh/a)/2,width))
    p=put('marketing/'+path+'.svg',s);png(p.with_suffix('.png'),p,w,h,mode='RGB')
for mode in ['light','dark']:
    banner('github/readme-'+mode,1600,440,mode,.48)
    for position in ['header','footer']:put('marketing/website/'+position+'-'+mode+'.svg',asset('horizontal',mode))
    put('marketing/website/tagline-'+mode+'.svg',asset('tagline','horizontal-'+mode))
banner('github/social-preview',1280,640,'dark',.58)
banner('website/open-graph',1200,630,'light',.61)
banner('website/social-share',1200,675,'dark',.58)
banner('social/banner',1500,500,'brand',.52)
banner('app-stores/google-play/feature',1024,500,'dark',.58)
for name,n in [('github/organization',1024),('social/avatar',1024),('social/discord',512),('social/product-hunt',240),('app-stores/ios/icon',1024),('app-stores/macos/icon',1024),('app-stores/microsoft/icon',300),('app-stores/google-play/icon',512)]:
    png('marketing/'+name+'.png',app,n,mode='RGB' if name.startswith('app-stores/') and 'google' not in name else 'RGBA')
frames=[]
for platform,name,w,h in [('macos','mac',2880,1800),('ios','iphone',1320,2868),('ios','ipad',2064,2752),('microsoft','desktop',1920,1080),('google-play','phone',1080,1920)]:
    portrait=h>w;aw=w*(.66 if portrait else .32)
    art=asset('tagline','horizontal-dark')
    y=h*(.068 if portrait else .055)
    top=round(2*y+aw*extent(art)[1]/extent(art)[0])
    slot=[round(w*.065),top,round(w*.87),round(h-top-y)]
    x,y1s,sw,sh=slot
    s=svg(w,h,background(w,h,'dark')+placed(art,(w-aw)/2,y,aw)+f'<rect id="screenshot-slot" x="{x}" y="{y1s}" width="{sw}" height="{sh}" rx="8" fill="#212328" stroke="#555861" stroke-width="2" stroke-dasharray="10 10"/>')
    p=put(f'marketing/app-stores/{platform}/{name}-template.svg',s)
    frames.append(dict(file=str(p),slot=slot))
put('marketing/app-stores/slots.json',frames)
put('marketing/github/embed.md','''<!-- 将 marketing/github 下的两个文件复制到仓库的 .github/brand/ -->
<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/brand/readme-dark.svg">
  <img width="100%" src=".github/brand/readme-light.svg" alt="Vianes — Where paths converge.">
</picture>''')

flush()
bundle()
