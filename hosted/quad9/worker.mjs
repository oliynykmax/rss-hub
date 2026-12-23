import { DurableObject } from "cloudflare:workers";

const source = "https://quad9.net/news/";
const logo = "https://quad9.net/icons/icon_64x64.a811cc.png";
const key = "feed-v4.xml";
const priorKey = "feed-v3.xml";
const license = "https://creativecommons.org/licenses/by-nc-sa/4.0/";
const interval = 6 * 60 * 60 * 1000;
const sel = "main.news article";
const named = {amp:"&",lt:"<",gt:">",quot:'"',apos:"'",nbsp:" ",rsquo:"’",lsquo:"‘",rdquo:"”",ldquo:"“",ndash:"–",mdash:"—",hellip:"…"};
const decode = s => s.replace(/&(#x[\da-f]+|#\d+|[a-z]+);/gi, (m,n) => {
  if (n[0] !== "#") return named[n] ?? m;
  const x = n[1].toLowerCase() === "x" ? parseInt(n.slice(2),16) : Number(n.slice(1));
  return x > 0 && x <= 0x10ffff && !(x >= 0xd800 && x <= 0xdfff) ? String.fromCodePoint(x) : "\uFFFD";
});
const xml = s => String(s).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g,"").replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&apos;"})[c]);
const clean = s => decode(s).replace(/\s+/g," ").trim();
async function readPage(url) {
  const page = await fetch(url,{redirect:"manual",signal:AbortSignal.timeout(12000),headers:{accept:"text/html","user-agent":"Quad9NewsRSS/1.0"}});
  if (!page.ok || !page.headers.get("content-type")?.includes("text/html")) throw Error("Quad9 returned "+page.status);
  const items = [];
  let current;
  const transformed = new HTMLRewriter()
    .on(sel,{element(e){const record={title:"",date:"",url:"",category:"",summary:""};current=record;e.onEndTag(()=>{items.push(record);current=null;});}})
    .on(sel+" h2",{text(t){if(current)current.title+=t.text;}})
    .on(sel+" .summary",{text(t){if(current)current.summary+=t.text;}})
    .on(sel+" time",{element(e){if(current)current.date=e.getAttribute("datetime")??"";}})
    .on(sel+" header span",{text(t){if(current)current.category+=t.text;}})
    .on(sel+" a[href]",{element(e){
      if(!current||current.url)return;
      const link=new URL(e.getAttribute("href"),source);
      if(link.origin===new URL(source).origin && /^\/news\/(?:blog|press)\/[^/]+\/?$/.test(link.pathname)){
        current.url=link.origin+link.pathname.replace(/\/?$/,"/");
      }
    }}).transform(page);
  const stream=transformed.body.getReader();
  let total=0;
  while(true){
    const {value,done}=await stream.read();
    if(done)break;
    total+=value.byteLength;
    if(total>2_000_000){await stream.cancel();throw Error("Quad9 response too large");}
  }
  if(!items.length)throw Error("No Quad9 news cards matched");
  return items.map(x=>{
    const stamp=Date.parse(clean(x.date));
    const title=clean(x.title);
    if(!x.url||!title||!Number.isFinite(stamp))throw Error("Incomplete Quad9 news card");
    return {...x,title,category:clean(x.category),summary:clean(x.summary),stamp};
  });
}

const keptTags = new Set("p h2 h3 h4 h5 h6 ul ol li a strong b em i blockquote pre code br hr table thead tbody tr th td dl dt dd sup sub figure figcaption img".split(" "));
const removeTags = new Set("header h1 nav aside footer form script style template noscript iframe object embed svg video audio canvas button input".split(" "));
async function boundedHtml(response) {
  const reader=response.body.getReader(), decoder=new TextDecoder();
  let total=0, result="";
  while(true){
    const {value,done}=await reader.read();
    if(done)return result+decoder.decode();
    total+=value.byteLength;
    if(total>2_000_000){await reader.cancel();throw Error("Quad9 article too large");}
    result+=decoder.decode(value,{stream:true});
  }
}
async function article(item) {
  const page=await fetch(item.url,{redirect:"manual",signal:AbortSignal.timeout(10000),headers:{accept:"text/html","user-agent":"Quad9NewsRSS/1.0"}});
  if(!page.ok || !page.headers.get("content-type")?.includes("text/html"))throw Error("Article HTTP "+page.status);
  const marker="<!--quad9-feed-content-boundary-->";
  const marked=new HTMLRewriter().on("main.news",{element(e){e.prepend(marker,{html:true});e.append(marker,{html:true});}}).transform(page);
  const contents=(await boundedHtml(marked)).split(marker)[1];
  if(!contents)throw Error("No Quad9 article body");
  const cleaned=await boundedHtml(new HTMLRewriter().on("*",{element(e){
    const tag=e.tagName;
    if(removeTags.has(tag)||(tag==="a" && (e.getAttribute("class")??"").split(/\s+/).includes("backlink"))){e.remove();return;}
    if(!keptTags.has(tag)){e.removeAndKeepContent();return;}
    if(tag==="img"){
      const src=e.getAttribute("src");
      const alt=e.getAttribute("alt");
      const title=e.getAttribute("title");
      const base=new URL(item.url);
      const target=src&&URL.canParse(src,base)?new URL(src,base):null;
      if(!target||target.origin!==base.origin||target.username||target.password||
         (!target.pathname.startsWith(base.pathname)&&!target.pathname.startsWith("/images/"))||
         !/\.(?:png|jpe?g|gif|webp|avif|svg)$/i.test(target.pathname)||
         target.search||target.hash||e.getAttribute("width")==="1"||e.getAttribute("height")==="1"){
        e.remove();return;
      }
      for(const [name] of Array.from(e.attributes))e.removeAttribute(name);
      e.setAttribute("src",target.href);
      if(alt!==null)e.setAttribute("alt",alt);
      if(title!==null)e.setAttribute("title",title);
      return;
    }
    const href=tag==="a"?e.getAttribute("href"):null;
    for(const [name] of Array.from(e.attributes))e.removeAttribute(name);
    if(href){
      const target=URL.canParse(href,item.url)?new URL(href,item.url):null;
      if(target?.protocol==="https:"&&!target.username&&!target.password)e.setAttribute("href",target.href);
    }
  }}).transform(new Response(contents,{headers:{"content-type":"text/html; charset=utf-8"}})));
  const body=cleaned.replace(/<!--[\s\S]*?-->/g,"").trim();
  if(!body.replace(/<[^>]*>/g,"").trim())throw Error("Empty Quad9 article body");
  return body;
}

async function refresh(env) {
  const feed=new URL(env.FEED_URL).href;
  const pages=await Promise.all([readPage(source),readPage(new URL("page/2/",source))]);
  const entries=[...new Map(pages.flat().map(x=>[x.url,x])).values()].sort((a,b)=>b.stamp-a.stamp);
  for(let i=0;i<entries.length;i+=4){
    await Promise.all(entries.slice(i,i+4).map(async x=>{
      try{x.body=await article(x);}catch{ /* publisher summary remains */ }
    }));
  }
  if(!entries.some(x=>x.body))throw Error("No Quad9 article bodies could be refreshed");
  const output='<?xml version="1.0" encoding="UTF-8"?>\n'+
    '<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom" xmlns:content="http://purl.org/rss/1.0/modules/content/" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:creativeCommons="http://backend.userland.com/creativeCommonsRssModule"><channel>\n'+
    '<title>Quad9 News</title><link>'+source+'</link>\n'+
    '<image><url>'+logo+'</url><title>Quad9 News</title><link>'+source+'</link><width>64</width><height>64</height></image>\n'+
    '<description>Unofficial feed of Quad9 news and press releases. Articles are published by Quad9; HTML adapted for RSS under CC BY-NC-SA 4.0.</description><language>en</language><copyright>Quad9. HTML adapted for RSS; CC BY-NC-SA 4.0.</copyright><creativeCommons:license>'+license+'</creativeCommons:license>\n'+
    '<atom:link href="'+xml(feed)+'" rel="self" type="application/rss+xml"/>\n'+
    '<lastBuildDate>'+new Date(entries[0].stamp).toUTCString()+'</lastBuildDate><ttl>360</ttl>\n'+
    entries.map(x=>'<item><title>'+xml(x.title)+'</title><link>'+xml(x.url)+'</link><guid isPermaLink="true">'+xml(x.url)+'</guid><dc:creator>Quad9</dc:creator><dc:rights>HTML adapted for RSS; CC BY-NC-SA 4.0 ('+license+')</dc:rights><creativeCommons:license>'+license+'</creativeCommons:license><pubDate>'+new Date(x.stamp).toUTCString()+'</pubDate>'+(x.category?'<category>'+xml(x.category)+'</category>':'')+(x.summary?'<description>'+xml(x.summary)+'</description>':'')+(x.body?'<content:encoded>'+xml(x.body)+'</content:encoded>':'')+'</item>').join('\n')+
    '\n</channel></rss>\n';
  const previous=await env.SNAPSHOT.get(key);
  if(previous!==output)await env.SNAPSHOT.put(key,output);
  return output;
}
export default {
  async fetch(request,env) {
    const path=new URL(request.url).pathname;
    if(path==="/favicon.ico"&&["GET","HEAD"].includes(request.method))return Response.redirect(logo,302);
    if(path!=="/"&&path!=="/feed.xml"&&path!=="/hosted/quad9/feed.xml"&&path!=="/hosted/quad9/")return new Response("Not found",{status:404});
    if(!["GET","HEAD"].includes(request.method))return new Response("Method not allowed",{status:405,headers:{allow:"GET, HEAD"}});
    try{
      const data=await env.SNAPSHOT.get(key)??await env.TIMER.getByName('quad9').bootstrap().catch(async error=>{const previous=await env.SNAPSHOT.get(priorKey);if(previous===null)throw error;return previous;});
      return new Response(request.method==="HEAD"?null:data,{headers:{"content-type":"application/rss+xml; charset=utf-8","cache-control":"public, max-age=900","x-content-type-options":"nosniff"}});
    }catch{
      return new Response("Feed unavailable. Try again shortly.",{status:503,headers:{"retry-after":"900"}});
    }
  }
};

export class FeedTimer extends DurableObject {
  constructor(ctx,env){
    super(ctx,env);
    this.ctx.blockConcurrencyWhile(async () => {
      if((await this.ctx.storage.getAlarm())===null)
        await this.ctx.storage.setAlarm(Date.now()+interval);
    });
  }
  async bootstrap(){
    const snapshot=await this.env.SNAPSHOT.get(key);
    if(snapshot!==null)return snapshot;
    return this.run();
  }
  async run(){
    if(!this.inFlight){
      this.inFlight=(async()=>{
        try{
          const data=await refresh(this.env);
          await this.ctx.storage.setAlarm(Date.now()+interval);
          return data;
        }catch(error){
          await this.ctx.storage.setAlarm(Date.now()+30*60*1000);
          throw error;
        }
      })().finally(()=>{this.inFlight=null;});
    }
    return this.inFlight;
  }
  async alarm(){
    const attempt=Date.now();
    let ok=false;
    try{
      await this.run();
      ok=true;
      console.log(JSON.stringify({event:"quad9_feed_refresh",ok:true}));
    }catch{
      console.error(JSON.stringify({event:"quad9_feed_refresh",ok:false}));
    }
    try{
      const previous=await this.env.SNAPSHOT.get("refresh-status-v1.json","json");
      await this.env.SNAPSHOT.put("refresh-status-v1.json",JSON.stringify({
        ok,lastAttemptAt:attempt,lastSuccessfulAt:ok?Date.now():previous?.lastSuccessfulAt??null,
        nextAlarmAt:await this.ctx.storage.getAlarm()
      }));
    }catch{ /* status metadata failure must not replace a good feed */ }
  }
}
