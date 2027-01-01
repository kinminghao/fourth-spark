const $=s=>document.querySelector(s)
const state={palette:byID(location.hash.slice(1).toUpperCase()).id,scene:'mark',mode:'mono',theme:'light',surface:'light',zoom:false,side:false,second:'G1',pair:'standard'}
if(state.palette===state.second)state.second='G0'
const notes={
 G0:'原版对照。浅色工作台沿用主色和白字，深色工作台以杏橙标记操作。',
 G1:'熔岩橙更偏红。请对照错误色和删除行数，观察小面积警示是否会被主色干扰。',
 G2:'活力橙的浅底明度较高。请比较白底小图标和官网大标题的清晰度。',
 G3:'铜橙与暖灰更接近。请检查低饱和度是否仍能在图标集合里快速定位。',
 G4:'琥珀橙与警告黄最接近。按钮底色适度压暗，品牌标识保留原始主色。',
 G5:'珊瑚橙的色相偏红。请对照报错信息与品牌操作，观察能否仅凭形状和文字分辨。'
}
const sceneNames={mark:'品牌标识',web:'官网首屏',work:'研发工作台',icons:'应用图标',launch:'发布视觉',status:'状态检查'}
const group=(id,k,options)=>{
 const e=$(id)
 e.innerHTML=Object.entries(options).map(([val,text])=>`<button data-option="${k}" data-value="${val}">${text}</button>`).join('')
}
group('#scenes','scene',sceneNames)
group('#modes','mode',{mono:'单色',duo:'双色',gradient:'渐变'})
group('#duos','pair',{standard:'品牌深色',graphite:'石墨配橙',orange:'深橙配亮橙'})
group('#themes','theme',{light:'浅色',dark:'深色'})
group('#surfaces','surface',{light:'浅底',deep:'深底',brand:'主色底'})
$('.picks').innerHTML=palettes.map(p=>`<button class="pick" data-option="palette" data-palette="${p.id}" data-value="${p.id}" title="${p.name} · ${p.cn}"><div class="letter">${p.id}</div><div><strong>${p.cn}</strong><small>${p.name}</small></div></button>`).join('')
$('#side').innerHTML=icon('columns-2',16)+' 并排比较'
$('#second').innerHTML=palettes.map(p=>`<option value="${p.id}">${p.id} · ${p.cn}</option>`).join('')
function scene(p){
 let {theme,mode,surface}=state
 const dark=theme==='dark',bg=dark?'deep':'light'
 switch(state.scene){
  case 'status':return [statusDemo(p,theme),1120,722]
  case 'mark':return [`<div class="identity ${mode==='duo'&&!dark?state.pair:''}"><div class="${dark?'inverse':'paper-white'}">${mark(368,mode,bg)}</div><div class="${dark?'dark-bg':'light-bg'}">${lock(103,mode,bg)}</div></div>`,1300,400]
  case 'web':return [website(theme,mode),1880,815]
  case 'work':return [bench(theme,mode),1240,800]
  case 'launch':return [promo(mode),1100,520]
  case 'icons':return [`<div class="icon-demo ${surface}">${appIcons(surface,mode).replace(/^<div class="apps [^"]+">/,'').slice(0,-6)}<small>应用图标容器仅作配色示意</small></div>`,1040,420]
 }
}
function ratio(hex,bg){
 const l=h=>h.slice(1).match(/../g).map((part,i)=>{let v=parseInt(part,16)/255;return [.2126,.7152,.0722][i]*(v<=.04045?v/12.92:((v+.055)/1.055)**2.4)}).reduce((x,y)=>x+y)
 let x=l(hex),y=l(bg);return ((Math.max(x,y)+.05)/(Math.min(x,y)+.05)).toFixed(2)
}
function display(p){
 let dark=state.theme==='dark',r=dark?ratio(p.darkAction,'#111216'):ratio(p.action,p.ink)
 let metric=['web','work','status'].includes(state.scene)?`<strong>主按钮文字对比度　${r} ∶ 1</strong>`:''
 if(state.scene==='icons')metric=`<div class="native ${state.surface}">32 / 24 / 16 CSS px ${[32,24,16].map(n=>mark(n,state.mode,state.surface)).join('')}</div>`
 return `<article class="live-card" data-palette="${p.id}"><div class="view-heading"><h2>${p.id}　${p.name}<small>${p.cn}</small></h2><div class="view-links"><a target="_blank" href="../boards/${p.slug}.png">完整应用板 ↗</a><a download href="../tokens/${p.slug}.json">Tokens ↓</a></div></div><section aria-label="${sceneNames[state.scene]}" class="scene"></section>${swatches(p,true)}${grays(p)}<div class="inspect-foot"><span>${notes[p.id]}</span>${metric}</div></article>`
}
function resize(){
 for(const panel of document.querySelectorAll('.scene')){
 const [html,w,h]=scene(byID(panel.closest('article').dataset.palette))
 const minWidth=state.scene==='work'?880:state.scene==='web'?920:state.scene==='status'?1120:0
 const width=state.zoom&&minWidth?Math.max(panel.clientWidth,w):panel.clientWidth
 panel.classList.toggle('wide',width>panel.clientWidth)
 panel.innerHTML=fit(html,w,h,width); panel.scrollLeft=0
 }
}
function render(){
 document.querySelectorAll('[data-option]').forEach(btn=>btn.setAttribute('aria-pressed',String(state[btn.dataset.option]===btn.dataset.value)))
 $('#duos').hidden=state.scene!=='mark'||state.mode!=='duo'||state.theme==='dark'
 $('#modes').hidden=state.scene==='status'
 $('#zoom').hidden=!['work','web','status'].includes(state.scene)
 $('#zoom').setAttribute('aria-pressed',String(state.zoom))
 $('#zoom').textContent=state.zoom?'适应宽度':'查看原尺寸'
 $('#side').setAttribute('aria-pressed',String(state.side))
 $('#themes').hidden=['icons','launch'].includes(state.scene)
 $('#surfaces').hidden=state.scene!=='icons'
 $('#second').hidden=!state.side
 $('#second').value=state.second
 for(const op of $('#second').options)op.disabled=op.value===state.palette
 $('.views').classList.toggle('double',state.side)
 $('.views').innerHTML=(state.side?[state.palette,state.second]:[state.palette]).map(id=>display(byID(id))).join('')
 resize()
}
function choose(k,v){
 if(k==='palette'&&state.second===v)state.second=state.palette
 state[k]=v;render()
}
let timer
async function copy(hex){
 let msg='已复制 '+hex
 try{await navigator.clipboard.writeText(hex)}catch{msg=hex+'　可选中复制'}
 $('#toast').textContent=msg;$('#toast').className='show';clearTimeout(timer)
 timer=setTimeout(()=>$('#toast').className='',2200)
}
document.addEventListener('click',e=>{
 let b=e.target.closest('button')
 if(!b)return
 if(b.dataset.option)choose(b.dataset.option,b.dataset.value)
 if(b.id==='zoom')choose('zoom',!state.zoom)
 if(b.id==='side')choose('side',!state.side)
 if(b.dataset.copy)copy(b.dataset.copy)
})
$('#second').onchange=e=>choose('second',e.target.value)
window.addEventListener('keydown',e=>{if(!e.metaKey&&!e.ctrlKey&&!e.altKey&&!e.isComposing&&e.target.tagName!=='SELECT'&&/^[0-5]$/.test(e.key))choose('palette','G'+e.key)})
$('.views').addEventListener('scroll',event=>{
 const el=event.target;if(!el.classList.contains('scene'))return
 document.querySelectorAll('.scene').forEach(other=>{if(other!==el&&Math.abs(other.scrollLeft-el.scrollLeft)>1)other.scrollLeft=el.scrollLeft})
},true)
window.addEventListener('resize',resize)
render()
