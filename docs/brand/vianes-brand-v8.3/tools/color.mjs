// sRGB D65 ↔ OKLCH. The hex encoding is the delivered color of record.
export const rgb = hex => hex.slice(1).match(/../g).map(x=>parseInt(x,16))
export const linear = hex => rgb(hex).map(x=>x/255).map(x=>x<=.04045?x/12.92:((x+.055)/1.055)**2.4)
const luminance=hex=>linear(hex).reduce((s,x,i)=>s+x*[.2126,.7152,.0722][i],0)
export const contrast=(a,b)=>{const x=luminance(a),y=luminance(b);return (Math.max(x,y)+.05)/(Math.min(x,y)+.05)}
export const encode=lin=>'#'+lin.map(x=>Math.min(1,Math.max(0,x))).map(x=>Math.round(255*(x<=.0031308?12.92*x:1.055*x**(1/2.4)-.055)).toString(16).padStart(2,'0')).join('').toUpperCase()
export function lab(hex){
 const [r,g,b]=linear(hex)
 const l=Math.cbrt(.4122214708*r+.5363325363*g+.0514459929*b),m=Math.cbrt(.2119034982*r+.6806995451*g+.1073969566*b),s=Math.cbrt(.0883024619*r+.2817188376*g+.6299787005*b)
 return [.2104542553*l+.793617785*m-.0040720468*s,1.9779984951*l-2.428592205*m+.4505937099*s,.0259040371*l+.7827717662*m-.808675766*s]
}
export function lch(hex){
 const [L,a,b]=lab(hex),C=Math.hypot(a,b)
 return [L,C,C<1e-6?0:(Math.atan2(b,a)*180/Math.PI+360)%360]
}
export function toLinear([L,C,h]){
 const a=C*Math.cos(h*Math.PI/180),b=C*Math.sin(h*Math.PI/180)
 const l=(L+.3963377774*a+.2158037573*b)**3,m=(L-.1055613458*a-.0638541728*b)**3,s=(L-.0894841775*a-1.291485548*b)**3
 return [4.0767416621*l-3.3077115913*m+.2309699292*s,-1.2684380046*l+2.6097574011*m-.3413193965*s,-.0041960863*l-.7034186147*m+1.707614701*s]
}
export function fit([L,C,h]){
 let lo=0,hi=C
 for(let i=0;i<32;i++){
  const mid=(lo+hi)/2
  if(toLinear([L,mid,h]).every(x=>x>=0&&x<=1))lo=mid;else hi=mid
 }
 return encode(toLinear([L,lo,h]))
}
export const delta=(a,b)=>Math.hypot(...lab(a).map((v,i)=>v-lab(b)[i]))
