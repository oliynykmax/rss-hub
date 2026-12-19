import { DurableObject } from "cloudflare:workers";

const source = "https://quad9.net/news/";
const key = "feed-v1.xml";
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
    .on(sel,{element(e){const record={title:"",date:"",url:"",category:""};current=record;e.onEndTag(()=>{items.push(record);current=null;});}})
    .on(sel+" h2",{text(t){if(current)current.title+=t.text;}})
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
    return {...x,title,category:clean(x.category),stamp};
  });
}
async function refresh(env) {
  const feed = new URL(env.FEED_URL).href;
  const pages=await Promise.all([readPage(source),readPage(new URL("page/2/",source))]);
  const entries=[...new Map(pages.flat().map(x=>[x.url,x])).values()].sort((a,b)=>b.stamp-a.stamp);
  const output='<?xml version="1.0" encoding="UTF-8"?>\n'+
    '<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom"><channel>\n'+
    '<title>Quad9 News</title><link>'+source+'</link>\n'+
    '<description>Unofficial feed of Quad9 news and press releases. Articles are published by Quad9.</description><language>en</language>\n'+
    '<atom:link href="'+xml(feed)+'" rel="self" type="application/rss+xml"/>\n'+
    '<lastBuildDate>'+new Date(entries[0].stamp).toUTCString()+'</lastBuildDate><ttl>360</ttl>\n'+
    entries.map(x=>'<item><title>'+xml(x.title)+'</title><link>'+xml(x.url)+'</link><guid isPermaLink="true">'+xml(x.url)+'</guid><pubDate>'+new Date(x.stamp).toUTCString()+'</pubDate>'+(x.category?'<category>'+xml(x.category)+'</category>':'')+'</item>').join('\n')+
    '\n</channel></rss>\n';
  const previous=await env.SNAPSHOT.get(key);
  if(previous!==output)await env.SNAPSHOT.put(key,output);
  console.log(JSON.stringify({event:"quad9_feed_refresh",entries:entries.length,changed:previous!==output}));
  return output;
}
export default {
  async fetch(request,env) {
    const path=new URL(request.url).pathname;
    if(path!=="/"&&path!=="/feed.xml"&&path!=="/hosted/quad9/feed.xml"&&path!=="/hosted/quad9/")return new Response("Not found",{status:404});
    if(!["GET","HEAD"].includes(request.method))return new Response("Method not allowed",{status:405,headers:{allow:"GET, HEAD"}});
    try{
      const data=await env.SNAPSHOT.get(key)??await env.TIMER.getByName('quad9').bootstrap();
      return new Response(request.method==="HEAD"?null:data,{headers:{"content-type":"application/rss+xml; charset=utf-8","cache-control":"public, max-age=900","x-content-type-options":"nosniff"}});
    }catch(error){
      console.error("Quad9 feed unavailable",error);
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
  async alarm(){await this.run();}
}
