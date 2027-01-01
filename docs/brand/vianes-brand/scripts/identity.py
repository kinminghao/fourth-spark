"""Frozen C3 and B2 sources → portable path artwork. Run from package root."""
from pathlib import Path as P
import json, hashlib, re, xml.etree.ElementTree as ET
from fontTools.ttLib import TTFont
from fontTools.pens.boundsPen import BoundsPen
from fontTools.pens.svgPathPen import SVGPathPen
from fontTools.pens.transformPen import TransformPen
from fontTools.svgLib.path import parse_path
import uharfbuzz as hb

def put(p,s):
    p=P(p);p.parent.mkdir(parents=True,exist_ok=True)
    if isinstance(s,bytes):p.write_bytes(s)
    else:p.write_text((s if isinstance(s,str) else json.dumps(s,indent=2,ensure_ascii=False)).rstrip()+'\n')
    return p
def load(p):return json.loads(P(p).read_text())
def fmt(v):return str(round(v,5)).removesuffix('.0')
def group(body,x=0,y=0,k=1,fill=''):
    return f'<g transform="translate({fmt(x)} {fmt(y)}) scale({fmt(k)})"'+(f' fill="{fill}"' if fill else '')+f'>\n{body}\n</g>'
def svg(w,h,body):
    return f'<svg xmlns="http://www.w3.org/2000/svg" width="{fmt(w)}" height="{fmt(h)}" viewBox="0 0 {fmt(w)} {fmt(h)}">\n{body}\n</svg>'
def body(s):return s.split('>',1)[1].rsplit('</svg>',1)[0].strip()
def extent(s):return list(map(float,ET.fromstring(s).get('viewBox').split()[2:]))
def placed(s,x,y,w):return group(body(s),x,y,w/extent(s)[0])
def verify():
    for line in P('source/baseline.sha256').read_text().splitlines():
        sha,f=line.split()
        if hashlib.sha256(P(f).read_bytes()).hexdigest()!=sha:raise ValueError(f)
verify()
b=load('source/wordmark/b2.json')
palette=load('design-tokens/tokens.json')['resolved']['light']
orange,accent,ink,white,black,warm,g0,g1=[palette['brand.'+k] for k in 'primary accent graphite white black warmLight gradientStart gradientEnd'.split()]
ds=[p.get('d') for p in ET.parse('source/mark/vianes-c3-refined.svg').iter() if p.tag.endswith('}path')]
pen=BoundsPen(None)
for d in ds:parse_path(d,pen)
x0,y0,x1,y1=pen.bounds
mw,mh=x1-x0,y1-y0
def mark(mode):
    a,c={'primary':(orange,orange),'black':(black,black),'white':(white,white),'accent':(accent,accent),'dual-light':(ink,orange),'dual-dark':(white,accent),'gradient':('url(#ember)',)*2}[mode]
    defs=f'<defs><linearGradient id="ember" gradientUnits="userSpaceOnUse" x1="32" y1="95" x2="480" y2="360"><stop stop-color="{g0}"/><stop offset="1" stop-color="{g1}"/></linearGradient></defs>\n' if mode=='gradient' else ''
    return defs+f'<path fill="{a}" d="{ds[0]}"/>\n<path fill="{c}" d="{ds[1]}"/>'
def outline(text,family,weight,scale=1,main=False):
    file=P('source/fonts/'+family+'.ttf')
    tt=TTFont(file);loc={'wght':weight}
    if family=='Inter':loc['opsz']=14
    glyphs=tt.getGlyphSet(location=loc)
    font=hb.Font(hb.Face(file.read_bytes()));font.set_variations(loc)
    buf=hb.Buffer();buf.add_str(text);buf.guess_segment_properties()
    hb.shape(font,buf,{'kern':True,'liga':False})
    unit=tt['head'].unitsPerEm
    assert len(buf.glyph_infos)==len(text)
    x=0;bounds=BoundsPen(glyphs);paths=[];boxes=[];origins=[]
    for i,(info,pos) in enumerate(zip(buf.glyph_infos,buf.glyph_positions)):
        glyph=glyphs[tt.getGlyphName(info.codepoint)]
        origins.append(x+pos.x_offset)
        transform=(1,0,0,-1,origins[-1],-pos.y_offset)
        single=BoundsPen(glyphs);pen=SVGPathPen(glyphs,ntos=fmt)
        for p in (bounds,single,pen):glyph.draw(TransformPen(p,transform))
        if single.bounds:
            boxes.append(single.bounds)
            paths.append('<path d="'+pen.getCommands()+'"/>')
        x+=pos.x_advance
        if main and i<len(text)-1:x+=unit*(b['trackingEm']+b['pairs'][i]/1000)
    l,t,r,d=bounds.bounds
    if main:
        assert round(r-l,3)==b['width'] and -boxes[4][1]==b['cap']
        assert [round(q[0]-p[2],1) for p,q in zip(boxes,boxes[1:])]==b['spacing']
    k=scale/unit
    return group('\n'.join(paths),-l*k,-t*k,k),(r-l)*k,(d-t)*k,dict(origins=origins,bounds=bounds.bounds,letters=boxes)
def build():
    word,ww,wh,info=outline(b['word'],b['family'],b['w'],b['em'],True)
    tag,tw,th,_=outline(b['tagline'],b['taglineFont'],b['taglineWeight'],b['em']*b['taglineEmRatio'])
    H=b['cap'];pad=H*.012
    put('source/wordmark/editable.html',f"""<!DOCTYPE html><meta charset="utf-8"><title>VIANES · B2</title>
<style>@font-face{{font-family:Geist;src:url('../fonts/Geist.ttf');font-weight:100 900}}body{{margin:10vw;font:600 16vw Geist;letter-spacing:{b['trackingEm']}em;font-kerning:normal;color:{ink}}}small{{font:16px system-ui;display:block;letter-spacing:0}}</style>
<div contenteditable spellcheck="false">VI<span style="margin-left:-.006em">ANE</span><span style="margin-left:-.003em">S</span></div><small>Geist 600 · B2 / −0.012 em · IA −6 · ES −3 ‰ em　可编辑排版样张。构建参数见 b2.json。</small>""")
    metrics=dict(markBounds=pen.bounds,cap=H,word=info,wordSize=[ww,wh],taglineSize=[tw,th],units='Geist design units (1000/em), C3 in 512',lockups={})
    def save(kind,mode,s):
        put(f'assets/logo/{kind}/vianes-{kind}-{mode}.svg',s)
    for mode in 'primary black white accent dual-light dual-dark gradient'.split():save('mark',mode,svg(512,512,mark(mode)))
    for mode,color in zip('graphite black white primary'.split(),[ink,black,white,orange]):
        save('wordmark',mode,svg(ww+2*pad,wh+2*pad,group(word,pad,pad,1,color)))
    for vertical in [False,True]:
        kind='vertical' if vertical else 'horizontal'
        k=(3.24 if vertical else 1.91)*H/512
        gap=(H*.02+(512-y1)*k if vertical else H*.195+(512-x1)*k)
        mx,my,wx,wy=((ww-mw*k)/2,0,0,mh*k+gap) if vertical else (0,0,mw*k+gap,(256-y0)*k-wh/2)
        w=wx+ww;h=max(wy+wh,mh*k)
        metrics['lockups'][kind]=dict(markHeightH=mh*k/H,gapH=gap/H,centerOffsetH=((y0+y1)/2-256)*k/H if not vertical else 0,inkWidthH=w/H,inkHeightH=h/H)
        for mode,m,color in [('light','primary',ink),('dark','accent',white),('black','black',black),('white','white',white),('dual-light','dual-light',ink),('dual-dark','dual-dark',white)]:
            content=group(mark(m),mx-x0*k,my-y0*k,k)+group(word,wx,wy,1,color)
            save(kind,mode,svg(w+2*pad,h+2*pad,group(content,pad,pad)))
            if mode in ['light','dark']:
                ty=wy+wh+H*.33
                logo=content+group(tag,wx+(ww-tw)/2 if vertical else wx,ty,1,color)
                save('tagline',kind+'-'+mode,svg(w+2*pad,ty+th+2*pad,group(logo,pad,pad)))
    put('source/geometry/metrics.json',metrics)
if __name__=='__main__':build()
