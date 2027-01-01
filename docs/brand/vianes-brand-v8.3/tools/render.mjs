// Optional PNG renderer. Install Playwright and Chromium locally before running.
import {chromium} from 'playwright'
import {fileURLToPath} from 'node:url'
const browser=await chromium.launch({headless:true})
try {
 const page=await browser.newPage({viewport:{width:1560,height:1000},deviceScaleFactor:2})
 const errors=[]
 page.on('pageerror',e=>errors.push(e.message))
 page.on('requestfailed',r=>errors.push(r.url()))
 for(const sheet of ['color-system','logo-usage','light-theme','dark-theme','component-states']){
  await page.goto(new URL('../preview/index.html?sheet='+sheet,import.meta.url).href)
  await page.evaluate(async()=>{await document.fonts.ready;await Promise.all([...document.images].map(img=>img.decode()))})
  if(errors.length||!(await page.locator('.folio').count()))throw Error('Render failed: '+errors.join(', '))
  await page.screenshot({path:fileURLToPath(new URL('../previews/'+sheet+'.png',import.meta.url)),fullPage:true})
 }
} finally {await browser.close()}
