import {Resvg} from '@resvg/resvg-js'
import fs from 'node:fs'
import path from 'node:path'
const jobs=JSON.parse(fs.readFileSync(0,'utf8'))
for(const {name,source,w,h} of jobs){
 let xml=source.startsWith('<')?source:fs.readFileSync(source,'utf8')
 // Pixel-aligned canvas with uniform viewBox fit, including non-square lockups.
 xml=xml.replace(/width="[^"]+" height="[^"]+"/,'width="'+w+'" height="'+h+'"')
 let out=new Resvg(xml,{font:{loadSystemFonts:false}}).render()
 if(out.width!==w||out.height!==h)throw Error(name)
 fs.mkdirSync(path.dirname(name),{recursive:true})
 fs.writeFileSync(name,out.asPng())
}
