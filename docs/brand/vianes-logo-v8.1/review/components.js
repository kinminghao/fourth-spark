const byID=id=>palettes.find(p=>p.id===id)||palettes[0]
const roles=['primary','secondary','accent','deep','light','neutral']
const cap=s=>s[0].toUpperCase()+s.slice(1)
const icon=(name,n=18)=>{if(!uiIcons[name])throw new Error('Missing icon '+name);return `<svg width="${n}" height="${n}" class="ui-icon" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round">${uiIcons[name]}</svg>`}
let seq=0
function mark(n,mode='mono',surface='light'){
 const id='v'+(++seq),dark=surface==='deep',solid=surface==='brand'
 const base=solid?'#fff':dark?'var(--accent)':'var(--primary)'
 const first=solid?'var(--light)':dark?'#fff':'var(--left-ink,var(--deep))'
 const tint=solid?'#fff':dark?'var(--accent)':'var(--primary)'
 let fill=mode==='gradient'?'url(#'+id+')':mode==='duo'?tint:base
 return logoSVG.replace('width="512" height="512"',`class="mark" aria-label="VIANES C3" width="${n}" height="${n}"`).replace('#000000',fill)
 .replace('id="left"',`data-part="left"${mode==='duo'?' fill="'+first+'"':''}`).replace('id="sweep"','data-part="sweep"')
 .replace('</title>','</title>'+(mode==='gradient'?`<defs><linearGradient id="${id}" x1="0%" y1="0%" x2="100%" y2="62%" gradientUnits="userSpaceOnUse"><stop stop-color="${solid?'var(--light)':dark?'#fff':'var(--secondary)'}"/><stop offset="1" stop-color="${solid?'#fff':dark?'var(--accent)':'var(--primary)'}"/></linearGradient></defs>`:''))
}
const lock=(n,mode='mono',surface='light')=>`<div class="lock" style="font-size:${n}px;gap:${n*.29}px">${mark(n*1.38,mode,surface)}VIANES</div>`
function fit(body,w,h,target){
 return `<div class="fit" style="width:${target}px;height:${target*h/w}px"><div style="width:${w}px;height:${h}px;transform:scale(${target/w})">${body}</div></div>`
}
function field(kind){
 const promo=kind==='promo'
 return `<svg class="field" viewBox="0 0 1100 520" fill="none" preserveAspectRatio="none" aria-hidden="true">${Array.from({length:36},(_,i)=>{
 let t=i/35
 let d=promo?`M -60 ${600-t*166} C 350 ${655-320*t} 495 ${158+510*t} 1160 ${3+330*t}`:`M -30 ${493+t*70} C 340 ${480-t*340} 580 ${255+380*t} 1120 ${-200+t*285}`
 return `<path d="${d}" stroke="var(--${promo?'accent':'primary'})" opacity="${promo?.18+.53*(1-t):.12+t*.15}" stroke-width="${promo?1.25:1.35}"/>`}).join('')}</svg>`
}
function promo(mode='mono'){
 return `<div class="promo">${field('promo')}<div class="promo-type"><strong>VIANES</strong><div>Where paths converge.</div></div><div class="big-mark">${mark(394,mode,'deep')}</div></div>`
}
function logoGrid(){
 return `<div class="marks">${[['mono','light','Mono'],['duo','light','Two-tone'],['duo','deep','Reverse'],['lock','light','Lockup']].map(([mode,s,l])=>`<div class="logo-box ${s} ${mode}">${mode==='lock'?lock(43,'duo'):mark(197,mode,s)}<span>${l}</span></div>`).join('')}</div>`
}
function swatches(p,copy=false){
 return `<div class="swatches">${roles.map(r=>`<${copy?'button':'div'} class="swatch" ${copy?'data-copy="'+p[r]+'" title="复制 '+p[r]+'"':''}><div style="background:var(--${r})"></div><aside><strong>${cap(r)}</strong><span>${p[r]}</span></aside></${copy?'button':'div'}>`).join('')}</div>`
}
function appIcons(surface='light',mode='mono',print=false){
 const vs=surface==='deep'?'deep':'light'
 const shapes=[['mac','macOS'],['win','Windows'],['ios','iOS'],['android','Android'],['fav','Favicon']]
 return `<div class="apps ${surface}"><div class="icons">${shapes.map(([k,label])=>{
 let inner=k==='win'||k==='fav'?surface:k==='mac'||k==='ios'?(surface==='brand'?'light':'brand'):(surface==='light'?'deep':'light')
 return `<div class="platform"><div class="platform-tile"><div class="device ${k} ${inner}">${k==='fav'?mark(print?16:32,mode,inner)+mark(print?8:16,mode,inner):mark(k==='win'?86:72,mode,inner)}</div></div><span>${label}</span></div>`}).join('')}</div></div>`
}
const agentList=[['Atlas','box','API schema','Completed','01:26','ok'],['Nova','code-xml','Client SDK','Running','02:18','go'],['Echo','square-terminal','Integration tests','Running','00:52','go']]
const avatar=(j,n=20)=>`<span class="ava a${j}">${icon(agentList[j][1],n)}</span>`
function tracks(){
 return `<svg viewBox="0 0 560 64" width="100%" height="64" fill="none" aria-hidden="true">
 <path d="M5 32H555 M5 12H555 M5 52H555" stroke="var(--line)" stroke-dasharray="2 5"/>
 <path d="M12 32H542 M46 32C68 32 62 12 86 12H300C320 12 313 32 338 32 M162 32C190 32 179 52 207 52H463" stroke="var(--active)" stroke-width="2.2" stroke-linecap="round"/>
 ${[[12,32],[46,32],[162,32],[338,32],[284,12],[542,32],[463,52]].map(([x,y],i)=>`<circle cx="${x}" cy="${y}" r="${i>=5?5:3.6}" fill="var(--${i===4?'success':'active'})" stroke="var(--elevated)" stroke-width="1.5"/>`).join('')}</svg>`
}
function bench(theme='light',mode='duo'){
 const nav=(ico,t,c='',is=false)=>`<div class="nav-item ${is?'selected':''}">${icon(ico)}${t}<small>${c}</small></div>`
 return `<div class="bench" data-theme="${theme}">
 <div class="bar">${lock(18,mode,theme==='dark'?'deep':'light')}<i></i>${icon('panel-left',19)}<b>Workspace</b> ${icon('chevron-right',14)}<strong>orbit-api</strong><div class="spacer"></div><div class="search">${icon('search',16)}Search <kbd>⌘ K</kbd></div>${icon('panel-right',19)}<span class="new">${icon('plus',17)}New task</span></div>
 <div class="workspace">
 <div class="rail">${nav('inbox','Inbox','3')}${nav('layers','All tasks','12')}${nav('git-pull-request','Pull requests','4')}
 <div class="rail-t">Projects ${icon('plus',16)}</div>${nav('folder','orbit-api','5',true)}${nav('folder','orbit-web','4')}${nav('folder','infra-tools','3')}
 <div class="rail-t">Agents ${icon('plus',16)}</div>${agentList.map(([a,b,c,d,e,k],i)=>`<div class="nav-item">${avatar(i,15)}${a}<small><i class="dot ${k}"></i></small></div>`).join('')}
 <div class="spacer"></div>${nav('settings','Settings')}<div class="account"><b>JL</b>J. Lin ${icon('chevrons-up-down',15)}</div></div>
 <div class="work"><div class="tasknav"><span>Tasks</span>${icon('chevron-right',15)} ORB-248 <div class="spacer"></div>${icon('git-branch',17)} feat/events ${icon('ellipsis')}</div>
 <h2>Stream task events</h2><div class="tabs"><b>Overview</b>Activity<span>Changes <small>6</small></span></div>
 <div class="subheading">Parallel agents <span class="count">3</span><div class="spacer"></div><span class="time">${icon('clock-3',15)} 02:18</span></div>
 <div class="runners">${agentList.map(([a,b,c,d,e,k],i)=>`<div class="run ${i===1?'focus':''}"><div>${avatar(i,19)}<strong>${a}</strong></div><p>${c}</p><div class="status ${k}">${icon(k==='ok'?'circle-check':'refresh-cw',14)}${d}<time>${e}</time></div></div>`).join('')}</div>
 <div class="trace">${tracks()}</div>
 <div class="subheading">Execution log<div class="spacer"></div>${icon('list-filter',17)}${icon('ellipsis',17)}</div>
 <div class="log">${[['10:24:06','Atlas','Published the event schema'],['10:24:18','Nova','Updated src/client/stream.ts'],['10:24:32','Echo','Running 24 integration tests']].map(([h,a,d],j)=>`<div><time>${h}</time>${avatar(j,15)}<b>${a}</b>${d}</div>`).join('')}</div>
 <div class="input">${icon('plus')}Send a message to the team…<div class="spacer"></div><b>${icon('arrow-up',18)}</b></div></div>
 <div class="detail"><h3>Task details ${icon('ellipsis',17)}</h3>
 ${[['Status','In progress'],['Owner','J. Lin'],['Device','Studio · 01'],['Priority','High']].map(([k,v],i)=>`<div class="prop"><span>${k}</span><b>${i===0?'<i class="dot go"></i>':i===3?icon('triangle-alert',15):''}${v}</b></div>`).join('')}
 <hr><h3>Checklist <span>2 / 3</span></h3><div class="progress"><i></i></div>
 ${['Define event types','Expose stream API','Verify reconnects'].map((v,i)=>`<div class="checkline ${i<2?'done':''}">${icon(i<2?'circle-check':'circle-dashed',16)}${v}</div>`).join('')}
 <hr><h3>Changes <span>6 files</span></h3>${[['events.ts',32,5],['stream.ts',48,8],['stream.test.ts',61,2]].map(([v,a,r])=>`<div class="file">${icon('file-code-2',16)}${v}<div class="spacer"></div><span>+${a}</span><em>−${r}</em></div>`).join('')}
 <div class="review">${icon('git-pull-request',16)} Review changes</div></div></div>
 <div class="statusbar">${icon('git-branch',14)} feat/events <span>·</span> ${icon('monitor',14)} Studio · 01 <div class="spacer"></div> ${icon('circle-x',14)} 0 errors ${icon('triangle-alert',14)} 1 warning <i class="dot ok"></i> Connected</div></div>`
}
function website(theme='light',mode='duo'){
 let dark=theme==='dark'
 return `<div class="website" data-theme="${theme}"><nav>${lock(32,mode,dark?'deep':'light')}<div class="spacer"></div>Product　 Documentation　 Changelog <div class="navbutton">Download ${icon('arrow-up-right',21)}</div></nav><div class="wash">${field('web')}</div><div class="site-copy"><h1>Where paths<br><span>converge.</span></h1><p>A unified workspace for agentic development.</p><div class="actions"><div>${icon('download',25)} Download</div><div>${icon('book-open',25)} Documentation</div></div></div><div class="showcase">${fit(bench(theme,mode),1240,800,910)}</div></div>`
}
const strip=(n,t,en)=>`<div class="strip"><b>${n}</b><strong>${t}</strong><span>${en}</span></div>`
const foot=()=>`<footer class="folio">VIANES　 /　 Dynamic Convergence <span>C3 Refined　　 ·　　 色彩方向评审　　 /　　 V8.1</span></footer>`
const header=(text,right)=>`<div class="folio top"><b>VIANES</b><em>/</em>${text}<span>${right}　　/　　V8.1</span></div>`
const chip=p=>`<div class="chip" style="background:var(--primary)">${p.id}</div>`
function board(p){
 return `<article class="paper" data-palette="${p.id}">${header('Brand color study','色彩与应用探索')}<div class="board-title">${chip(p)}<h1>${p.name}</h1><strong>${p.cn}</strong><span>${p.primary}</span></div>
 <div class="pair">${promo()}${logoGrid()}</div>
 <div class="swatch-block">${swatches(p)}</div>
 ${strip('01','官网首屏','Website')}${website()}
 ${strip('02','多智能体研发工作台','Light　 /　 Dark')}<div class="pair benches">${fit(bench('light'),1240,800,930)}${fit(bench('dark'),1240,800,930)}</div>
 ${strip('03','应用图标','Light　 /　 Deep　 /　 Primary')}
 <div class="icon-row">${['light','deep','brand'].map(s=>appIcons(s,'mono',true)).join('')}</div>
 ${foot()}</article>`
}
function comparison(simple=false){
 return `<article class="compare ${simple?'simple':'full'}">${header(simple?'Logo & app icons':'Color directions',simple?'标识与图标对比':'品牌应用横向对比')}
 <div class="matrix">${palettes.map(p=>`<div class="col" data-palette="${p.id}">
 <div class="col-title">${chip(p)}<div><strong>${p.name}</strong><span>${p.cn}</span></div></div>
 ${simple?'':`<div class="bar-color brand"><b>Primary</b>${p.primary}</div>`}
 <div class="col-mark">${mark(simple?248:157)}</div>
 <div class="col-mark light">${mark(simple?248:157,'duo')}</div>
 <div class="col-mark deep">${mark(simple?248:157,'duo','deep')}</div>
 ${simple?['light','deep','brand'].map(s=>fit(appIcons(s,'mono',false),610,226,472)).join(''):`<div class="mini-device">${fit(appIcons('light','mono',false),610,226,472)}</div>
 ${fit(website(),1880,815,472)}${fit(bench('light'),1240,800,472)}${fit(bench('dark'),1240,800,472)}`}
 </div>`).join('')}</div>
 <div class="compare-note">${simple?'白底单色　 /　 浅底双色　 /　 深底双色　　 ·　　 三种图标背景均沿用相同容器':'标识与图标　 /　 官网首屏　 /　 浅色工作台　 /　 深色工作台'}<span>VIANES　　 ·　　 C3 Refined</span></div></article>`
}
