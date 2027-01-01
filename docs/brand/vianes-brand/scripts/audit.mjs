import {linear,encode,contrast,delta} from './color.mjs'
// Machado, Oliveira & Fernandes (2009), severity 1, linear sRGB.
const matrices={
 protanopia:[[.152286,1.052583,-.204868],[.114503,.786281,.099216],[-.003882,-.048116,1.051998]],
 deuteranopia:[[.367322,.860646,-.227968],[.280085,.672501,.047413],[-.011820,.042940,.968881]]
}
const simulate=(hex,m)=>encode(m.map(row=>row.reduce((s,c,i)=>s+c*linear(hex)[i],0)))
export function audit(themes){
 const checks=[],avoid=[],disabled=[],simulation={},differences={}
 for(const [theme,t] of Object.entries(themes)){
  const pair=(name,fg,bg,min=4.5,kind='text',list=checks,fix='')=>{
   if(!t[fg]||!t[bg])throw Error('Missing '+fg+' / '+bg)
   const ratio=contrast(t[fg],t[bg])
   list.push({theme,name,kind,foreground:fg,background:bg,fg:t[fg],bg:t[bg],ratio:+ratio.toFixed(5),minimum:min,pass:min?ratio>=min:null,...(fix?{fix}:{})})
  }
  const ui=(name,fg,bg)=>pair(name,fg,bg,3,'nonText')
  const comp=(k)=>'component.'+k
  for(const bg of ['canvas','panel','elevated','overlay','code','selected','hover']){
   for(const fg of ['primary','secondary','muted','link'])pair('文字 · '+fg,'text.'+fg,'surface.'+bg)
   ui('焦点环','action.focusRing','surface.'+bg)
   ui('必要边界','border.strong','surface.'+bg)
  }
  for(const key of ['primaryButton','secondaryButton']){
   const c=comp(key)+'.'
   for(const s of ['background','hover','pressed']){
    pair(key+' · '+s,c+'text',c+s)
    if(key==='primaryButton')for(const bg of ['canvas','panel','elevated','overlay'])ui('主操作边缘 · '+s,c+s,'surface.'+bg)
    else ui('次操作边缘 · '+s,c+'border',c+s)
   }
   pair(key+' · disabled',c+'disabledText',c+'disabledBackground',null,'inactive',disabled,'仅用于不可用控件，操作原因另用正常文字说明')
  }
  for(const name of ['text','placeholder'])pair('输入框 · '+name,comp('input.'+name),comp('input.background'))
  for(const name of ['border','hover','focus','error'])ui('输入框 · '+name,comp('input.'+name),comp('input.background'))
  for(const p of ['navigationItem','selectionHighlight']){
   const a=p==='navigationItem'
   const bg=comp(p+(a?'.selected':'.background'))
   pair('选中项',comp(p+(a?'.selectedText':'.text')),bg)
   ui('选中标记',comp(p+(a?'.indicator':'.edge')),bg)
  }
  for(const k of ['agentCard','taskCard']){
   for(const field of ['title','detail'])for(const s of ['selected','background'])pair(k+' · '+field,comp(k+'.'+field),comp(k+'.'+s))
   ui('选中边缘',comp(k+'.indicator'),comp(k+'.selected'))
  }
  for(const k of ['title','body'])pair('对话框 · '+k,comp('dialog.'+k),comp('dialog.background'))
  pair('工具提示',comp('tooltip.text'),comp('tooltip.background'))
  pair('活动标签',comp('tab.active'),'surface.canvas')
  ui('标签下划线',comp('tab.indicator'),'surface.canvas')
  ui('进度条',comp('progressIndicator.value'),comp('progressIndicator.track'))
  pair('官网标题','action.primary','surface.canvas',3,'largeText')
  pair('官网强调色与品牌浅底','action.primary','brand.surface',3,'largeText')
  pair('标准主色上的文字','brand.onPrimary','brand.primary')
  for(const k of ['success','warning','error','info','running']){
   const a=comp('statusBadge.'+k+'.')
   pair('徽标 · '+k,a+'foreground',a+'background')
   ui('徽标边缘 · '+k,a+'border',a+'background')
   for(const s of ['canvas','panel','elevated','selected']){
    pair('状态 · '+k,a+'foreground','surface.'+s)
    ui('状态边缘 · '+k,a+'border','surface.'+s)
   }
  }
  const areas={action:'action.primary',success:'status.success.foreground',warning:'status.warning.foreground',error:'status.error.foreground',info:'status.info.foreground',running:'status.running.foreground'}
  const sims={original:Object.fromEntries(Object.entries(areas).map(([k,v])=>[k,t[v]]))}
  for(const [m,mat] of Object.entries(matrices))sims[m]=Object.fromEntries(Object.entries(sims.original).map(([k,h])=>[k,simulate(h,mat)]))
  simulation[theme]=sims
  differences[theme]=Object.fromEntries(Object.entries(sims).map(([m,o])=>[m,Object.fromEntries(['action-warning','success-error','action-error','running-warning','running-info'].map(key=>[key,+delta(...key.split('-').map(k=>o[k])).toFixed(4)]))]))
  if(theme==='dark')pair('深色画布直接用品牌主色作正文','brand.primary','surface.canvas',4.5,'avoid',avoid,'使用 text.link 或 brand.accent')
  else pair('白底使用杏橙正文','brand.accent','surface.canvas',4.5,'avoid',avoid,'使用 text.link 或 brand.primary')
  pair('白字置于杏橙按钮','brand.white','brand.accent',4.5,'avoid',avoid,'杏橙底使用 color.neutral.950')
  pair('把分隔线用作必要边界','border.default','surface.canvas',3,'avoid',avoid,'替换为 border.strong')
  if(theme==='light') pair('暖浅底上的主色小字','brand.primary','brand.warmLight',4.5,'avoid',avoid,'使用 text.selected 或 text.link')
 }
 return {version:'8.3',method:'WCAG 2.2 sRGB · unrounded thresholds',checks,avoid,disabled,simulation,differences,summary:{tested:checks.length,passed:checks.filter(c=>c.pass).length,failed:checks.filter(c=>!c.pass).length}}
}
