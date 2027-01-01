const finalists=['E1','B2','D1']
const applications=['A2','B2','C2','D1','E1','E2']
const profiles={
 E1:['Manrope 定制','V 的平底与 C3 呼应，A 的内白留出短平顶，两个斜边字母形成一组。','小尺寸下 V 与 I 之间偏紧，A 的内白顶部容易收成一点。'],
 B2:['Geist','V 与 A 的斜边均衡，E 的三横长度接近。横排时，C3 的曲线仍是第一视觉重点。','与常见软件界面的标题字接近，独立使用时辨识度较依赖 C3。'],
 D1:['Sora','V 与 A 的平端较宽，S 的中段接近水平。字形方正，与 C3 的弧线形成对照。','同字高下占宽较多，紧凑栏位要留意 NE 的空隙和整组长度。']
}
const mkFiles=['01-case-comparison','02-typeface-exploration','03-brand-application','04-final-shortlist']
const projects=[['Case comparison','大小写对比'],['Typeface exploration','字体方向初筛'],['Brand application','真实场景对比'],['Final shortlist','建议深化的三个方向']]
const border=(index,body,meta)=>{
 let [title,zh]=projects[index-1]
 return `<article class="board b${index}"><header><div><b>VIANES</b><span>/</span>Wordmark studies</div><div>V9.1　　 ${'0'+index}　/　04</div></header><div class="bhead"><h1>${title}</h1><div><h2>${zh}</h2><p>${meta}</p></div></div>${body}<footer><b>Where paths converge.</b><span>C3 Refined　 /　 Ember Orange　 /　 V9.1</span></footer></article>`
}
const label=(a,b)=>`<div class="label"><b>${a}</b><span>${b}</span></div>`
const spec=id=>`<div class="identity">${tag(id)}<div><b>${typeName(id)}</b><small>wght ${specs[id].w}　 /　${trackLabel(id)}</small></div></div>`
const pair=(id,kind,cap,mode='h')=>`<div class="tile ${kind}">${lockup(id,cap,kind,mode)}</div>`
const stack=(id,cap)=>`<div class="mono-pair">${pair(id,'black',cap)}${pair(id,'white',cap)}</div>`
const sheetOne=()=>{
 const records=[['FA','VIANES','全大写','六个字母共用大写高度，V、A 的斜线与 C3 关系最直接。','正式字标优先'],['FB','Vianes','首字母大写','首字母保留品牌起点，后五个字母更接近日常阅读节奏。','产品名称与正文'],['FC','vianes','全小写','弧线更连贯，但 x 高偏低，横排时图形的视觉比重更大。','小写语气参考']]
 let html=`<div class="case-grid">${records.map(([id,text,zh,desc,reco],i)=>`<div class="case-col"><div class="case-id">${tag('ABC'[i])}<b>${zh}</b><span>Form ${'ABC'[i]}</span></div>
 <div class="case-alone">${lockup(id,94,'light','w')}</div>
 ${pair(id,'light',61)}${pair(id,'dark',61)}
 <div class="case-mini">${lockup(id,19)}<span>${icon('search',23)}${icon('panel-left',23)}</span></div>
 <div class="case-notes"><strong>${reco}</strong><p>${desc}</p></div>
 </div>`).join('')}</div>
 ${label('同一基线下的字形轮廓','Inter · wght 615 · opsz 14　 /　 原生字偶距　 /　 额外字距 0 em')}
 <div class="case-grid gridline">${records.map(([id])=>`<div>${lockup(id,84,'light','w')}</div>`).join('')}</div>
 <div class="case-key"><span>上、下实线分别表示大写高度和基线。虚线标出小写 x 高。</span><span>三列等字号，保持各自自然宽度。</span></div>`
 return border(1,html,'同一字体、字重与字号　 ·　 只改变大小写')
}
const sheetTwo=()=>{
 let html=`<div class="spec-grid column-titles"><span>候选 / 字重与字距</span><span>独立字标</span><span>横向组合</span><span>深底组合</span><span>纵向组合</span><span>黑白组合</span></div>`
 for(let [grp,[en,cn]] of Object.entries(directions)){
 html+=`<div class="familyline"><b>${grp}</b><strong>${en}</strong><span>${cn}</span></div>`
 for(let id of families.filter(v=>v.startsWith(grp))){
 html+=`<div class="spec-grid spec-row">${spec(id)}${pair(id,'light',84,'w')}${pair(id,'light',63)}${pair(id,'dark',63)}${pair(id,'light',34,'v')}${stack(id,29)}</div>`
 }}
 html+=label('字重与字距校准','仅用 B1 · Inter 展示变量，均不额外修正字偶距')
 html+=`<div class="calibrations">${[['W500','Medium · 500'],['W600','Semibold · 600'],['W700','Bold · 700'],['T0','−0.024 em'],['T1','0 em'],['T2','+0.024 em']].map(([id,txt])=>`<div>${words(id,54)}<small>${txt}</small></div>`).join('')}</div>`
 html+=label('定制研究','左侧为原字体，右侧为局部字形试验　 /　 同字高、同字重')
 html+=`<div class="detail-grid">${[['A1','E1','V · A','放宽 V 的开口，收窄平底。A 的内白留出短平顶，横画下移。'],['A2','E2','N · E · S','调整 N 的斜画连接，缩短 E 的中横，给 S 的两个端部加入斜切。']].map(([id,e,chars,txt])=>`<div><div class="before">${words(id,80)}${icon('arrow-right',35)}${words(e,80)}</div><div class="detail-txt"><b>${id} → ${e}　 /　 ${chars}</b><p>${txt}</p></div></div>`).join('')}</div>`
 return border(2,html,'按大写 E 的字高对齐　 ·　 标注全局字距，字偶微调另表记录')
}
function githubCard(id){
 return `<div class="github" data-theme="dark">${field('web')}<div>${lockup(id,47,'dark')}<p>Where paths converge.</p></div></div>`
}
function mobileHeader(id){
 return `<div class="mobile" data-theme="dark"><div class="phone-status"><b>9:41</b><span>5G　▰</span></div><div class="mobilebar">${icon('panel-left',21)}${lockup(id,16,'dark')}${icon('plus',22)}</div><div class="mobilebody"><b>Workspace</b><small>orbit-api</small></div></div>`
}
function docsHeader(id){
 return `<div class="docs"><div>${lockup(id,19)}<em>/</em><span>Docs</span><div class="spacer"></div>${icon('search',20)}</div><p>Getting started</p><b>Quickstart</b></div>`
}
function crop(id,type){
 current=id
 const nav=type==='nav'
 return `<div class="cut ${type}">${nav?website('light'):bench('dark')}</div>`
}
function scene(id){
 current=id
 return `<div class="brand-scene"><div class="app-id">${spec(id)}<span>${directions[id[0]][0]}</span></div>
 <div class="app-top">${fit(website('light'),1880,815,940)}</div>
 <div class="apps-titles"><span>01　官网导航</span><span>02　桌面客户端</span></div>
 <div class="app-pair">${crop(id,'nav')}${crop(id,'desktop')}</div>
 <div class="apps-titles"><span>03　移动端</span><span>04　技术文档</span></div>
 <div class="app-pair">${mobileHeader(id)}${docsHeader(id)}</div>
 <div class="apps-titles"><span>05　GitHub 项目展示</span></div>
 ${githubCard(id)}</div>`
}
const sheetThree=()=>border(3,`<div class="apps-grid">${applications.map(scene).join('')}</div>`,'官网首屏与工作台沿用 V8.3　 ·　 导航局部放大　 ·　 产品界面字体保持 Inter')
function finalist(id){
 const [label,why,risk]=profiles[id]
 return `<div class="finalcol"><div class="candidate-head">${spec(id)}<p>${directions[id[0]][0]}</p></div>
 ${pair(id,'light',119,'w')}${pair(id,'light',88)}${pair(id,'dark',88)}
 ${pair(id,'light',64,'v')}${stack(id,44)}
 <div class="minis">${[24,16,12].map(h=>`<div><small>${h} px</small>${lockup(id,h)}${lockup(id,h,'dark')}</div>`).join('')}</div>
 <div class="reason"><h3>推荐依据</h3><p>${why}</p><h3>需要复核</h3><p>${risk}</p></div>
 </div>`
}
const sheetFour=()=>border(4,`<div class="three">${finalists.map(finalist).join('')}</div>`,'同一大写高度　 ·　 小样标注 CSS 字高，PNG 为 2×　 ·　 待确认')
