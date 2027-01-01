const modeItems=[
 ['M','品牌单色','mono','white'],
 ['D1','石墨与主色','duo','graphite'],
 ['D2','深橙与亮橙','duo','orange'],
 ['D3','白与强调色','duo','deep'],
 ['T','同色渐变','gradient','white'],
 ['T','深底渐变','gradient','deep']
]
const modes=['mono','duo','gradient']
const modeCell=([tag,label,m,s],n)=>`<div class="mode-cell ${s}">${mark(n,m,s)}<div><b>${tag}</b>　${label}</div></div>`
const grays=p=>`<div class="grayline"><strong>${p.gray}</strong>${p.neutralRamp.map((x,i)=>`<div style="background:${x};color:${i>2?contrast82('#FFFFFF',x)>=4.5?'#fff':'#080808':'#212121'}">${x}</div>`).join('')}</div>`
const colorRatio=(a,b)=>contrast82(a,b).toFixed(2)
function contrast82(a,b){
 const lum=h=>h.slice(1).match(/../g).map((c,i)=>{const t=parseInt(c,16)/255;return (t<=.04045?t/12.92:((t+.055)/1.055)**2.4)*[.2126,.7152,.0722][i]}).reduce((x,y)=>x+y)
 const x=lum(a),y=lum(b)
 return (Math.max(x,y)+.05)/(Math.min(x,y)+.05)
}
const states=[
 ['success','circle-check','Success','已完成'],
 ['warning','triangle-alert','Warning','需检查'],
 ['error','circle-x','Error','执行失败'],
 ['info','info','Info','任务信息'],
 ['running','refresh-cw','Running','运行中']
]
function statusCard(p,theme){
 const dark=theme==='dark',c=commonUI[theme],act=dark?p.darkAction:p.action,ink=dark?'#111216':p.ink
 return `<section class="audit" data-theme="${theme}"><div class="au-title">${icon(dark?'moon':'sun',22)}${dark?'深色界面':'浅色界面'}<small>${c.base}</small></div>
 <div class="au-buttons"><div class="new">${icon('plus',21)} New task</div><div class="caution">${icon('triangle-alert',23)} 1 warning</div></div>
 <div class="au-ratio"><span>按钮文字</span><b>${colorRatio(act,ink)} ∶ 1</b></div>
 <div class="au-ratio"><span>按钮与画布</span><b>${colorRatio(act,c.base)} ∶ 1</b></div>
 <div class="au-compare">${[[act,'操作'],[c.warning,'警告'],[c.running,'运行中']].map(([v,t])=>`<div><i style="background:${v}"></i>${t} <span>${v}</span></div>`).join('')}</div>
 <div class="au-label">状态文字<span>前景</span><span>对比度</span></div>
 ${states.map(([k,i,t,z])=>`<div class="au-state" style="--semantic:var(--${k})"><b>${icon(i,22)} ${t}</b><span>${c[k]}</span><strong>${colorRatio(c[k],c.base)}</strong></div>`).join('')}
 <div class="au-focus"><span>${icon('refresh-cw',18)}Running</span><b>Nova</b><time>02:18</time></div></section>`
}
function statusDemo(p,t){
 return `<div class="live-audit">${statusCard(p,t)}<div class="crops">${fit(bench(t),1240,800,632)}<div class="crop barcrop">${bench(t)}</div><div class="crop cardcrop">${bench(t)}</div></div></div>`
}
function sample(p,m,s,n,scale=1){
 return `<img src="assets/small/${p.id}-${m}-${s}-${n}.png" alt="${p.id} ${m} ${n} px" width="${n*scale}" height="${n*scale}" class="sample">`
}
function pixelTest(p,s){
 return `<div class="testblock ${s}"><div class="testline"><b>px</b>${[16,24,32].map(n=>`<span>${n}</span>`).join('')}<span>16 × 8</span></div>${modes.map((m,i)=>`<div class="testline"><b>${'MDT'[i]}</b>${[16,24,32].map(n=>sample(p,m,s,n,.5)).join('')}${sample(p,m,s,16,4)}</div>`).join('')}</div>`
}
const sheets={
 applications:['Ember Orange','六组应用对比','发布视觉　 /　 单色及深底双色　 /　 应用图标　 /　 官网首屏　 /　 浅色与深色工作台'],
 'logo-modes':['Mark treatments','标识着色对比','M　单色　　 D1　石墨与主色　　 D2　深橙与亮橙　　 D3　白与强调色　　 T　同色渐变'],
 icons:['App icons & small sizes','图标与小尺寸辨识度','按 PNG 原始尺寸查看。M / D / T 均实渲染为 16、24、32 px，最右列将 16 px 样本按最近邻放大 8 倍。'],
 status:['Actions & feedback','操作与状态色冲突检查','对比度以对应背景计算，普通文字需达到 4.5 ∶ 1，必要控件需达到 3 ∶ 1。状态采用图标与文字双重提示。']
}
function column(p,type){
 if(type==='applications')return `${fit(promo(),1100,520,472)}<div class="marks-pair"><div class="col-mark">${mark(171)}</div><div class="col-mark deep">${mark(171,'duo','deep')}</div></div>${fit(appIcons('light'),610,226,472)}${fit(website(),1880,815,472)}${fit(bench('light'),1240,800,472)}${fit(bench('dark'),1240,800,472)}`
 if(type==='logo-modes')return modeItems.map(m=>modeCell(m,210)).join('')+`<div class="compare-lock light">${lock(52,'duo')}</div>`
 if(type==='icons')return ['light','deep','brand'].map(s=>fit(appIcons(s),610,226,472)).join('')+['white','deep'].map(s=>pixelTest(p,s)).join('')
 return ['light','dark'].map(t=>fit(bench(t),1240,800,472)+statusCard(p,t)).join('')
}
function comparison(type){
 const [title,cn,note]=sheets[type]
 return `<article class="compare ${type}">${header(title,cn)}<div class="matrix">${palettes.map(p=>`<div class="col" data-palette="${p.id}"><div class="col-title">${chip(p)}<div><strong>${p.name}</strong><span>${p.cn}</span></div></div><div class="bar-color brand"><b>Primary</b>${p.primary}</div>${column(p,type)}</div>`).join('')}</div><div class="compare-note">${note}<span>VIANES　 /　 C3 Refined</span></div></article>`
}
