const $=s=>document.querySelector(s)
const routes={colors:'色彩系统',logo:'标志用色',product:'产品应用',parts:'组件状态',tokens:'Token 查询',audit:'对比度'}
const labels={ember:'Ember',neutral:'Neutral',warmGray:'Warm Gray',success:'Success',warning:'Warning',error:'Error',info:'Info',running:'Running'}
const states={success:['circle-check','已完成'],warning:['triangle-alert','需检查'],error:['circle-x','执行失败'],info:['info','任务信息'],running:['refresh-cw','运行中']}
const printing=new URLSearchParams(location.search).get('sheet')
let theme=printing==='dark-theme'?'dark':'light',logoIndex=0,zoom=false
const page=()=>Object.hasOwn(routes,location.hash.slice(1))?location.hash.slice(1):'colors'
const val=(key,t=theme)=>data.base[key]||data.resolved[t][key]
const css=k=>'var('+data.css[k]+')'
const hexButton=(k,t=theme)=>`<button class="hex" title="复制 HEX" data-copy="${val(k,t)}">${val(k,t)} ${icon('copy',14)}</button>`
const image=(id,alt='VIANES')=>`<img src="../logo/${id}.svg" alt="${alt}">`
const heading=(title,desc='')=>`<div class="heading"><h2>${title}</h2><span>${desc}</span></div>`
function ramp(group){
 const list=Object.keys(data.base).filter(k=>k.startsWith('color.'+group+'.'))
 return `<div class="ramp"><strong>${labels[group]}</strong><div class="strip">${list.map(k=>`<button class="step" title="${k} · 复制 ${val(k)}" data-copy="${val(k)}"><i style="background:${css(k)}"></i><b>${k.split('.')[2]}</b><small>${val(k)}</small></button>`).join('')}</div></div>`
}
function colors(){
 const ember=data.notation['color.ember.600']
 return `<section class="hero"><div><small>VIANES　 /　 BRAND.PRIMARY</small><h1>Ember Orange</h1><div class="lead">${hexButton('brand.primary')}<span>Ember 600</span></div><p>RGB　${ember.rgb.join('　')}　 /　 OKLCH　${ember.oklch.join('　')}</p></div>${image('monochrome-white')}</section>
 <div class="core">${[['brand.accent','深底强调'],['brand.graphite','石墨灰'],['brand.warmLight','浅色选中底'],['brand.white','白色']].map(([k,l])=>`<div><i style="background:${css(k)}"></i><div><b>${l}</b><small>${k}</small></div>${hexButton(k)}</div>`).join('')}</div>
 ${heading('基础色阶','sRGB　 /　 由浅至深')}${['ember','neutral','warmGray'].map(ramp).join('')}
 ${heading('功能状态色阶','前景以浅色主题 700、深色主题 300 为基准')}${Object.keys(states).map(ramp).join('')}`
}
function markTile(m){
 return `<figure><div class="art" style="background:${css(m.bg)}">${image(m.id,m.label)}</div><figcaption><b>${m.label}</b><span>${[...new Set([m.a,m.z])].map(k=>val(k)).join(' / ')}</span></figcaption></figure>`
}
function logos(){
 const m=data.marks[logoIndex]
 return (printing?'':`<div class="switches">${data.marks.map((l,i)=>`<button class="btn alt" data-logo="${i}" aria-pressed="${i===logoIndex}">${l.label}</button>`).join('')}</div>`)+
 `<div class="logo-hero"><div style="background:${css(m.bg)}">${image(m.id,m.label)}</div><article><small>C3 REFINED　/　512 × 512</small><h1>${m.label}</h1><p>${['浅色环境优先使用，整体填充正式主色。','单色印刷及浅底受限环境。','深色印刷或反白环境。','石墨灰背景优先使用整体杏橙。','左臂石墨灰，主体余烬橙。','深底使用白色左臂与杏橙主体。','仅用于传播画面，不用于默认标志。'][logoIndex]}</p><p>${[...new Set([m.a,m.z])].map(k=>k+'　'+val(k)).join('<br>')}</p>${printing?'<small>'+m.id+'.svg</small>':'<a href="../logo/'+m.id+'.svg" download>下载 SVG ↓</a>'}</article></div>
 ${heading('反白与辅助版本','所有 SVG 保留两条原始路径，背景透明')}<div class="logo-grid">${data.marks.slice(printing?1:0).map(markTile).join('')}</div>`
}
function product(){
 const w=printing?1440:$('#page').clientWidth
 const scene=(html,width,height)=>`<div class="mount">${fit(html,width,height,zoom?Math.max(w,width):w)}</div>`
 return `${heading('官网首屏',printing?'Where paths converge.':'<button class="btn alt" data-zoom>'+ (zoom?'适应宽度':'查看原尺寸')+'</button>')}${scene(website(theme),1880,815)}
 ${heading('多智能体研发工作台','Orbit API　 /　 ORB-248')}${scene(bench(theme),1240,800)}
 <div class="actions-row">${button('primaryButton','default')} ${badge('warning')} ${badge('running')}<span>选中项用橙色边线，执行状态用循环箭头。</span></div>`
}
function button(k,s){
 const main=k==='primaryButton'
 return `<button class="btn ${main?'':'alt'} ${s}" ${s==='disabled'?'disabled':''} data-example="${main?'open':'secondary'}">${icon(main?'plus':'book-open',17)}${main?'New task':'Docs'}</button>`
}
function badge(k){
 const [n,msg]=states[k]
 return `<span class="badge" style="${['foreground','background','border'].map(f=>'--badge-'+f+':'+css('component.statusBadge.'+k+'.'+f)).join(';')}">${icon(n,17)}${labels[k]} · ${msg}</span>`
}
function components(t){
 const examples=[['default','默认'],['hover','悬停'],['pressed','按下 / 错误'],['focused','焦点'],['disabled','禁用']]
 return `<section class="kit" data-theme="${t}">${heading(t==='light'?'浅色主题':'深色主题','Canvas　'+val('surface.canvas',t))}
 <div class="sampletable"><div class="samples"><b>状态</b>${examples.map(([k,v])=>`<span>${v}</span>`).join('')}</div>
 ${['primaryButton','secondaryButton'].map((k,i)=>`<div class="samples"><b>${i?'次要操作':'主要操作'}</b>${examples.map(([s])=>button(k,s)).join('')}</div>`).join('')}
 <div class="samples"><b>输入框</b>${examples.map(([s,label],i)=>`<input aria-label="${label}输入示例" class="entry ${s}" placeholder="${i===2?'执行失败':'Task name'}" ${i===2?'aria-invalid="true" value="Invalid"':''} ${i===4?'disabled':''}>`).join('')}</div></div>
 <div class="actions-row">${Object.keys(states).map(badge).join('')}</div>
 <div class="demo-grid">
 <section class="navdemo"><b>Projects</b>${['orbit-api','orbit-web','infra-tools'].map((v,i)=>`<button data-demo="project" aria-pressed="${i===0}">${icon('folder',16)}${v}</button>`).join('')}</section>
 <section class="tasks"><div class="demotabs"><button data-demo="tab" aria-pressed="true">Overview</button><button data-demo="tab" aria-pressed="false">Activity</button></div><div class="agent"><strong>Nova</strong>${badge('running')}</div><div class="ticket"><b>ORB-248</b>　<span class="task-caption">Stream task events</span></div><div class="meter"><i></i></div><small>2 / 3 checks</small></section>
 <section class="tipdemo"><span class="tip">Create a task　⌘ N</span><div class="dialogbox"><strong>运行集成测试</strong><p>在独立工作区中执行。</p>${button('primaryButton','default')}</div></section>
 </div><div class="selection"><span>选中文本　/　src/client/stream.ts</span><small>禁用操作以不可点击状态呈现，原因需另附说明。</small></div></section>`
}
function list(tokens,filter=''){
 return tokens.filter(k=>[k,val(k),data.css[k],data.vars[theme][k]].join(' ').toLowerCase().includes(filter.toLowerCase())).map(k=>{
 const v=data.notation[k]
 return `<tr><td><button data-copy="${k}">${k}</button><small>${data.css[k]}</small></td><td><i style="background:${css(k)}"></i>${hexButton(k)}</td><td>${v?'RGB　'+v.rgb.join(' ')+'<small>OKLCH　'+v.oklch.join(' ')+'</small>':data.vars[theme][k]}</td></tr>`
 }).join('')||'<tr><td colspan="3">没有匹配的 Token</td></tr>'
}
const keys=[...Object.keys(data.base),...Object.keys(data.vars.light)]
const tokens=()=>`${heading('Token 查询','点击名称或 HEX 即可复制')}<input id="filter" class="entry" aria-label="查找 Token" placeholder="搜索名称、CSS 变量或色值"><div class="scroll"><table><thead><tr><th>Token / CSS</th><th>色值</th><th>颜色坐标或上游引用</th></tr></thead><tbody id="rows">${list(keys)}</tbody></table></div>`
function auditPage(){
 const r=data.report,checks=r.checks.filter(x=>x.theme===theme)
 const table=rows=>`<div class="scroll"><table><thead><tr><th>用途</th><th>前景 / 背景</th><th>比值</th><th>门槛或修复建议</th></tr></thead><tbody>${rows.map(x=>`<tr><td>${x.name}</td><td>${x.foreground}　/　${x.background}<small>${x.fg}　/　${x.bg}</small></td><td>${x.ratio.toFixed(2)} ∶ 1</td><td>${x.fix||x.minimum+' ∶ 1　'+(x.pass?'通过':'未通过')}</td></tr>`).join('')}</tbody></table></div>`
 return `${heading('对比度检查',checks.filter(c=>c.pass).length+' / '+checks.length+'　当前主题通过')}<p class="textnote">检查普通文字、大号文字与必要视觉边界。禁用示例和错误搭配单独列出。<a href="../validation/contrast-report.json">查看原始数据 ↗</a></p>
 ${heading('红绿色觉差异模拟','操作与五类状态 · 颜色为模拟结果')}<div class="scroll">${['original','protanopia','deuteranopia'].map((m,i)=>`<div class="sim"><b>${['原色','红色盲模拟','绿色盲模拟'][i]}</b>${Object.entries(r.simulation[theme][m]).map(([k,v])=>`<div><i style="background:${v}"></i>${icon(states[k]?.[0]||'plus',16)}${labels[k]||'Action'}</div>`).join('')}</div>`).join('')}</div>
 ${heading('避免以下搭配')}${table(r.avoid.filter(x=>x.theme===theme))}
 ${heading('禁用状态','不计入可操作项')}${table(r.disabled.filter(x=>x.theme===theme))}
 ${heading('已验证组合')}${table(checks)}`
}
function render(){
 document.documentElement.dataset.theme=theme
 if(printing){
  document.body.classList.add('print')
  const [title,fn]={'color-system':['色彩系统',colors],'logo-usage':['标志使用',logos],'light-theme':['浅色应用',product],'dark-theme':['深色应用',product],'component-states':['组件与状态',()=>components('light')+components('dark')]}[printing]
  $('#page').innerHTML=`<div class="folio"><b>VIANES　 /　 ${title}</b><span>Ember Orange　 ·　 V8.3</span></div>${fn()}<div class="sign">C3 Refined　 /　 Where paths converge. <span>VIANES　 ·　 Brand color system</span></div>`
  return
 }
 $('#brand').innerHTML=lock(20,'mono',theme==='dark'?'deep':'light')+'<small>8.3</small>'
 $('#theme').innerHTML=icon(theme==='dark'?'sun':'moon',17)+(theme==='dark'?'浅色':'深色')
 $('#nav').innerHTML=Object.entries(routes).map(([k,v])=>`<a href="#${k}" ${page()===k?'aria-current="page"':''}>${v}</a>`).join('')
 const filter=$('#filter')?.value
 $('#page').innerHTML=({colors,logo:logos,product,parts:()=>components(theme),tokens,audit:auditPage})[page()]()
 if(filter&&$('#filter')){$('#filter').value=filter;$('#rows').innerHTML=list(keys,filter)}
}
let timer
function notify(msg){$('#toast').textContent=msg;clearTimeout(timer);timer=setTimeout(()=>$('#toast').textContent='',2200)}
async function copy(v){
 try{await navigator.clipboard.writeText(v);notify('已复制 '+v)}
 catch{const el=document.createElement('textarea');el.value=v;document.body.append(el);el.select();const ok=document.execCommand('copy');el.remove();if(ok)notify('已复制 '+v);else prompt('请复制',v)}
}
document.addEventListener('click',e=>{
 const b=e.target.closest('button');if(!b)return
 const d=b.dataset
 if(b.id==='theme'){theme=theme==='light'?'dark':'light';render();$('#theme').focus()}
 if(d.logo!==undefined){logoIndex=+d.logo;render();$('[data-logo="'+logoIndex+'"]').focus({preventScroll:true})}
 if(d.zoom!==undefined){zoom=!zoom;render()}
 if(d.copy)copy(d.copy)
 if(d.example==='open')$('#example').showModal()
 if(d.example==='secondary')location.hash='tokens'
 if(d.demo){b.parentElement.querySelectorAll('button').forEach(a=>a.setAttribute('aria-pressed',String(a===b)));if(d.demo==='tab')$('.task-caption').textContent=b.textContent==='Activity'?'Echo · Running tests':'Stream task events'}
})
document.addEventListener('input',e=>{if(e.target.id==='filter')$('#rows').innerHTML=list(keys,e.target.value)})
window.addEventListener('hashchange',()=>{render();window.scrollTo(0,0)})
window.addEventListener('resize',()=>{if(!printing&&page()==='product')render()})
render()
