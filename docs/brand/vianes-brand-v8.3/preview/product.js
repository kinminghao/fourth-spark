const uiIcons = {
  "search": "<path d=\"m21 21-4.34-4.34\" /><circle cx=\"11\" cy=\"11\" r=\"8\" />",
  "plus": "<path d=\"M5 12h14\" /><path d=\"M12 5v14\" />",
  "command": "<path d=\"M15 6v12a3 3 0 1 0 3-3H6a3 3 0 1 0 3 3V6a3 3 0 1 0-3 3h12a3 3 0 1 0-3-3\" />",
  "inbox": "<polyline points=\"22 12 16 12 14 15 10 15 8 12 2 12\" /><path d=\"M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11\" />",
  "layers": "<path d=\"M12.83 2.18a2 2 0 0 0-1.66 0L2.6 6.08a1 1 0 0 0 0 1.83l8.58 3.91a2 2 0 0 0 1.66 0l8.58-3.9a1 1 0 0 0 0-1.83z\" /><path d=\"M2 12a1 1 0 0 0 .58.91l8.6 3.91a2 2 0 0 0 1.65 0l8.58-3.9A1 1 0 0 0 22 12\" /><path d=\"M2 17a1 1 0 0 0 .58.91l8.6 3.91a2 2 0 0 0 1.65 0l8.58-3.9A1 1 0 0 0 22 17\" />",
  "git-pull-request": "<circle cx=\"18\" cy=\"18\" r=\"3\" /><circle cx=\"6\" cy=\"6\" r=\"3\" /><path d=\"M13 6h3a2 2 0 0 1 2 2v7\" /><line x1=\"6\" x2=\"6\" y1=\"9\" y2=\"21\" />",
  "git-branch": "<path d=\"M15 6a9 9 0 0 0-9 9V3\" /><circle cx=\"18\" cy=\"6\" r=\"3\" /><circle cx=\"6\" cy=\"18\" r=\"3\" />",
  "folder": "<path d=\"M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z\" />",
  "folder-closed": "<path d=\"M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z\" /><path d=\"M2 10h20\" />",
  "chevron-down": "<path d=\"m6 9 6 6 6-6\" />",
  "chevron-right": "<path d=\"m9 18 6-6-6-6\" />",
  "check": "<path d=\"M20 6 9 17l-5-5\" />",
  "circle-check": "<circle cx=\"12\" cy=\"12\" r=\"10\" /><path d=\"m16 9-5.5 5.5L8 12\" />",
  "circle-alert": "<circle cx=\"12\" cy=\"12\" r=\"10\" /><line x1=\"12\" x2=\"12\" y1=\"8\" y2=\"12\" /><line x1=\"12\" x2=\"12.01\" y1=\"16\" y2=\"16\" />",
  "triangle-alert": "<path d=\"m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3\" /><path d=\"M12 9v4\" /><path d=\"M12 17h.01\" />",
  "circle-x": "<circle cx=\"12\" cy=\"12\" r=\"10\" /><path d=\"m15 9-6 6\" /><path d=\"m9 9 6 6\" />",
  "refresh-cw": "<path d=\"M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8\" /><path d=\"M21 3v5h-5\" /><path d=\"M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16\" /><path d=\"M8 16H3v5\" />",
  "ellipsis": "<circle cx=\"12\" cy=\"12\" r=\"1\" /><circle cx=\"19\" cy=\"12\" r=\"1\" /><circle cx=\"5\" cy=\"12\" r=\"1\" />",
  "list-filter": "<path d=\"M2 5h20\" /><path d=\"M6 12h12\" /><path d=\"M9 19h6\" />",
  "columns-2": "<rect width=\"18\" height=\"18\" x=\"3\" y=\"3\" rx=\"2\" /><path d=\"M12 3v18\" />",
  "panel-left": "<rect width=\"18\" height=\"18\" x=\"3\" y=\"3\" rx=\"2\" /><path d=\"M9 3v18\" />",
  "panel-right": "<rect width=\"18\" height=\"18\" x=\"3\" y=\"3\" rx=\"2\" /><path d=\"M15 3v18\" />",
  "settings": "<path d=\"M9.671 4.136a2.34 2.34 0 0 1 4.659 0 2.34 2.34 0 0 0 3.319 1.915 2.34 2.34 0 0 1 2.33 4.033 2.34 2.34 0 0 0 0 3.831 2.34 2.34 0 0 1-2.33 4.033 2.34 2.34 0 0 0-3.319 1.915 2.34 2.34 0 0 1-4.659 0 2.34 2.34 0 0 0-3.32-1.915 2.34 2.34 0 0 1-2.33-4.033 2.34 2.34 0 0 0 0-3.831A2.34 2.34 0 0 1 6.35 6.051a2.34 2.34 0 0 0 3.319-1.915\" /><circle cx=\"12\" cy=\"12\" r=\"3\" />",
  "terminal": "<path d=\"M12 19h8\" /><path d=\"m4 17 6-6-6-6\" />",
  "square-terminal": "<path d=\"m7 11 2-2-2-2\" /><path d=\"M11 13h4\" /><rect width=\"18\" height=\"18\" x=\"3\" y=\"3\" rx=\"2\" ry=\"2\" />",
  "clock-3": "<circle cx=\"12\" cy=\"12\" r=\"10\" /><path d=\"M12 6v6h4\" />",
  "file-code-2": "<path d=\"M4 12.15V4a2 2 0 0 1 2-2h8a2.4 2.4 0 0 1 1.706.706l3.588 3.588A2.4 2.4 0 0 1 20 8v12a2 2 0 0 1-2 2h-3.35\" /><path d=\"M14 2v5a1 1 0 0 0 1 1h5\" /><path d=\"m5 16-3 3 3 3\" /><path d=\"m9 22 3-3-3-3\" />",
  "bot": "<path d=\"M12 8V4H8\" /><rect width=\"16\" height=\"12\" x=\"4\" y=\"8\" rx=\"2\" /><path d=\"M2 14h2\" /><path d=\"M20 14h2\" /><path d=\"M15 13v2\" /><path d=\"M9 13v2\" />",
  "box": "<path d=\"M21 8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16Z\" /><path d=\"m3.3 7 8.7 5 8.7-5\" /><path d=\"M12 22V12\" />",
  "workflow": "<rect width=\"8\" height=\"8\" x=\"3\" y=\"3\" rx=\"2\" /><path d=\"M7 11v4a2 2 0 0 0 2 2h4\" /><rect width=\"8\" height=\"8\" x=\"13\" y=\"13\" rx=\"2\" />",
  "code-xml": "<path d=\"m18 16 4-4-4-4\" /><path d=\"m6 8-4 4 4 4\" /><path d=\"m14.5 4-5 16\" />",
  "file-text": "<path d=\"M6 22a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h8a2.4 2.4 0 0 1 1.704.706l3.588 3.588A2.4 2.4 0 0 1 20 8v12a2 2 0 0 1-2 2z\" /><path d=\"M14 2v5a1 1 0 0 0 1 1h5\" /><path d=\"M10 9H8\" /><path d=\"M16 13H8\" /><path d=\"M16 17H8\" />",
  "arrow-up-right": "<path d=\"M7 7h10v10\" /><path d=\"M7 17 17 7\" />",
  "arrow-right": "<path d=\"M5 12h14\" /><path d=\"m12 5 7 7-7 7\" />",
  "arrow-up": "<path d=\"m5 12 7-7 7 7\" /><path d=\"M12 19V5\" />",
  "download": "<path d=\"M12 15V3\" /><path d=\"M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4\" /><path d=\"m7 10 5 5 5-5\" />",
  "book-open": "<path d=\"M12 5v16\" /><path d=\"M20.001 19A2 2 0 0 0 22 17V5a2 2 0 0 0-1.999-2L16 3.002A5 5 0 0 0 12 5a5 5 0 0 0-4-2H4a2 2 0 0 0-2 2v12a2 2 0 0 0 1.999 2H8a5 5 0 0 1 4 2 5 5 0 0 1 4-2z\" />",
  "play": "<path d=\"M5 5a2 2 0 0 1 3.008-1.728l11.997 6.998a2 2 0 0 1 .003 3.458l-12 7A2 2 0 0 1 5 19z\" />",
  "pause": "<rect x=\"14\" y=\"3\" width=\"5\" height=\"18\" rx=\"1\" /><rect x=\"5\" y=\"3\" width=\"5\" height=\"18\" rx=\"1\" />",
  "circle-dashed": "<path d=\"M10.1 2.182a10 10 0 0 1 3.8 0\" /><path d=\"M13.9 21.818a10 10 0 0 1-3.8 0\" /><path d=\"M17.609 3.721a10 10 0 0 1 2.69 2.7\" /><path d=\"M2.182 13.9a10 10 0 0 1 0-3.8\" /><path d=\"M20.279 17.609a10 10 0 0 1-2.7 2.69\" /><path d=\"M21.818 10.1a10 10 0 0 1 0 3.8\" /><path d=\"M3.721 6.391a10 10 0 0 1 2.7-2.69\" /><path d=\"M6.391 20.279a10 10 0 0 1-2.69-2.7\" />",
  "timer": "<line x1=\"10\" x2=\"14\" y1=\"2\" y2=\"2\" /><line x1=\"12\" x2=\"15\" y1=\"14\" y2=\"11\" /><circle cx=\"12\" cy=\"14\" r=\"8\" />",
  "monitor": "<rect width=\"20\" height=\"14\" x=\"2\" y=\"3\" rx=\"2\" /><line x1=\"8\" x2=\"16\" y1=\"21\" y2=\"21\" /><line x1=\"12\" x2=\"12\" y1=\"17\" y2=\"21\" />",
  "smartphone": "<rect x=\"6\" y=\"2\" width=\"12\" height=\"20\" rx=\"2\" ry=\"2\" /><path d=\"M12 18h.01\" />",
  "globe": "<circle cx=\"12\" cy=\"12\" r=\"10\" /><path d=\"M12 2a14.5 14.5 0 0 0 0 20 14.5 14.5 0 0 0 0-20\" /><path d=\"M2 12h20\" />",
  "sun": "<circle cx=\"12\" cy=\"12\" r=\"4\" /><path d=\"M12 2v2\" /><path d=\"M12 20v2\" /><path d=\"m4.93 4.93 1.41 1.41\" /><path d=\"m17.66 17.66 1.41 1.41\" /><path d=\"M2 12h2\" /><path d=\"M20 12h2\" /><path d=\"m6.34 17.66-1.41 1.41\" /><path d=\"m19.07 4.93-1.41 1.41\" />",
  "moon": "<path d=\"M20.985 12.486a9 9 0 1 1-9.473-9.472c.405-.022.617.46.402.803a6 6 0 0 0 8.268 8.268c.344-.215.825-.004.803.401\" />",
  "expand": "<path d=\"m15 15 6 6\" /><path d=\"m15 9 6-6\" /><path d=\"M21 16v5h-5\" /><path d=\"M21 8V3h-5\" /><path d=\"M3 16v5h5\" /><path d=\"m3 21 6-6\" /><path d=\"M3 8V3h5\" /><path d=\"M9 9 3 3\" />",
  "x": "<path d=\"M18 6 6 18\" /><path d=\"m6 6 12 12\" />",
  "copy": "<rect width=\"14\" height=\"14\" x=\"8\" y=\"8\" rx=\"2\" ry=\"2\" /><path d=\"M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2\" />",
  "check-check": "<path d=\"M18 6 7 17l-5-5\" /><path d=\"m22 10-7.5 7.5L13 16\" />",
  "grid-2x2": "<path d=\"M12 3v18\" /><path d=\"M3 12h18\" /><rect x=\"3\" y=\"3\" width=\"18\" height=\"18\" rx=\"2\" />",
  "palette": "<path d=\"M12 22a1 1 0 0 1 0-20 10 9 0 0 1 10 9 5 5 0 0 1-5 5h-2.25a1.75 1.75 0 0 0-1.4 2.8l.3.4a1.75 1.75 0 0 1-1.4 2.8z\" /><circle cx=\"13.5\" cy=\"6.5\" r=\".5\" fill=\"currentColor\" /><circle cx=\"17.5\" cy=\"10.5\" r=\".5\" fill=\"currentColor\" /><circle cx=\"6.5\" cy=\"12.5\" r=\".5\" fill=\"currentColor\" /><circle cx=\"8.5\" cy=\"7.5\" r=\".5\" fill=\"currentColor\" />",
  "maximize-2": "<path d=\"M15 3h6v6\" /><path d=\"m21 3-7 7\" /><path d=\"m3 21 7-7\" /><path d=\"M9 21H3v-6\" />",
  "panels-top-left": "<rect width=\"18\" height=\"18\" x=\"3\" y=\"3\" rx=\"2\" /><path d=\"M3 9h18\" /><path d=\"M9 21V9\" />",
  "list": "<path d=\"M3 5h.01\" /><path d=\"M3 12h.01\" /><path d=\"M3 19h.01\" /><path d=\"M8 5h13\" /><path d=\"M8 12h13\" /><path d=\"M8 19h13\" />",
  "rocket": "<path d=\"M12 15v5s3.03-.55 4-2c1.08-1.62 0-5 0-5\" /><path d=\"M4.5 16.5c-1.5 1.26-2 5-2 5s3.74-.5 5-2c.71-.84.7-2.13-.09-2.91a2.18 2.18 0 0 0-2.91-.09\" /><path d=\"M9 12a22 22 0 0 1 2-3.95A12.88 12.88 0 0 1 22 2c0 2.72-.78 7.5-6 11a22.4 22.4 0 0 1-4 2z\" /><path d=\"M9 12H4s.55-3.03 2-4c1.62-1.08 5 .05 5 .05\" />",
  "chevrons-up-down": "<path d=\"m7 15 5 5 5-5\" /><path d=\"m7 9 5-5 5 5\" />",
  "network": "<rect x=\"16\" y=\"16\" width=\"6\" height=\"6\" rx=\"1\" /><rect x=\"2\" y=\"16\" width=\"6\" height=\"6\" rx=\"1\" /><rect x=\"9\" y=\"2\" width=\"6\" height=\"6\" rx=\"1\" /><path d=\"M5 16v-3a1 1 0 0 1 1-1h12a1 1 0 0 1 1 1v3\" /><path d=\"M12 12V8\" />",
  "cpu": "<path d=\"M12 20v2\" /><path d=\"M12 2v2\" /><path d=\"M17 20v2\" /><path d=\"M17 2v2\" /><path d=\"M2 12h2\" /><path d=\"M2 17h2\" /><path d=\"M2 7h2\" /><path d=\"M20 12h2\" /><path d=\"M20 17h2\" /><path d=\"M20 7h2\" /><path d=\"M7 20v2\" /><path d=\"M7 2v2\" /><rect x=\"4\" y=\"4\" width=\"16\" height=\"16\" rx=\"2\" /><rect x=\"8\" y=\"8\" width=\"8\" height=\"8\" rx=\"1\" />",
  "chevrons-right": "<path d=\"m6 17 5-5-5-5\" /><path d=\"m13 17 5-5-5-5\" />",
  "info": "<circle cx=\"12\" cy=\"12\" r=\"10\" /><path d=\"M12 16v-4\" /><path d=\"M12 8h.01\" />"
};
const icon=(name,n=18)=>{if(!uiIcons[name])throw new Error('Missing icon '+name);return `<svg width="${n}" height="${n}" class="ui-icon" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round">${uiIcons[name]}</svg>`}
const mark=(n,mode,surface)=>`<img class="mark" width="${n}" height="${n}" src="../logo/${surface==='deep'?'dark-background':'brand-primary'}.svg" alt="">`
const lock=(n,mode='mono',surface='light')=>`<div class="lock" style="font-size:${n}px;gap:${n*.29}px">${mark(n*1.38,mode,surface)}VIANES</div>`
function fit(body,w,h,target){
 return `<div class="fit" style="width:${target}px;height:${target*h/w}px"><div style="width:${w}px;height:${h}px;transform:scale(${target/w})">${body}</div></div>`
}
function field(kind){
 const promo=kind==='promo'
 return `<svg class="field" viewBox="0 0 1100 520" fill="none" preserveAspectRatio="none" aria-hidden="true">${Array.from({length:36},(_,i)=>{
 let t=i/35
 let d=promo?`M -60 ${600-t*166} C 350 ${655-320*t} 495 ${158+510*t} 1160 ${3+330*t}`:`M -30 ${493+t*70} C 340 ${480-t*340} 580 ${255+380*t} 1120 ${-200+t*285}`
 return `<path d="${d}" stroke="var(--${promo?'brand-accent':'brand-mark'})" opacity="${promo?.18+.53*(1-t):.12+t*.15}" stroke-width="${promo?1.25:1.35}"/>`}).join('')}</svg>`
}
const agentList=[['Atlas','box','API schema','Completed','01:26','ok'],['Nova','code-xml','Client SDK','Running','02:18','go'],['Echo','square-terminal','Integration tests','Running','00:52','go']]
const avatar=(j,n=20)=>`<span class="ava a${j}">${icon(agentList[j][1],n)}</span>`
function tracks(){
 return `<svg viewBox="0 0 560 64" width="100%" height="64" fill="none" aria-hidden="true">
 <path d="M5 32H555 M5 12H555 M5 52H555" stroke="var(--border-default)" stroke-dasharray="2 5"/>
 <path d="M12 32H542 M46 32C68 32 62 12 86 12H300C320 12 313 32 338 32 M162 32C190 32 179 52 207 52H463" stroke="var(--text-link)" stroke-width="2.2" stroke-linecap="round"/>
 ${[[12,32],[46,32],[162,32],[338,32],[284,12],[542,32],[463,52]].map(([x,y],i)=>`<circle cx="${x}" cy="${y}" r="${i>=5?5:3.6}" fill="var(--${i===4?'status-success-foreground':'text-link'})" stroke="var(--surface-elevated)" stroke-width="1.5"/>`).join('')}</svg>`
}
function bench(theme='light',mode='duo'){
 const nav=(ico,t,c='',is=false)=>`<div class="nav-item ${is?'selected':''}">${icon(ico)}${t}<small>${c}</small></div>`
 return `<div class="bench" data-theme="${theme}">
 <div class="bar">${lock(18,mode,theme==='dark'?'deep':'light')}<i></i>${icon('panel-left',19)}<b>Workspace</b> ${icon('chevron-right',14)}<strong>orbit-api</strong><div class="spacer"></div><div class="search">${icon('search',16)}Search <kbd>⌘ K</kbd></div>${icon('panel-right',19)}<span class="new">${icon('plus',17)}New task</span></div>
 <div class="workspace">
 <div class="rail">${nav('inbox','Inbox','3')}${nav('layers','All tasks','12')}${nav('git-pull-request','Pull requests','4')}
 <div class="rail-t">Projects ${icon('plus',16)}</div>${nav('folder','orbit-api','5',true)}${nav('folder','orbit-web','4')}${nav('folder','infra-tools','3')}
 <div class="rail-t">Agents ${icon('plus',16)}</div>${agentList.map(([a,b,c,d,e,k],i)=>`<div class="nav-item">${avatar(i,15)}${a}<small class="${k}" aria-label="${d}">${icon(k==='ok'?'circle-check':'refresh-cw',14)}</small></div>`).join('')}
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
