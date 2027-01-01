const families=['A1','A2','B1','B2','C1','C2','D1','D2','E1','E2']
const directions={
 A:['Geometric Sans','几何无衬线'],B:['Neo-Grotesk','现代中性无衬线'],C:['Humanist Sans','人文无衬线'],D:['Technical Sans','技术型无衬线'],E:['Custom Identity','局部字形定制']
}
const typeName=id=>id==='E1'?'Manrope · VA':id==='E2'?'Space Grotesk · NES':specs[id].name
const fmt=n=>n===0?'0':(n>0?'+':'−')+Math.abs(n/1000).toFixed(3)
const trackLabel=id=>fmt(specs[id].t)+' em'
const tag=id=>`<span class="tag">${id}</span>`
const words=(id,h)=>{
 const d=specs[id],w=h*d.width/d.cap
 const axis='"wght" '+d.w+(d.parent==='B1'?', "opsz" 14':d.parent==='C2'?', "wdth" 100':'')
 const letters=d.letters.map(l=>l.d?`<path data-sketch="${l.c}" transform="translate(${l.x} ${d.cap}) scale(1 -1)" d="${l.d}"/>`:`<text x="${l.x}" y="${d.cap}">${l.c}</text>`).join('')
 return `<svg class="word" data-type="${id}" role="img" aria-label="${d.word}" width="${w}" height="${h}" viewBox="${d.letters[0].lo} 0 ${d.width} ${d.cap}" xmlns="http://www.w3.org/2000/svg" style='font-family:WM${d.parent};font-weight:${d.w};font-size:${d.em}px;font-variation-settings:${axis}' fill="currentColor">${letters}</svg>`
}
const toneMap={light:'brand-primary',dark:'dark-background',black:'monochrome-black',white:'monochrome-white'}
function mark(size,tone='light'){
 return `<img class="c3" src="logo/${toneMap[tone]}.svg" width="${size}" height="${size}" alt="">`
}
function lockup(id,h=32,tone='light',way='h'){
 if(way==='v')return `<div class="vlock ink-${tone}" style="gap:${h*.02}px">${mark(h*3.24,tone)}${words(id,h)}</div>`
 if(way==='w')return `<div class="wlock ink-${tone}">${words(id,h)}</div>`
 return `<div class="hlock ink-${tone}" style="gap:${h*.195}px">${mark(h*1.91,tone)}${words(id,h)}</div>`
}
let current='B1'
const lock=(n,mode='mono',surface='light')=>lockup(current,n*.728,surface==='deep'?'dark':'light')
const ready=async()=>{await Promise.all(families.slice(0,8).map(id=>document.fonts.load(specs[id].w+' 80px WM'+id,'VIANES')));await Promise.all([...document.images].map(img=>img.decode()));await document.fonts.ready}
