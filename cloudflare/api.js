import {Hono} from 'hono';
import {getCookie,setCookie,deleteCookie} from 'hono/cookie';
import {bodyLimit} from 'hono/body-limit';
import {validatePost} from '../post-validation.js';
import {sources,resourceSources,collect,collectResources} from '../aggregator.js';
import {mergeArticle} from '../news-sync.js';
import {contentSearchTerms,buildGroundedAnswer} from '../content-search.js';
import seed from '../data/seed.json';
import resourceSeed from '../data/resources-seed.json';
import {DEFAULT_ADMIN_USERNAME,digest,randomToken,verifyPassword} from './security.js';
import {syncContentMirror} from './content-mirror.js';
import {encryptStudentResult,decryptStudentResult,validResultBatch,validResultChunk,resultLimits,createResultBatchId} from './private-results.js';
import {HASH_PATTERN,CLAIM_RESET_SQL,SAVE_RESET_SQL,checkRecoveryToken,validNewPassword,makePasswordHash} from '../admin-recovery.js';
export const api=new Hono();
const publicSource={id:'nounarchive',name:'Nounarchive',url:'/'};
const statement=(env,sql,...values)=>env.DB.prepare(sql).bind(...values);
const NEWS_KV_PREFIX='nounarchive:news:v1:';
const RESOURCE_KV_PREFIX='nounarchive:resources:v1:';
const KV_MAX_VALUE_BYTES=25*1024*1024;
async function activeCredential(env){
 const baseVersion=await digest(env.ADMIN_PASSWORD_HASH||'');
 const saved=await statement(env,'SELECT * FROM admin_credentials WHERE id=1').first();
 return {baseVersion,hash:saved?.base_version===baseVersion?saved.password_hash:env.ADMIN_PASSWORD_HASH};
}
const records=async(env,sql,...values)=>(await statement(env,sql,...values).all()).results;
const isObject=value=>value!==null&&typeof value==='object'&&!Array.isArray(value);
async function optionalRecords(env,label,sql,...values){
 if(!env.DB)return [];
 try{return await records(env,sql,...values);}
 catch(error){console.warn(`D1 ${label} read failed; using KV/snapshot fallback:`,error?.message||String(error));return [];}
}
async function optionalFirst(env,label,sql,...values){
 if(!env.DB)return null;
 try{return await statement(env,sql,...values).first();}
 catch(error){console.warn(`D1 ${label} read failed; using KV/snapshot fallback:`,error?.message||String(error));return null;}
}
async function readKvDocument(env,key){
 if(!env.kv)return null;
 try{
  const value=await env.kv.get(key);
  if(value===null)return null;
  const document=JSON.parse(value);
  if(!isObject(document)||document.version!==1||!Array.isArray(document.items))throw new Error('Stored archive document is invalid.');
  return document;
 }catch(error){console.warn(`KV read failed for ${key}:`,error?.message||String(error));return null;}
}
async function writeKvDocument(env,key,document){
 if(!env.kv)return false;
 try{
  const value=JSON.stringify(document);
  if(new TextEncoder().encode(value).byteLength>KV_MAX_VALUE_BYTES)throw new Error('Archive exceeds the 25 MiB KV value limit.');
  await env.kv.put(key,value);
  return true;
 }catch(error){console.error(`KV write failed for ${key}:`,error?.message||String(error));return false;}
}
function recordData(row,label){
 try{return JSON.parse(row.data);}
 catch(error){console.warn(`Skipping invalid ${label} record:`,error?.message||String(error));return null;}
}
const postSummary=p=>({id:p.id,title:publicText(p.title,500),excerpt:publicText(p.excerpt,1200),category:publicText(p.category,100),publishedAt:p.publishedAt,readingMinutes:Math.max(1,Math.ceil(p.content.split(/\s+/).length/200)),source:'nounarchive',url:'/post.html?id='+encodeURIComponent(p.id)});
function localArchiveHref(item){
 const fallback='/story.html?id='+encodeURIComponent(String(item?.id||''));
 if(item?.source!=='nounarchive')return fallback;
 try{const url=new URL(String(item.url||''),'https://nounarchive.local');return url.origin==='https://nounarchive.local'&&!url.pathname.startsWith('//')?url.pathname+url.search+url.hash:fallback;}
 catch{return fallback;}
}
function publicArchiveItem(item){
 return {id:String(item?.id||''),source:publicText(item?.source,80),title:publicText(item?.title,500),excerpt:publicText(item?.excerpt,1200),category:publicText(item?.category,100),publishedAt:item?.publishedAt||null,url:localArchiveHref(item),...(item?.snapshot===true?{snapshot:true}:{}),...(Number.isFinite(Number(item?.readingMinutes))?{readingMinutes:Math.max(1,Number(item.readingMinutes))}:{})};
}
api.use('*',async(c,next)=>{
 c.header('Cache-Control','no-store');c.header('X-Content-Type-Options','nosniff');c.header('Referrer-Policy','strict-origin-when-cross-origin');
 if(!c.env.DB&&!['/api/archive','/api/resources'].includes(c.req.path))return c.json({error:'D1 database binding is not configured.'},503);
 await next();
});
api.use('*',bodyLimit({maxSize:1_000_000,onError:c=>c.json({error:'Request too large.'},413)}));
const requiredD1Tables=['articles','source_status','posts','admin_sessions','login_attempts','admin_credentials','admin_reset_tokens','resources','resource_status','mirror_crawl_queue','mirror_documents','mirror_assets','mirror_search_fts','mirror_crawl_state','private_student_result_batches','private_student_results'];
api.get('/api/health',async c=>{
 try{
  const {results=[]}=await c.env.DB.prepare("SELECT name FROM sqlite_master WHERE type='table'").all();
  const tables=new Set(results.map(row=>row.name));
  if(requiredD1Tables.some(name=>!tables.has(name)))return c.json({ok:false,database:'d1',error:'Database schema is not ready.'},503);
  const {results:assetColumns=[]}=await c.env.DB.prepare('PRAGMA table_info(mirror_assets)').all();
  if(!assetColumns.some(column=>column.name==='extracted_text'))return c.json({ok:false,database:'d1',error:'Database schema is not ready.'},503);
  await c.env.DB.prepare('SELECT 1').first();
  return c.json({ok:true,database:'d1'});
 }catch{
  return c.json({ok:false,database:'d1',error:'Database is not ready.'},503);
 }
});
api.get('/api/archive',async c=>{
 const [articleRows,postRows,statusRows,kvDocuments]=await Promise.all([
  optionalRecords(c.env,'archive articles','SELECT data FROM articles ORDER BY published_at DESC'),
  optionalRecords(c.env,'published posts',"SELECT data FROM posts WHERE status='published' ORDER BY published_at DESC"),
  optionalRecords(c.env,'source status','SELECT source,data FROM source_status'),
  Promise.all(sources.map(source=>readKvDocument(c.env,NEWS_KV_PREFIX+source.id)))
 ]);
 const merged=new Map(seed.items.map(item=>[item.id,item]));
 for(const row of articleRows){const item=recordData(row,'news');if(item?.id)merged.set(item.id,item);}
 const status={...seed.status};
 for(const row of statusRows){const value=recordData(row,'source status');if(value&&row.source)status[row.source]=value;}
 for(let index=0;index<sources.length;index++){
  const source=sources[index],document=kvDocuments[index];
  if(!document)continue;
  for(const item of document.items)if(item?.source===source.id&&typeof item.id==='string')merged.set(item.id,item);
  if(isObject(document.status))status[source.id]=document.status;
 }
 const posts=[];
 for(const row of postRows){const post=recordData(row,'published post');if(!post||typeof post.content!=='string')continue;try{posts.push(postSummary(post));}catch(error){console.warn('Skipping invalid published post:',error?.message||String(error));}}
 const publicStatus=Object.fromEntries(Object.entries(status).map(([source,value])=>[source,{state:publicText(value?.state,20),checkedAt:value?.checkedAt||null,lastSuccess:value?.lastSuccess||null,message:publicText(value?.message,180)}]));
 return c.json({snapshotAt:seed.snapshotAt,items:[...merged.values(),...posts].map(publicArchiveItem),status:publicStatus,sources:[...sources.map(({id,name})=>({id,name})),{id:publicSource.id,name:publicSource.name}],syncing:false,refreshMinutes:1440});
});
function mergeResourceItems(...collections){
 const byId=new Map(),byUrl=new Map();
 for(const collection of collections)for(const item of collection){
  if(!item||typeof item.id!=='string')continue;
  const key=canonicalResourceUrl(item.url),existing=byId.get(item.id)||(key&&byUrl.get(key));
  const merged=existing?{...existing,...item,id:existing.id}:item;
  byId.set(merged.id,merged);
  const mergedKey=canonicalResourceUrl(merged.url);if(mergedKey)byUrl.set(mergedKey,merged);
 }
 return [...byId.values()];
}
api.get('/api/resources',async c=>{
 const [stored,statusRows,kvDocuments]=await Promise.all([
  optionalRecords(c.env,'resources','SELECT data FROM resources ORDER BY updated_at DESC'),
  optionalRecords(c.env,'resource status','SELECT source,data FROM resource_status'),
  Promise.all(resourceSources.map(source=>readKvDocument(c.env,RESOURCE_KV_PREFIX+source.id)))
 ]);
 const storedItems=stored.map(row=>recordData(row,'resource')).filter(Boolean);
 const kvItems=kvDocuments.flatMap((document,index)=>document?document.items.filter(item=>item?.source===resourceSources[index].name):[]);
 const status={};
 for(const row of statusRows){const value=recordData(row,'resource status');if(value&&row.source)status[row.source]=value;}
 for(let index=0;index<resourceSources.length;index++)if(isObject(kvDocuments[index]?.status))status[resourceSources[index].id]=kvDocuments[index].status;
 const merged=mergeResourceItems(resourceSeed,storedItems,kvItems);
 const items=merged.map(item=>({id:String(item.id),title:publicText(item.title,200),description:publicText(item.description,800),category:publicText(item.category,100),localTool:typeof item.localTool==='string'?item.localTool:''}));
 const publicStatus=Object.fromEntries(Object.entries(status).map(([source,value])=>[source,{state:publicText(value?.state,20),checkedAt:value?.checkedAt||null,lastSuccess:value?.lastSuccess||null,message:publicText(value?.message,180)}]));
 const lastSuccess=Object.values(publicStatus).filter(result=>result?.state==='ok'&&result.lastSuccess).map(result=>result.lastSuccess).sort().at(-1)||null;
 return c.json({items,status:publicStatus,lastSuccess,refreshMinutes:1440});
});
function publicText(value,limit=120000){
 return String(value??'').replace(/(?:https?:\/\/|www\.)[^\s<>\"'`]+/gi,'').slice(0,limit).trim();
}
function publicMirrorPath(value){
 if(typeof value!=='string')return '';
 const path=value.split(/[?#]/,1)[0];
 if(!path.startsWith('/')||path.startsWith('//')||path.includes('\\')||path.length>500||path.split('/').some(segment=>segment==='.'||segment==='..'))return '';
 try{const decoded=decodeURIComponent(path);if(decoded.startsWith('//')||decoded.includes('\\')||decoded.split('/').some(segment=>segment==='.'||segment==='..'))return '';}catch{return '';}
 return path;
}
function publicMirrorFolder(path){
 if(!path)return '';
 const segments=path.split('/').filter(Boolean);
 return segments.length>1?'/'+segments.slice(0,-1).join('/'):'/';
}
function publicMirrorFolderChain(path){
 const safe=publicMirrorPath(path);if(!safe)return [];
 const parts=safe.split('/').filter(Boolean).slice(0,-1),folders=['/'];
 for(let index=1;index<=parts.length;index++)folders.push('/'+parts.slice(0,index).join('/'));
 return [...new Set(folders)];
}
function publicMirrorMetadata(value){
 try{const metadata=JSON.parse(value||'{}'),path=publicMirrorPath(metadata.path);return {category:publicText(metadata.category,80)||'Student information',author:publicText(metadata.author,180),section:publicText(metadata.section,120),language:publicText(metadata.language,35),path,folder:publicMirrorFolder(path),tags:Array.isArray(metadata.tags)?metadata.tags.filter(item=>typeof item==='string').map(item=>publicText(item,120)).filter(Boolean).slice(0,30):[],keywords:Array.isArray(metadata.keywords)?metadata.keywords.filter(item=>typeof item==='string').map(item=>publicText(item,120)).filter(Boolean).slice(0,30):[],headings:Array.isArray(metadata.headings)?metadata.headings.filter(item=>typeof item==='string').map(item=>publicText(item,300)).filter(Boolean).slice(0,80):[]};}
 catch{return {category:'Student information',author:'',section:'',language:'',path:'',folder:'',tags:[],keywords:[],headings:[]};}
}
function publicAssetLocation(value){
 try{const path=publicMirrorPath(JSON.parse(value||'{}').sourcePath);return {path,folder:publicMirrorFolder(path)};}
 catch{return {path:'',folder:''};}
}
api.get('/api/content/folders',async c=>{
 const [documentPaths,assetPaths]=await Promise.all([
  records(c.env,"SELECT json_extract(metadata,'$.path') AS path FROM mirror_documents WHERE json_valid(metadata) AND json_extract(metadata,'$.path') IS NOT NULL LIMIT 10000"),
  records(c.env,"SELECT json_extract(metadata,'$.sourcePath') AS path FROM mirror_assets WHERE json_valid(metadata) AND json_extract(metadata,'$.sourcePath') IS NOT NULL LIMIT 10000")
 ]);
 const folders=new Map();
 const add=(path,kind)=>{
  for(const folder of publicMirrorFolderChain(path)){
   if(!folders.has(folder))folders.set(folder,{path:folder,documentCount:0,fileCount:0});
   folders.get(folder)[kind]++;
  }
 };
 for(const row of documentPaths)add(row.path,'documentCount');
 for(const row of assetPaths)add(row.path,'fileCount');
 const items=[...folders.values()].sort((a,b)=>a.path.localeCompare(b.path));
 return c.json({items,limited:documentPaths.length===10000||assetPaths.length===10000});
});
api.get('/api/content',async c=>{
 const rawQuery=(c.req.query('q')||'').trim();
 if(rawQuery.length>160)return c.json({error:'Search text must be 160 characters or fewer.'},400);
 const limitValue=Number(c.req.query('limit')||24),offsetValue=Number(c.req.query('offset')||0);
 const limit=Number.isInteger(limitValue)?Math.min(50,Math.max(1,limitValue)):24;
 const offset=Number.isSafeInteger(offsetValue)?Math.min(1000000,Math.max(0,offsetValue)):0;
 const rawCategory=(c.req.query('category')||'').trim().slice(0,80);
 const rawFolder=(c.req.query('folder')||'').trim();
 if(rawFolder.length>500)return c.json({error:'Folder path must be 500 characters or fewer.'},400);
 const folder=rawFolder?publicMirrorPath(rawFolder):'';
 if(rawFolder&&(!folder||folder!==rawFolder))return c.json({error:'This folder path is unavailable.'},400);
 const filesOnly=c.req.query('files')==='1';
 const allowedCategories=new Set(['Study materials','Admissions','Academics','News & notices','Student information']);
 const terms=contentSearchTerms(rawQuery),conditions=[],whereParams=[],scoreParams=[],excerptParams=[];
 let scoreSql='0',excerptSql='substr(d.content_text,1,360)';
 if(rawQuery){
  const phrase=rawQuery.normalize('NFKD').replace(/[\u0300-\u036f]/g,'').toLowerCase().replace(/[^a-z0-9]+/g,' ').trim();
  const scoreParts=[];
  for(const term of terms){
   const like='%'+term+'%',fileLike='%'+term.replace(/[^a-z0-9]+/g,' ').trim()+'%';
   const scoreFileName="LOWER(REPLACE(REPLACE(REPLACE(score_asset.file_name,'-',' '),'_',' '),'.',' ')) LIKE ?";
   scoreParts.push(`(CASE WHEN LOWER(d.title) LIKE ? THEN 42 ELSE 0 END + CASE WHEN LOWER(d.description) LIKE ? THEN 20 ELSE 0 END + CASE WHEN LOWER(d.content_text) LIKE ? THEN 8 ELSE 0 END + CASE WHEN LOWER(d.metadata) LIKE ? THEN 8 ELSE 0 END + CASE WHEN EXISTS (SELECT 1 FROM mirror_assets score_asset WHERE score_asset.document_id=d.id AND ${scoreFileName}) THEN 48 ELSE 0 END + CASE WHEN EXISTS (SELECT 1 FROM mirror_assets score_text WHERE score_text.document_id=d.id AND LOWER(score_text.extracted_text) LIKE ?) THEN 28 ELSE 0 END)`);
   scoreParams.push(like,like,like,like,fileLike,like);
  }
  if(phrase){
   const like='%'+phrase+'%';
   scoreParts.push(`(CASE WHEN LOWER(d.title) LIKE ? THEN 120 ELSE 0 END + CASE WHEN LOWER(d.description) LIKE ? THEN 36 ELSE 0 END + CASE WHEN LOWER(d.content_text) LIKE ? THEN 16 ELSE 0 END + CASE WHEN LOWER(d.metadata) LIKE ? THEN 10 ELSE 0 END + CASE WHEN EXISTS (SELECT 1 FROM mirror_assets phrase_score WHERE phrase_score.document_id=d.id AND (LOWER(REPLACE(REPLACE(REPLACE(phrase_score.file_name,'-',' '),'_',' '),'.',' ')) LIKE ? OR LOWER(phrase_score.extracted_text) LIKE ?)) THEN 80 ELSE 0 END)`);
   scoreParams.push(like,like,like,like,like,like);
  }
  const ftsTerms=terms.map(term=>term+'*');
  if(phrase)ftsTerms.push('"'+phrase+'"');
  const ftsQuery=[...new Set(ftsTerms)].join(' OR ');
  conditions.push(ftsQuery?'d.id IN (SELECT document_id FROM mirror_search_fts WHERE mirror_search_fts MATCH ?)':'0');
  if(ftsQuery)whereParams.push(ftsQuery);
  scoreSql=scoreParts.length?scoreParts.join(' + '):'0';
  const snippetTerms=terms.length?terms:(phrase?[phrase]:[]);
  if(snippetTerms.length){
   const position=field=>`COALESCE(${snippetTerms.map(()=>`NULLIF(instr(LOWER(${field}),?),0)`).join(',')},0)`;
   const assetWhere=snippetTerms.map(()=>`LOWER(a.extracted_text) LIKE ?`).join(' OR ');
   const assetPositionForCheck=position('a.extracted_text'),assetPositionForStart=position('a.extracted_text');
   const docPositionForCheck=position('d.content_text'),docPositionForStart=position('d.content_text');
   const assetExcerpt=`(SELECT CASE WHEN ${assetPositionForCheck}>0 THEN substr(a.extracted_text,max(1,${assetPositionForStart}-150),360) ELSE substr(a.extracted_text,1,360) END FROM mirror_assets a WHERE a.document_id=d.id AND a.extracted_text<>'' AND (${assetWhere}) ORDER BY length(a.extracted_text) DESC,a.file_name LIMIT 1)`;
   const documentExcerpt=`CASE WHEN ${docPositionForCheck}>0 THEN substr(d.content_text,max(1,${docPositionForStart}-150),360) ELSE substr(d.content_text,1,360) END`;
   excerptSql=`COALESCE(${assetExcerpt},${documentExcerpt})`;
   excerptParams.push(...snippetTerms,...snippetTerms,...snippetTerms.map(term=>'%'+term+'%'),...snippetTerms,...snippetTerms);
  }
 }
 if(allowedCategories.has(rawCategory)){conditions.push("json_extract(d.metadata,'$.category')=?");whereParams.push(rawCategory);}
 if(folder){
  const folderMatch=expression=>{
   if(folder==='/')return `${expression} IS NOT NULL AND substr(${expression},1,1)='/'`;
   whereParams.push(folder,folder,folder);
   return `(${expression}=? OR substr(${expression},1,length(?)+1)=? || '/')`;
  };
  const documentPath="json_extract(d.metadata,'$.path')",assetPath="json_extract(folder_asset.metadata,'$.sourcePath')";
  conditions.push(`(${folderMatch(documentPath)} OR EXISTS (SELECT 1 FROM mirror_assets folder_asset WHERE folder_asset.document_id=d.id AND ${folderMatch(assetPath)}))`);
 }
 if(filesOnly)conditions.push('EXISTS (SELECT 1 FROM mirror_assets file_asset WHERE file_asset.document_id=d.id)');
 const filter=conditions.length?'WHERE '+conditions.join(' AND '):'';
 const rows=await records(c.env,`SELECT d.id,d.title,d.description,d.content_type,d.source_published_at,d.source_modified_at,d.metadata,${excerptSql} AS excerpt,${scoreSql} AS match_score,
  (SELECT count(*) FROM mirror_assets a WHERE a.document_id=d.id) AS asset_count FROM mirror_documents d ${filter}
  ORDER BY match_score DESC,COALESCE(d.source_published_at,d.source_modified_at,d.last_seen_at) DESC,d.id LIMIT ? OFFSET ?`,...excerptParams,...scoreParams,...whereParams,limit+1,offset);
 const hasMore=rows.length>limit,items=rows.slice(0,limit).map(row=>({id:row.id,title:publicText(row.title,500)||'Indexed public document',description:publicText(row.description,1200),excerpt:publicText(row.excerpt,600),contentType:row.content_type,publishedAt:row.source_published_at,modifiedAt:row.source_modified_at,assetCount:row.asset_count,metadata:publicMirrorMetadata(row.metadata)}));
 const answer=rawQuery&&offset===0?buildGroundedAnswer(rawQuery,items,{filesOnly,resources:resourceSeed}):null;
 return c.json({items,query:publicText(rawQuery,160),category:allowedCategories.has(rawCategory)?rawCategory:'',folder,filesOnly,filesAvailable:Boolean(c.env.CONTENT),answer,offset,limit,nextOffset:hasMore?offset+limit:null,hasMore});
});
api.get('/api/content/assets/:id',async c=>{
 const id=c.req.param('id');if(!/^[a-f0-9]{32}$/i.test(id))return c.json({error:'This file is unavailable.'},404);
 const asset=await statement(c.env,'SELECT object_key,file_name,content_type FROM mirror_assets WHERE id=?',id).first();
 if(!asset||!c.env.CONTENT)return c.json({error:'This file is unavailable.'},404);
 const object=await c.env.CONTENT.get(asset.object_key);if(!object)return c.json({error:'This file is unavailable.'},404);
 const name=String(asset.file_name||'study-resource').replace(/[\\\r\n"<>]/g,'_');
 const fallbackName=name.replace(/[^A-Za-z0-9._ -]/g,'_').slice(0,180)||'study-resource';
 return new Response(object.body,{headers:{'Content-Type':'application/octet-stream','Content-Disposition':`attachment; filename="${fallbackName}"; filename*=UTF-8''${encodeURIComponent(name)}`,'X-Content-Type-Options':'nosniff','Cache-Control':'private, max-age=0, no-store'}});
});
api.get('/api/content/:id',async c=>{
 const id=c.req.param('id');if(!/^[a-f0-9]{32}$/i.test(id))return c.json({error:'This document is unavailable.'},404);
 const row=await statement(c.env,'SELECT id,title,description,content_text,content_type,source_published_at,source_modified_at,metadata FROM mirror_documents WHERE id=?',id).first();
 if(!row)return c.json({error:'This document is unavailable.'},404);
 const assets=await records(c.env,'SELECT id,file_name,content_type,byte_size,metadata,extracted_text FROM mirror_assets WHERE document_id=? ORDER BY file_name,id',id);
 return c.json({id:row.id,title:publicText(row.title,500),description:publicText(row.description,1200),content:publicText(row.content_text),contentType:row.content_type,publishedAt:row.source_published_at,modifiedAt:row.source_modified_at,metadata:publicMirrorMetadata(row.metadata),assets:assets.map(asset=>({id:asset.id,fileName:publicText(asset.file_name,180),contentType:asset.content_type,byteSize:asset.byte_size,textExcerpt:publicText(asset.extracted_text,8000),textTruncated:String(asset.extracted_text||'').length>8000,...publicAssetLocation(asset.metadata),downloadUrl:'/api/content/assets/'+asset.id}))});
});
api.get('/api/posts/:id',async c=>{
 const row=await statement(c.env,"SELECT data FROM posts WHERE id=? AND status='published'",c.req.param('id')).first();return row?c.json(JSON.parse(row.data)):c.json({error:'This post is unavailable.'},404);
});
api.post('/api/admin/password-reset',async c=>{
 if(c.req.header('X-Nounarchive-Admin')!=='1')return c.json({error:'Invalid request.'},403);
 const now=Date.now(),ip=await digest('reset:'+(c.req.header('CF-Connecting-IP')||'local'));
 const attempt=await statement(c.env,`INSERT INTO login_attempts(ip_hash,attempts,expires) VALUES(?,1,?) ON CONFLICT(ip_hash) DO UPDATE SET attempts=CASE WHEN expires<? THEN 1 ELSE attempts+1 END, expires=CASE WHEN expires<? THEN ? ELSE expires END RETURNING attempts`,ip,now+900000,now,now,now+900000).first();
 if(attempt.attempts>5)return c.json({error:'Too many recovery attempts. Try again in 15 minutes.'},429);
 const body=await c.req.json().catch(()=>null),recovery=await checkRecoveryToken(body?.token,c.env.ADMIN_RESET_TOKEN_HASH);
 if(!recovery)return c.json({error:'Recovery token is invalid, expired, or already used. Ask the site owner for a fresh token.'},400);
 if(!validNewPassword(body?.newPassword))return c.json({error:'Use a password between 12 and 1024 characters.'},400);
 const hash=await makePasswordHash(body.newPassword),baseVersion=await digest(c.env.ADMIN_PASSWORD_HASH||'');
 if(recovery.expires<=Date.now())return c.json({error:'Recovery token expired. Ask the site owner for a fresh token.'},400);
 const results=await c.env.DB.batch([
 statement(c.env,CLAIM_RESET_SQL,recovery.hash,recovery.expires),statement(c.env,SAVE_RESET_SQL,hash,baseVersion),
 statement(c.env,'DELETE FROM admin_sessions WHERE EXISTS (SELECT 1 FROM admin_credentials WHERE password_hash=?)',hash)
 ]);
 if(!results[0].meta.changes)return c.json({error:'Recovery token is invalid, expired, or already used. Ask the site owner for a fresh token.'},400);
 await statement(c.env,'DELETE FROM login_attempts WHERE ip_hash=?',await digest('reset:'+(c.req.header('CF-Connecting-IP')||'local'))).run();
 deleteCookie(c,'nounarchive_admin',{path:'/api/admin'});return c.json({ok:true});
});
api.post('/api/admin/login',async c=>{
 const credential=await activeCredential(c.env);
 if(!HASH_PATTERN.test(credential.hash||''))return c.json({error:'Admin is not configured. Set the ADMIN_PASSWORD_HASH Worker/Pages secret using npm run cf:admin-hash.'},503);
 if(c.req.header('X-Nounarchive-Admin')!=='1')return c.json({error:'Invalid request.'},403);
 const now=Date.now(),ip=await digest(c.req.header('CF-Connecting-IP')||'local');
 const attempt=await statement(c.env,`INSERT INTO login_attempts(ip_hash,attempts,expires) VALUES(?,1,?) ON CONFLICT(ip_hash) DO UPDATE SET attempts=CASE WHEN expires<? THEN 1 ELSE attempts+1 END, expires=CASE WHEN expires<? THEN ? ELSE expires END RETURNING attempts`,ip,now+900000,now,now,now+900000).first();
 if(attempt.attempts>5)return c.json({error:'Too many login attempts. Try again in 15 minutes.'},429);
 const body=await c.req.json();
 const validUsername=body?.username===DEFAULT_ADMIN_USERNAME;
 const validPassword=await verifyPassword(body?.password,credential.hash);
 if(!validUsername||!validPassword)return c.json({error:'Incorrect username or password.'},401);
 const token=randomToken(),csrf=randomToken(),hash=await digest(token),version=await digest(credential.hash);
 await c.env.DB.batch([statement(c.env,'DELETE FROM login_attempts WHERE ip_hash=?',ip),statement(c.env,'INSERT INTO admin_sessions(token_hash,csrf,credential_version,expires) VALUES(?,?,?,?)',hash,csrf,version,now+28800000)]);
 setCookie(c,'nounarchive_admin',token,{httpOnly:true,secure:new URL(c.req.url).protocol==='https:',sameSite:'Strict',path:'/api/admin',maxAge:28800});return c.json({csrf});
});
api.use('/api/admin/*',async(c,next)=>{
 const token=getCookie(c,'nounarchive_admin');if(!token)return c.json({error:'Please sign in to continue.'},401);
 const tokenHash=await digest(token),session=await statement(c.env,'SELECT * FROM admin_sessions WHERE token_hash=? AND expires>?',tokenHash,Date.now()).first();
 if(!session||session.credential_version!==await digest((await activeCredential(c.env)).hash||''))return c.json({error:'Please sign in to continue.'},401);
 if(c.req.method!=='GET'&&(c.req.header('X-CSRF-Token')!==session.csrf||c.req.header('X-Nounarchive-Admin')!=='1'))return c.json({error:'Invalid session request. Refresh and sign in again.'},403);
 c.set('session',session);c.set('tokenHash',tokenHash);await next();
});
api.get('/api/admin/session',c=>c.json({csrf:c.get('session').csrf}));
api.post('/api/admin/logout',async c=>{await statement(c.env,'DELETE FROM admin_sessions WHERE token_hash=?',c.get('tokenHash')).run();deleteCookie(c,'nounarchive_admin',{path:'/api/admin'});return c.json({ok:true});});
api.get('/api/admin/student-results/batches',async c=>{
 const batches=await records(c.env,'SELECT id,source_format,total_records,imported_records,created_at,updated_at FROM private_student_result_batches ORDER BY created_at DESC LIMIT 100');
 return c.json({batches});
});
api.post('/api/admin/student-results/batches',async c=>{
 const body=await c.req.json().catch(()=>null);if(!validResultBatch(body))return c.json({error:'Choose CSV or JSON and provide between 1 and 1,000,000 result rows.'},400);
 try{await encryptStudentResult({},'encryption-check',0,c.env);}catch(error){return c.json({error:error.message},503);}
 const id=createResultBatchId(),now=new Date().toISOString();
 await statement(c.env,'INSERT INTO private_student_result_batches(id,source_format,total_records,imported_records,created_at,updated_at) VALUES(?,?,?,0,?,?)',id,body.format,body.totalRecords,now,now).run();
 return c.json({batchId:id,totalRecords:body.totalRecords,limits:resultLimits()},201);
});
api.post('/api/admin/student-results/batches/:batchId/import',async c=>{
 const batchId=c.req.param('batchId');if(!/^[a-f0-9]{32}$/.test(batchId))return c.json({error:'Import batch not found.'},404);
 const batch=await statement(c.env,'SELECT id,total_records,imported_records FROM private_student_result_batches WHERE id=?',batchId).first();
 if(!batch)return c.json({error:'Import batch not found.'},404);
 const body=await c.req.json().catch(()=>null);
 if(!validResultChunk(body,batch.total_records))return c.json({error:`Send 1–${resultLimits().maxChunkRecords} valid result rows with an in-range offset. Each row must be ${resultLimits().maxRecordBytes} bytes or smaller.`},400);
 const now=new Date().toISOString(),writes=[];
 try{
  for(let index=0;index<body.records.length;index++){
   const rowIndex=body.offset+index,encrypted=await encryptStudentResult(body.records[index],batchId,rowIndex,c.env);
   writes.push(statement(c.env,`INSERT INTO private_student_results(id,batch_id,row_index,ciphertext,iv,created_at) VALUES(?,?,?,?,?,?)
    ON CONFLICT(batch_id,row_index) DO UPDATE SET id=excluded.id,ciphertext=excluded.ciphertext,iv=excluded.iv,created_at=excluded.created_at`,encrypted.id,batchId,rowIndex,encrypted.ciphertext,encrypted.iv,now));
  }
 }catch(error){return c.json({error:error.message||'Unable to encrypt result rows.'},400);}
 writes.push(statement(c.env,'UPDATE private_student_result_batches SET imported_records=(SELECT count(*) FROM private_student_results WHERE batch_id=?),updated_at=? WHERE id=?',batchId,now,batchId));
 await c.env.DB.batch(writes);
 const updated=await statement(c.env,'SELECT imported_records,total_records FROM private_student_result_batches WHERE id=?',batchId).first();
 return c.json({batchId,importedRecords:updated.imported_records,totalRecords:updated.total_records,complete:updated.imported_records===updated.total_records});
});
api.get('/api/admin/student-results/batches/:batchId',async c=>{
 const batchId=c.req.param('batchId');if(!/^[a-f0-9]{32}$/.test(batchId))return c.json({error:'Import batch not found.'},404);
 const batch=await statement(c.env,'SELECT id,source_format,total_records,imported_records,created_at,updated_at FROM private_student_result_batches WHERE id=?',batchId).first();
 if(!batch)return c.json({error:'Import batch not found.'},404);
 const limitValue=Number(c.req.query('limit')||50),offsetValue=Number(c.req.query('offset')||0),limit=Number.isInteger(limitValue)?Math.min(100,Math.max(1,limitValue)):50,offset=Number.isSafeInteger(offsetValue)?Math.min(batch.total_records,Math.max(0,offsetValue)):0;
 const rows=await records(c.env,'SELECT id,batch_id,row_index,ciphertext,iv FROM private_student_results WHERE batch_id=? ORDER BY row_index LIMIT ? OFFSET ?',batchId,limit,offset),items=[];
 try{for(const row of rows)items.push({rowIndex:row.row_index,data:await decryptStudentResult(row,c.env)});}
 catch(error){return c.json({error:error.message||'Private results are unavailable.'},503);}
 return c.json({batch,items,offset,limit,nextOffset:offset+items.length<batch.imported_records?offset+items.length:null});
});
api.delete('/api/admin/student-results/batches/:batchId',async c=>{
 const batchId=c.req.param('batchId');if(!/^[a-f0-9]{32}$/.test(batchId))return c.json({error:'Import batch not found.'},404);
 const existing=await statement(c.env,'SELECT id FROM private_student_result_batches WHERE id=?',batchId).first();if(!existing)return c.json({error:'Import batch not found.'},404);
 await c.env.DB.batch([statement(c.env,'DELETE FROM private_student_results WHERE batch_id=?',batchId),statement(c.env,'DELETE FROM private_student_result_batches WHERE id=?',batchId)]);
 return c.json({ok:true});
});
api.get('/api/admin/posts',async c=>c.json((await records(c.env,'SELECT data FROM posts ORDER BY updated_at DESC')).map(r=>JSON.parse(r.data))));
async function savePost(c,editing){
 let fields;try{fields=validatePost(await c.req.json());}catch(e){return c.json({error:e.message},400);}
 const id=editing?c.req.param('id'):randomToken().slice(0,24);
 const row=editing?await statement(c.env,'SELECT data FROM posts WHERE id=?',id).first():null;
 if(editing&&!row)return c.json({error:'Post not found.'},404);
 const old=row?JSON.parse(row.data):{},now=new Date().toISOString();
 const post={...old,...fields,id,createdAt:old.createdAt||now,updatedAt:now,publishedAt:old.publishedAt||(fields.status==='published'?now:null)};
 // Update a single row: never replace all posts or recreate a concurrently deleted post.
 const result=editing?await statement(c.env,'UPDATE posts SET status=?,published_at=?,updated_at=?,data=? WHERE id=?',post.status,post.publishedAt,now,JSON.stringify(post),id).run():await statement(c.env,'INSERT INTO posts(id,status,published_at,updated_at,data) VALUES(?,?,?,?,?)',id,post.status,post.publishedAt,now,JSON.stringify(post)).run();
 if(editing&&!result.meta.changes)return c.json({error:'Post no longer exists.'},404);
 return c.json(post,editing?200:201);
}
api.post('/api/admin/posts',c=>savePost(c,false));api.put('/api/admin/posts/:id',c=>savePost(c,true));
api.delete('/api/admin/posts/:id',async c=>{const result=await statement(c.env,'DELETE FROM posts WHERE id=?',c.req.param('id')).run();return result.meta.changes?c.json({ok:true}):c.json({error:'Post not found.'},404);});
api.notFound(c=>c.json({error:'Not found.'},404));
api.onError((error,c)=>{console.error(error.message);return c.json({error:'Unable to complete this request. Check configuration and D1 migrations.'},500);});
async function writeD1Batch(env,writes,label){
 if(!env.DB||!writes.length)return;
 try{for(let index=0;index<writes.length;index+=50)await env.DB.batch(writes.slice(index,index+50));}
 catch(error){console.warn(`D1 ${label} write failed; KV remains the public archive:`,error?.message||String(error));}
}
async function writeD1Status(env,table,sourceId,status,label){
 if(!env.DB)return;
 try{await statement(env,`INSERT INTO ${table}(source,data) VALUES(?,?) ON CONFLICT(source) DO UPDATE SET data=excluded.data`,sourceId,JSON.stringify(status)).run();}
 catch(error){console.warn(`D1 ${label} status write failed; KV remains the public archive:`,error?.message||String(error));}
}
async function syncNewsSource(env,source){
 const checkedAt=new Date().toISOString(),key=NEWS_KV_PREFIX+source.id;
 const [document,existingRows,oldStatusRow]=await Promise.all([
  readKvDocument(env,key),
  optionalRecords(env,`${source.name} news`,'SELECT data FROM articles WHERE source=?',source.id),
  optionalFirst(env,`${source.name} news status`,'SELECT data FROM source_status WHERE source=?',source.id)
 ]);
 const items=new Map(seed.items.filter(item=>item.source===source.id).map(item=>[item.id,item]));
 for(const row of existingRows){const item=recordData(row,'news');if(item?.id&&item.source===source.id)items.set(item.id,item);}
 for(const item of document?.items||[])if(item?.id&&item.source===source.id)items.set(item.id,item);
 const oldStatus=oldStatusRow?recordData(oldStatusRow,`${source.name} news status`):null;
 const previousStatus={...(seed.status[source.id]||{}),...(oldStatus||{}),...(isObject(document?.status)?document.status:{})};
 const savedIncoming=[];let status;
 try{
  const incoming=await collect(source);
  if(!incoming.length)throw new Error('No articles found.');
  for(const article of incoming){
   const saved=mergeArticle(items.get(article.id),article,checkedAt);
   items.set(saved.id,saved);savedIncoming.push(saved);
  }
  status={state:'ok',checkedAt,lastSuccess:checkedAt,message:`${incoming.length} articles found`};
 }catch(error){status={...previousStatus,state:'error',checkedAt,message:String(error?.message||'News refresh failed').slice(0,180)};}
 await writeKvDocument(env,key,{version:1,updatedAt:checkedAt,items:[...items.values()],status});
 const writes=env.DB?savedIncoming.map(article=>statement(env,'INSERT INTO articles(id,source,published_at,data) VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET source=excluded.source,published_at=excluded.published_at,data=excluded.data',article.id,article.source,article.publishedAt,JSON.stringify(article))):[];
 await writeD1Batch(env,writes,`${source.name} news`);
 await writeD1Status(env,'source_status',source.id,status,source.name+' news');
}

function canonicalResourceUrl(value){
 try{const url=new URL(value);url.hash='';if(url.pathname.length>1)url.pathname=url.pathname.replace(/\/+$/,'');return url.href.toLowerCase();}catch{return '';}
}
async function syncResourceSource(env,source){
 const checkedAt=new Date().toISOString(),key=RESOURCE_KV_PREFIX+source.id;
 const [document,existingRows,oldStatusRow]=await Promise.all([
  readKvDocument(env,key),
  optionalRecords(env,`${source.name} resources`,'SELECT data FROM resources WHERE source=?',source.name),
  optionalFirst(env,`${source.name} resource status`,'SELECT data FROM resource_status WHERE source=?',source.id)
 ]);
 const existingItems=existingRows.map(row=>recordData(row,'resource')).filter(item=>item?.source===source.name);
 const documentItems=(document?.items||[]).filter(item=>item?.source===source.name);
 const byId=new Map(mergeResourceItems(resourceSeed.filter(item=>item.source===source.name),existingItems,documentItems).map(item=>[item.id,item]));
 const byUrl=new Map([...byId.values()].map(item=>[canonicalResourceUrl(item.url),item]));
 const oldStatus=oldStatusRow?recordData(oldStatusRow,`${source.name} resource status`):null;
 const previousStatus={...(oldStatus||{}),...(isObject(document?.status)?document.status:{})};
 const savedIncoming=[];let status;
 try{
  const incoming=await collectResources(source);
  if(!incoming.length)throw new Error('No resource listings found.');
  for(const entry of incoming){
   const old=byId.get(entry.id)||byUrl.get(canonicalResourceUrl(entry.url));
   const saved={...old,...entry,id:old?.id||entry.id,firstSeenAt:old?.firstSeenAt||checkedAt,lastSeenAt:checkedAt};
   byId.set(saved.id,saved);byUrl.set(canonicalResourceUrl(saved.url),saved);savedIncoming.push(saved);
  }
  status={state:'ok',checkedAt,lastSuccess:checkedAt,message:`${incoming.length} resources found`};
 }catch(error){status={...previousStatus,state:'error',checkedAt,message:String(error?.message||'Resource refresh failed').slice(0,180)};}
 await writeKvDocument(env,key,{version:1,updatedAt:checkedAt,items:[...byId.values()],status});
 const writes=env.DB?savedIncoming.map(item=>statement(env,'INSERT INTO resources(id,source,updated_at,data) VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET source=excluded.source,updated_at=excluded.updated_at,data=excluded.data',item.id,source.name,checkedAt,JSON.stringify(item))):[];
 await writeD1Batch(env,writes,`${source.name} resources`);
 await writeD1Status(env,'resource_status',source.id,status,source.name+' resources');
}

export async function syncSources(env){
 // Fetch independent providers together so the daily run finishes reliably while
 // every write remains scoped to its own source and existing records are kept.
 await Promise.all([
  ...sources.map(source=>syncNewsSource(env,source)),
  ...resourceSources.map(source=>syncResourceSource(env,source)),
  syncContentMirror(env)
 ]);
 if(env.DB)try{
  await env.DB.batch([
   statement(env,'DELETE FROM admin_sessions WHERE expires<?',Date.now()),
   statement(env,'DELETE FROM login_attempts WHERE expires<?',Date.now())
  ]);
 }catch(error){console.warn('D1 session cleanup failed after the KV refresh:',error?.message||String(error));}
}
