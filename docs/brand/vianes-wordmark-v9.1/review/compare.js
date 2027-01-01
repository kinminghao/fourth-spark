const select91=s=>document.querySelector(s)
const left=select91('#leftChoice'),right=select91('#rightChoice'),tone=select91('#tone')
const contextNames={locks:'字标与组合',native:'小尺寸',site:'官网',work:'工作台',more:'应用场景'}
const pairNames=['VI','IA','AN','NE','ES']
let context='locks'
for(let s of [left,right])s.innerHTML=families.map(id=>`<option value="${id}">${id}　${typeName(id)}</option>`).join('')
left.value='E1';right.value='B2'
select91('.scenes').innerHTML=Object.entries(contextNames).map(([k,v])=>`<button data-context="${k}">${v}</button>`).join('')
function pane91(id,width){
 current=id
 const bg=tone.value,t=bg==='dark'?'dark':'light'
 let area=''
 if(context==='locks')area=`<div class="lockstudy">${pair(id,bg,Math.min(width/6.6,106),'w')}${pair(id,bg,Math.min(width/9,80))}${pair(id,bg,Math.min(width/13,48),'v')}</div>`
 if(context==='native')area=`<div class="native-list">${[12,14,16,20,24,32].map(n=>`<div class="native-row"><div>${n} px</div>${pair(id,bg,n)}</div>`).join('')}</div>`
 if(context==='site')area=fit(website(t),1880,815,width)
 if(context==='work')area=fit(bench(t),1240,800,width)
 if(context==='more')area=fit(scene(id),940,1346,width)
 const d=specs[id]
 return `<div class="type-pair">${area}</div><div class="meta91"><b>${directions[id[0]][0]}</b><span>wght ${d.w}　/　${trackLabel(id)}</span></div><div class="kerning">${pairNames.map((a,i)=>`<span><b>${a}</b>${d.pairs[i]>0?'+':''}${d.pairs[i]}</span>`).join('')}</div><p class="note91">${profiles[id]?profiles[id][1]:id==='E2'?'以 Space Grotesk 为基础，调整 N 斜画、E 中横与 S 端部。':id==='A1'?'E1 的基础字形，可直接比较 V 的角度和 A 的内白。':id==='A2'?'E2 的基础字形，可直接比较 N 的斜画和 E、S 的端部。':'采用字体原生字形，光学校准字重和字间距。'}</p>`
}
function draw91(){
 const views=select91('.views91')
 views.innerHTML='<section></section><section></section>'
 const width=views.firstElementChild.clientWidth
 for(let el of [left,right])for(let opt of el.options)opt.disabled=opt.value===(el===left?right:left).value
 tone.parentElement.hidden=context==='more'
 const logoOnly=['locks','native'].includes(context)
 for(let i of [2,3])tone.options[i].disabled=!logoOnly
 if(!logoOnly&&tone.selectedIndex>1)tone.value='light'
 document.querySelectorAll('[data-context]').forEach(b=>b.setAttribute('aria-pressed',String(b.dataset.context===context)))
 views.firstElementChild.innerHTML=pane91(left.value,width)
 views.lastElementChild.innerHTML=pane91(right.value,width)
 document.querySelectorAll('.type-pair>.fit .brand-scene').forEach(el=>{el.parentElement.parentElement.style.height=(el.offsetHeight*width/940)+'px'})
}
select91('.scenes').onclick=e=>{if(e.target.dataset.context){context=e.target.dataset.context;draw91()}}
select91('#swap').onclick=()=>{const a=left.value;left.value=right.value;right.value=a;draw91()}
left.onchange=right.onchange=tone.onchange=draw91
window.addEventListener('resize',draw91)
draw91();ready().then(draw91)
