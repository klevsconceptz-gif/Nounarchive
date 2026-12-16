import 'dotenv/config';
import express from 'express';
import {createHash} from 'node:crypto';
import {buildGroundedAnswer,scoreContentItem} from './content-search.js';
import { openStorage } from './storage.js';
import { installAdmin } from './admin.js';
import { sources } from './aggregator.js';
import {refreshArchive,REFRESH_MS} from './news-sync.js';
import {refreshResourceArchive} from './resource-sync.js';
const app = express();
const storage = openStorage();
storage.initialize();
let archive = storage.loadArchive();
let resourceArchive = storage.loadResources();
let syncing = false;
const publicText=(value,limit=1200)=>String(value??'').replace(/(?:https?:\/\/|www\.)[^\s<>\"'`]+/gi,'').replace(/\s+/g,' ').trim().slice(0,limit);
function archiveHref(item){
 const fallback='/story.html?id='+encodeURIComponent(String(item?.id||''));
 if(item?.source!=='nounarchive')return fallback;
 try{const url=new URL(String(item.url||''),'https://nounarchive.local');return url.origin==='https://nounarchive.local'&&!url.pathname.startsWith('//')?url.pathname+url.search+url.hash:fallback;}
 catch{return fallback;}
}
function publicArchiveItem(item){return {id:String(item?.id||''),source:publicText(item?.source,80),title:publicText(item?.title,500),excerpt:publicText(item?.excerpt,1200),category:publicText(item?.category,100),publishedAt:item?.publishedAt||null,url:archiveHref(item),...(item?.snapshot===true?{snapshot:true}:{}),...(Number.isFinite(Number(item?.readingMinutes))?{readingMinutes:Math.max(1,Number(item.readingMinutes))}:{})};}
function publicResourceItem(item){return {id:String(item?.id||''),title:publicText(item?.title,200),description:publicText(item?.description,800),category:publicText(item?.category,100),localTool:typeof item?.localTool==='string'?item.localTool:''};}
function localSnapshotItems(){
 const categories={Examinations:'Study materials',Admissions:'Admissions',Academics:'Academics',Graduation:'Academics','Campus news':'News & notices'};
 return (archive.items||[]).map(item=>{
  const id=createHash('sha256').update('archive:'+String(item.id||'')).digest('hex').slice(0,32);
  const title=publicText(item.title,500),excerpt=publicText(item.excerpt,1200);
  return {id,title,description:excerpt,excerpt,content:excerpt,contentType:'text/plain',publishedAt:item.publishedAt||null,modifiedAt:null,assetCount:0,metadata:{category:categories[item.category]||'Student information',path:'/archive'}};
 });
}
async function sync() {
 if (syncing) return; syncing = true;
 try {
 const [refreshed,refreshedResources]=await Promise.all([
 refreshArchive(archive),
 refreshResourceArchive(resourceArchive)
 ]);
 storage.saveArchive(refreshed);
 storage.saveResources(refreshedResources);
 archive=refreshed;
 resourceArchive=refreshedResources;
 } finally { syncing = false; }
}
app.disable('x-powered-by');
app.use((req, res, next) => { res.set('X-Content-Type-Options', 'nosniff'); res.set('Referrer-Policy', 'strict-origin-when-cross-origin'); next(); });
app.use(express.json({limit: '100kb'}));
const admin = await installAdmin(app, storage);
app.get('/api/archive', (req, res) => {
 const status=Object.fromEntries(Object.entries(archive.status||{}).map(([source,value])=>[source,{state:publicText(value?.state,20),checkedAt:value?.checkedAt||null,lastSuccess:value?.lastSuccess||null,message:publicText(value?.message,180)}]));
 res.set('Cache-Control','no-store').json({snapshotAt:archive.snapshotAt,items:[...(archive.items||[]),...admin.published()].map(publicArchiveItem),status,sources:[...sources.map(({id,name})=>({id,name})),{id:'nounarchive',name:'Nounarchive'}],syncing,refreshMinutes:1440});
});
app.get('/api/resources', (req, res) => {
 const status=Object.fromEntries(Object.entries(resourceArchive.status||{}).map(([source,value])=>[source,{state:publicText(value?.state,20),checkedAt:value?.checkedAt||null,lastSuccess:value?.lastSuccess||null,message:publicText(value?.message,180)}]));
 res.set('Cache-Control','no-store').json({items:(resourceArchive.items||[]).map(publicResourceItem),status,lastSuccess:Object.values(status).map(value=>value.lastSuccess).filter(Boolean).sort().at(-1)||null,refreshMinutes:Math.round(REFRESH_MS/60_000)});
});
app.get('/api/content/folders',(req,res)=>res.set('Cache-Control','no-store').json({items:[],limited:false}));
app.get('/api/content/assets/:id',(req,res)=>res.status(404).json({error:'This file is unavailable.'}));
app.get('/api/content',(req,res)=>{
 const query=String(req.query.q||'').trim();if(query.length>160)return res.status(400).json({error:'Search text must be 160 characters or fewer.'});
 const limitValue=Number(req.query.limit||24),offsetValue=Number(req.query.offset||0),limit=Number.isInteger(limitValue)?Math.min(50,Math.max(1,limitValue)):24,offset=Number.isSafeInteger(offsetValue)?Math.min(1_000_000,Math.max(0,offsetValue)):0;
 const category=String(req.query.category||'').trim(),filesOnly=req.query.files==='1';
 const records=filesOnly?[]:localSnapshotItems().filter(item=>!['Study materials','Admissions','Academics','News & notices','Student information'].includes(category)||item.metadata.category===category).map(item=>({item,score:scoreContentItem(query,item)})).filter(entry=>query?entry.score>0:true).sort((a,b)=>b.score-a.score||String(b.item.publishedAt||'').localeCompare(String(a.item.publishedAt||'')));
 const page=records.slice(offset,offset+limit+1),hasMore=page.length>limit,items=page.slice(0,limit).map(entry=>entry.item);
 const answer=query&&offset===0?buildGroundedAnswer(query,items,{filesOnly,resources:resourceArchive.items||[]}):null;
 res.set('Cache-Control','no-store').json({items,query:publicText(query,160),category,folder:'',filesOnly,filesAvailable:false,snapshotOnly:true,answer,offset,limit,nextOffset:hasMore?offset+limit:null,hasMore});
});
app.get('/api/content/:id',(req,res)=>{
 if(!/^[a-f0-9]{32}$/i.test(req.params.id))return res.status(404).json({error:'This document is unavailable.'});
 const item=localSnapshotItems().find(entry=>entry.id===req.params.id);if(!item)return res.status(404).json({error:'This document is unavailable.'});
 res.set('Cache-Control','no-store').json({...item,metadata:{...item.metadata,path:'/archive',folder:'/'},assets:[]});
});
app.get('/api/health', (req, res) => res.json({ ok: storage.health(), database: 'sqlite' }));
app.use(express.static('public'));
app.use((err, req, res, next) => { console.error(err.message); if (!res.headersSent) res.status(err.status || 500).json({error: err.status === 413 ? 'Request too large.' : 'Unable to complete this request.'}); });
app.listen(Number(process.env.PORT) || 3000, '0.0.0.0', () => console.log('Nounarchive listening on port ' + (process.env.PORT || 3000)));
if (process.env.DISABLE_SYNC !== '1') { sync().catch(console.error); setInterval(() => sync().catch(console.error), REFRESH_MS); }
