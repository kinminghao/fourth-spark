import fs from 'node:fs'
import {chromium} from 'playwright-core'
import {pathToFileURL} from 'node:url'
const browser=await chromium.launch({headless:true,executablePath:process.env.BROWSER_EXE})
const errors=[]
try{
const page=await browser.newPage({viewport:{width:1200,height:850},deviceScaleFactor:2})
page.on('pageerror',e=>errors.push(e.message))
page.on('requestfailed',r=>errors.push(r.url()))
const open=async f=>{
 await page.goto(pathToFileURL(f).href)
 await page.evaluate(async()=>{await document.fonts.ready;await Promise.all([...document.images].map(i=>i.decode()))})
 if(errors.length)throw Error(errors.join(' / '))
}
await open('guidelines/manual.html')
const over=await page.evaluate(()=>[...document.querySelectorAll('.folio')].map(f=>Math.round(f.lastElementChild.getBoundingClientRect().bottom-f.parentNode.querySelector('.colophon').getBoundingClientRect().top)))
console.log('Content relative to footer:',over)
const boards=JSON.parse(fs.readFileSync('preview/boards/index.json','utf8'))
for(let {page:n,file} of Object.values(boards))await page.locator('.page').nth(n-1).screenshot({path:'preview/boards/'+file})
await page.pdf({path:'guidelines/Vianes-Brand-Guidelines-v1.0.pdf',printBackground:true,preferCSSPageSize:true,tagged:true})
if(!process.argv.includes('--draft')){
 if(over.some(v=>v>0))throw Error('Manual overflow')
 await open('preview/index.html')
 for(let button of await page.locator('[data-tab]').all()){
  await button.click()
  await page.evaluate(async()=>Promise.all([...document.images].map(i=>i.decode())))
 }
 await page.locator('[data-tab="assets"]').click()
 await page.locator('#search').fill('vianes-mark-accent.svg')
 if(await page.locator('#items a').count()!==1)throw Error('asset filter')
 for(const width of [390,1280]){
  await page.setViewportSize({width,height:850})
  for(const tab of await page.locator('[data-tab]').all()){
   await tab.click()
   if(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth))throw Error('overflow '+width)
  }
 }
 if(errors.length)throw Error(errors.join(' / '))
 await open('marketing/app-stores/editor.html')
 await page.locator('input').setInputFiles('marketing/website/open-graph.png')
 await page.waitForSelector('button:enabled',{timeout:5000})
 const download=page.waitForEvent('download',{timeout:5000})
 await page.locator('button').click()
 if((await download).suggestedFilename()!=='mac.png')throw Error('editor')
 console.log('Preview + screenshot editor OK')
}
}finally{await browser.close()}
