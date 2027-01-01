const $=s=>document.querySelector(s)
const state={palette:byID(location.hash.slice(1).toUpperCase()).id,scene:'mark',mode:'duo',theme:'light',surface:'light',zoom:false,side:false,second:'B'}
if(state.palette===state.second)state.second='A'
const notes={
 A:'深海青的深底与亮青对比鲜明。留意工作台里青色运行标记和绿色完成标记的区分。',
 B:'电光蓝让下载按钮和运行中的任务突出。可在浅色工作台中比较它与钴蓝的强调强度。',
 C:'科技紫在深底上偏柔和。可比较官网的大字与工作台的小图标是否传达同一种气质。',
 D:'石墨青绿在浅底上较明亮。浅色主按钮改用较深的辅助色，以提高白色文字的对比度。',
 E:'钴蓝的浅色界面偏沉稳，深色界面采用更亮的蓝色。可检查两种主题下的品牌连续性。',
 F:'黑白方案把注意力留给任务状态。浅底双色标识用中灰与近黑区分左右实体。',
 G:'朱橙搭配深炭紫和杏橙。留意主操作与黄色警告、红色删除信息之间的区别。'
}
const sceneNames={mark:'品牌标识',web:'官网首屏',work:'研发工作台',icons:'应用图标',launch:'发布视觉'}
const group=(id,k,options)=>{
 const e=$(id)
 e.innerHTML=Object.entries(options).map(([val,text])=>`<button data-option="${k}" data-value="${val}">${text}</button>`).join('')
}
group('#scenes','scene',sceneNames)
group('#modes','mode',{mono:'单色',duo:'双色',gradient:'渐变'})
group('#themes','theme',{light:'浅色',dark:'深色'})
group('#surfaces','surface',{light:'浅底',deep:'深底',brand:'主色底'})
$('.picks').innerHTML=palettes.map(p=>`<button class="pick" data-option="palette" data-palette="${p.id}" data-value="${p.id}" title="${p.name} · ${p.cn}"><div class="letter">${p.id}</div><div><strong>${p.cn}</strong><small>${p.name}</small></div></button>`).join('')
$('#side').innerHTML=icon('columns-2',16)+' 并排比较'
$('#second').innerHTML=palettes.map(p=>`<option value="${p.id}">${p.id} · ${p.cn}</option>`).join('')
function scene(){
 let {theme,mode,surface}=state
 const dark=theme==='dark',bg=dark?'deep':'light'
 switch(state.scene){
  case 'mark':return [`<div class="identity"><div class="${dark?'inverse':'paper-white'}">${mark(368,mode,bg)}</div><div class="${dark?'dark-bg':'light-bg'}">${lock(103,mode,bg)}</div></div>`,1300,400]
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
 let dark=state.theme==='dark',r=dark?ratio(p.accent,'#111216'):ratio(p.action,'#FFFFFF')
 let metric=['web','work'].includes(state.scene)?`<strong>主按钮文字对比度　${r} ∶ 1</strong>`:''
 if(state.scene==='icons')metric=`<div class="native ${state.surface}">Favicon　32 / 16 CSS px ${mark(32,state.mode,state.surface)}${mark(16,state.mode,state.surface)}</div>`
 return `<article class="live-card" data-palette="${p.id}"><div class="view-heading"><h2>${p.id}　${p.name}<small>${p.cn}</small></h2><div class="view-links"><a target="_blank" href="../boards/${p.slug}.png">完整应用板 ↗</a><a download href="../tokens/${p.slug}.json">Tokens ↓</a></div></div><section aria-label="${sceneNames[state.scene]}" class="scene"></section>${swatches(p,true)}<div class="inspect-foot"><span>${notes[p.id]}</span>${metric}</div></article>`
}
function resize(){
 for(const panel of document.querySelectorAll('.scene')){
 const [html,w,h]=scene()
 const minWidth=state.scene==='work'?880:state.scene==='web'?920:0
 const width=state.zoom&&minWidth?Math.max(panel.clientWidth,w):panel.clientWidth
 panel.classList.toggle('wide',width>panel.clientWidth)
 panel.innerHTML=fit(html,w,h,width); panel.scrollLeft=0
 }
}
function render(){
 document.querySelectorAll('[data-option]').forEach(btn=>btn.setAttribute('aria-pressed',String(state[btn.dataset.option]===btn.dataset.value)))
 $('#zoom').hidden=!['work','web'].includes(state.scene)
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
window.addEventListener('keydown',e=>{if(!e.metaKey&&!e.ctrlKey&&!e.altKey&&!e.isComposing&&e.target.tagName!=='SELECT'&&/^[a-g]$/i.test(e.key))choose('palette',e.key.toUpperCase())})
$('.views').addEventListener('scroll',event=>{
 const el=event.target;if(!el.classList.contains('scene'))return
 document.querySelectorAll('.scene').forEach(other=>{if(other!==el&&Math.abs(other.scrollLeft-el.scrollLeft)>1)other.scrollLeft=el.scrollLeft})
},true)
window.addEventListener('resize',resize)
render()
