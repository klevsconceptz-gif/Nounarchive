import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {deflateSync} from 'node:zlib';
import {readFile} from 'node:fs/promises';
import {Miniflare,convertV4MiniflareOptions} from 'miniflare';
import {normalizeMirrorUrl} from '../content-mirror.js';
import {sources} from '../../aggregator.js';
import {passwordKey,randomToken} from '../security.js';

const files=['0001_initial.sql','0002_admin_recovery.sql','0003_resources.sql','0004_content_mirror.sql','0005_searchable_file_text.sql'];
const migrations=async db=>{for(const file of files)for(const sql of (await readFile('cloudflare/migrations/'+file,'utf8')).split(';').map(value=>value.trim()).filter(Boolean))await db.prepare(sql).run();};
const mirrorUrl={id:'bbcnoun',name:'BBCNOUN',url:'https://bbcnoun.com.ng/'};
const bbcMirrorSource=sources.find(source=>source.id==='bbcnoun');
const pdfWithText=text=>{
 const content=Buffer.from(`BT /F1 12 Tf 72 720 Td (${text}) Tj ET`,'latin1'),compressed=deflateSync(content);
 return Buffer.concat([Buffer.from(`%PDF-1.7\n1 0 obj\n<< /Length ${compressed.length} /Filter /FlateDecode >>\nstream\n`,'latin1'),compressed,Buffer.from('\nendstream\nendobj\n%%EOF','latin1')]);
};

test('mirror URL policy only accepts approved HTTPS hosts and excludes private result routes',()=>{
 assert.equal(normalizeMirrorUrl(mirrorUrl,'https://bbcnoun.com.ng/notes/?utm_source=mail#section'), 'https://bbcnoun.com.ng/notes');
 assert.equal(normalizeMirrorUrl(mirrorUrl,'https://www.bbcnoun.com.ng/notes/'),'https://www.bbcnoun.com.ng/notes');
 assert.equal(normalizeMirrorUrl(mirrorUrl,'https://evil.example/notes'),null);
 assert.equal(normalizeMirrorUrl(mirrorUrl,'http://bbcnoun.com.ng/notes'),null);
 assert.equal(normalizeMirrorUrl(mirrorUrl,'https://bbcnoun.com.ng/results.php?matric=123'),null,'direct result scripts remain private');
 assert.equal(normalizeMirrorUrl(mirrorUrl,'https://bbcnoun.com.ng/results-checker/lookup'),null,'interactive result-checking routes remain private');
 assert.equal(normalizeMirrorUrl(mirrorUrl,'https://bbcnoun.com.ng/results/lookup'),null,'slash-separated interactive result lookups remain private');
 assert.equal(normalizeMirrorUrl(mirrorUrl,'https://bbcnoun.com.ng/results/checker'),null,'slash-separated result checkers remain private');
 assert.equal(normalizeMirrorUrl(mirrorUrl,'https://bbcnoun.com.ng/student-results'),null,'student-level result routes remain private');
 assert.equal(normalizeMirrorUrl(mirrorUrl,'https://bbcnoun.com.ng/results/2026-exam-release-notice'),'https://bbcnoun.com.ng/results/2026-exam-release-notice','public result notices can be mirrored');
 assert.equal(normalizeMirrorUrl(mirrorUrl,'https://bbcnoun.com.ng/%73tudent-results/student.pdf'),null,'encoded student-result routes are excluded too');
 assert.equal(normalizeMirrorUrl(mirrorUrl,'https://bbcnoun.com.ng/course.php?id=123&token=secret'),'https://bbcnoun.com.ng/course.php?id=123');
 assert.equal(normalizeMirrorUrl(bbcMirrorSource,'https://e-courseware.bbcnoun.com.ng/materials/course-101.pdf'),'https://e-courseware.bbcnoun.com.ng/materials/course-101.pdf');
 assert.equal(normalizeMirrorUrl(bbcMirrorSource,'https://unlisted.bbcnoun.com.ng/materials/course-101.pdf'),null,'only the explicitly allowed courseware host is followed');
 assert.equal(normalizeMirrorUrl(bbcMirrorSource,'https://e-courseware.bbcnoun.com.ng/results/student-records.pdf'),null,'result paths remain excluded on added hosts');
 assert.equal(normalizeMirrorUrl(bbcMirrorSource,'https://bbcnoun.com.ng/courseware/2023_1_GRADUATION_LIST.pdf'),null,'public graduation-list files are not copied into the public collection');
 assert.equal(normalizeMirrorUrl(bbcMirrorSource,'https://bbcnoun.com.ng/courseware/examination_malpractice_list.pdf'),null,'personal or disciplinary lists are excluded');
 assert.equal(normalizeMirrorUrl(bbcMirrorSource,'https://bbcnoun.com.ng/files/results.pdf'),'https://bbcnoun.com.ng/files/results.pdf','text-extractable result notices can be screened before indexing');
 assert.equal(normalizeMirrorUrl(bbcMirrorSource,'https://bbcnoun.com.ng/files/results.xls'),null,'unextractable result files remain excluded');
 assert.ok(bbcMirrorSource.mirrorStartUrls.includes('https://bbcnoun.com.ng/noun-past-questions/'));
 assert.ok(bbcMirrorSource.mirrorStartUrls.includes('https://e-courseware.bbcnoun.com.ng/'));
});

test('daily mirror crawls same-site pages, stores study files in R2, and serves only local URLs',async()=>{
 const html=(title,body)=>`<!doctype html><html><head><title>${title}</title><meta name="description" content="A local study reference"></head><body><header>Navigation should not be in the stored page.</header><main><h1>${title}</h1><article>${body}</article></main><footer>Footer words should not be stored.</footer></body></html>`;
 let includeDailyAddedPage=false,includeUpdatedGuide=false,pastQuestionDownloads=0;
 let pastQuestionText='COS101 past question: Study the von Neumann architecture and describe computing systems.';
 const outboundService=async request=>{
  const url=new URL(request.url);
  if(url.hostname==='bbcnoun.com.ng'){
   if(url.pathname==='/feed/')return new Response('<rss><channel><item><title>BBCNOUN local mirror test headline for students</title><link>https://bbcnoun.com.ng/news/mirror-test</link><description>Test summary.</description></item></channel></rss>',{headers:{'Content-Type':'application/rss+xml'}});
   if(url.pathname==='/robots.txt')return new Response('User-agent: *\nSitemap: https://bbcnoun.com.ng/sitemap.xml\n',{headers:{'Content-Type':'text/plain'}});
   if(url.pathname==='/sitemap.xml')return new Response(`<urlset><url><loc>https://bbcnoun.com.ng/study/course-guide</loc><lastmod>2026-10-21</lastmod></url><url><loc>https://bbcnoun.com.ng/files/past-question.pdf</loc></url><url><loc>https://bbcnoun.com.ng/private-results</loc></url><url><loc>https://bbcnoun.com.ng/records/semester-report</loc></url><url><loc>https://bbcnoun.com.ng/results/official-release-notice</loc></url><url><loc>https://bbcnoun.com.ng/files/results-release-notice.pdf</loc></url><url><loc>https://bbcnoun.com.ng/files/results.pdf</loc></url><url><loc>https://bbcnoun.com.ng/results/scanned-notice.pdf</loc></url>${includeDailyAddedPage?'<url><loc>https://bbcnoun.com.ng/study/daily-added</loc><lastmod>2026-10-29</lastmod></url>':''}</urlset>`,{headers:{'Content-Type':'application/xml'}});
   if(url.pathname==='/')return new Response(html('BBCNOUN Study Collection','<p>Root page includes a course guide.</p><a href="/study/course-guide">Course guide</a>'),{headers:{'Content-Type':'text/html'}});
   if(url.pathname==='/study/course-guide')return new Response(html('Course Guide',`${includeUpdatedGuide?'<p>The sylvanite course guide revision contains newly indexed material.</p>':'<p>This locally mirrored course guide contains a searchable paragraph for the syllabus and course study plan.</p>'}<a href="/files/past-question.pdf">Download the past question PDF</a><a href="/files/unknown-length.pdf">Large file without a size header</a><a href="/files/private-register.pdf">Course register PDF</a><a href="/download.php?id=graduation-list" download>Download public file</a><a href="https://outside.example/private.pdf">External file must be ignored</a><script>unsafe injected content</script>`),{headers:{'Content-Type':'text/html'}});
   if(url.pathname==='/results/official-release-notice')return new Response(html('Results Release Notice','<p>Public notice: the 2026 examination-results release schedule will be announced after the academic review period.</p>'),{headers:{'Content-Type':'text/html'}});
   if(url.pathname==='/files/results-release-notice.pdf'){const pdf=pdfWithText('The 2026 examination-results release schedule will be announced after the academic review period. See the public schedule for updates.');return new Response(pdf,{headers:{'Content-Type':'application/pdf','Content-Disposition':'attachment; filename="results-release-notice.pdf"','Content-Length':String(pdf.length)}});}
   if(url.pathname==='/files/results.pdf'){const pdf=pdfWithText('Student Name Matriculation Number Course Grade Alice Example NOU12345678 ABC101 A semester result sheet containing individual student grades and identifying records.');return new Response(pdf,{headers:{'Content-Type':'application/pdf','Content-Disposition':'attachment; filename="results.pdf"','Content-Length':String(pdf.length)}});}
   if(url.pathname==='/results/scanned-notice.pdf')return new Response(Buffer.from('%PDF-1.7%%EOF','latin1'),{headers:{'Content-Type':'application/pdf','Content-Disposition':'attachment; filename="notice-scan.pdf"','Content-Length':'13'}});
   if(url.pathname==='/study/daily-added')return new Response(html('Daily Added Study Guide','<p>This page appeared in the updated sitemap after the initial crawl.</p>'),{headers:{'Content-Type':'text/html'}});
   if(url.pathname==='/private-results'||url.pathname==='/records/semester-report')return new Response(html('Private results notice','<table><thead><tr><th>Student Name</th><th>Matriculation Number</th><th>Course</th><th>Grade</th></tr></thead><tbody><tr><td>Alice Example</td><td>NOU12345678</td><td>ABC101</td><td>A</td></tr></tbody></table>'),{headers:{'Content-Type':'text/html'}});
   if(url.pathname==='/files/past-question.pdf'){pastQuestionDownloads++;const pdf=pdfWithText(pastQuestionText);return new Response(pdf,{headers:{'Content-Type':'application/pdf','Content-Disposition':'attachment; filename="past-question.pdf"','Content-Length':String(pdf.length)}});}
   if(url.pathname==='/files/private-register.pdf'){const pdf=pdfWithText('Student Name Matriculation Number Course Grade Alice Example NOU12345678 ABC101 A');return new Response(pdf,{headers:{'Content-Type':'application/pdf','Content-Disposition':'attachment; filename="private-register.pdf"','Content-Length':String(pdf.length)}});}
   if(url.pathname==='/files/unknown-length.pdf')return new Response(new ReadableStream({start(controller){controller.enqueue(new Uint8Array(20_000_001));controller.close();}}),{headers:{'Content-Type':'application/pdf','Content-Disposition':'attachment; filename="unknown-length.pdf"'}});
   if(url.pathname==='/download.php')return new Response(new Uint8Array([37,80,68,70]),{headers:{'Content-Type':'application/pdf','Content-Disposition':'attachment; filename="2023_1_GRADUATION_LIST.pdf"','Content-Length':'4'}});
  }
  if(url.hostname==='e-courseware.bbcnoun.com.ng'){
   if(url.pathname==='/robots.txt')return new Response('User-agent: *\nSitemap: https://e-courseware.bbcnoun.com.ng/sitemap.xml\n',{headers:{'Content-Type':'text/plain'}});
   if(url.pathname==='/sitemap.xml')return new Response('<urlset><url><loc>https://e-courseware.bbcnoun.com.ng/courses/abc101-material.html</loc></url><url><loc>https://e-courseware.bbcnoun.com.ng/files/term-2023-paper.pdf</loc></url><url><loc>https://e-courseware.bbcnoun.com.ng/results/private.pdf</loc></url></urlset>',{headers:{'Content-Type':'application/xml'}});
   if(url.pathname==='/')return new Response(html('BBCNOUN Courseware','<p>Public course-material index.</p><a href="/courses/abc101-material.html">ABC101 Course Material</a>'),{headers:{'Content-Type':'text/html'}});
   if(url.pathname==='/courses/abc101-material.html')return new Response(html('ABC101 Course Material','<p>Downloadable study notes for ABC101 and introductory accounting.</p><a href="/files/abc101-course-material.pdf">Download ABC101 course material</a>'),{headers:{'Content-Type':'text/html'}});
   if(url.pathname==='/files/abc101-course-material.pdf')return new Response(new Uint8Array([37,80,68,70,45,49,46,55]),{headers:{'Content-Type':'application/pdf','Content-Disposition':'attachment; filename="abc101-course-material.pdf"','Content-Length':'8'}});
   if(url.pathname==='/files/term-2023-paper.pdf')return new Response(new Uint8Array([37,80,68,70,45,49,46,54]),{headers:{'Content-Type':'application/pdf','Content-Disposition':'attachment; filename="term-2023-paper.pdf"','Content-Length':'8'}});
  }
  if(url.hostname==='nounupdate.com'){
   if(url.pathname==='/sitemap.xml')return new Response('<sitemapindex><sitemap><loc>https://nounupdate.com/sitemap-courses.xml</loc></sitemap></sitemapindex>',{headers:{'Content-Type':'application/xml'}});
   if(url.pathname==='/sitemap-courses.xml')return new Response('<urlset><url><loc>https://nounupdate.com/courses/ABC101</loc></url></urlset>',{headers:{'Content-Type':'application/xml'}});
   if(url.pathname==='/courses/ABC101')return new Response(html('ABC101 Course Material','<p>Public course material.</p><a href="/file-course-materials/ABC101.pdf">Download ABC101 material</a>'),{headers:{'Content-Type':'text/html'}});
   if(url.pathname==='/file-course-materials/ABC101.pdf')return new Response(new Uint8Array([37,80,68,70,45,49,46,52]),{headers:{'Content-Type':'application/pdf','Content-Disposition':'attachment; filename="ABC101.pdf"','Content-Length':'8'}});
   if(url.pathname==='/news/')return new Response(html('NOUN Update News List','<article><h2><a href="/news/example-update">NOUN Update publishes a local mirror test notice</a></h2><p>Test notice excerpt.</p></article>'),{headers:{'Content-Type':'text/html'}});
   if(url.pathname==='/')return new Response(html('NOUN Update Resources','<a href="/courses/course-notes">Course notes and study materials</a>'),{headers:{'Content-Type':'text/html'}});
  }
  if(url.hostname==='puredu.net')return new Response(html('Puredu Campus Report','<article><h2><a href="/post/example-update">Puredu published a local mirror test report</a></h2><p>Report summary.</p></article>'),{headers:{'Content-Type':'text/html'}});
  if(['nounupdate.com','puredu.net'].includes(url.hostname)&&url.pathname==='/robots.txt')return new Response('User-agent: *\n',{headers:{'Content-Type':'text/plain'}});
  return new Response('Not found',{status:404,headers:{'Content-Type':'text/plain'}});
 };
 const mf=new Miniflare(convertV4MiniflareOptions({modules:true,scriptPath:'dist/worker/worker.js',compatibilityDate:'2026-10-30',compatibilityFlags:['nodejs_compat','service_binding_extra_handlers'],d1Databases:['DB'],kvNamespaces:{kv:'test-kv'},r2Buckets:{CONTENT:'test-content'},bindings:{STUDENT_RESULTS_ENCRYPTION_KEY:randomBytes(32).toString('base64url')},outboundService}));
 try{
  const db=await mf.getD1Database('DB');await migrations(db);
  const bucket=await mf.getR2Bucket('CONTENT'),oldObjectKey='mirror/bbcnoun/old-result-file.pdf',now='2026-10-01T00:00:00.000Z';
  await bucket.put(oldObjectKey,new Uint8Array([1,2,3]));
  await db.prepare(`INSERT INTO mirror_documents(id,source,canonical_url,title,description,content_text,content_type,first_seen_at,last_seen_at,content_hash,metadata) VALUES(?,?,?,?,?,?,'text/html',?,?,?,'{}')`).bind('c'.repeat(32),'bbcnoun','https://bbcnoun.com.ng/records/semester-report','Old report','Old summary','Student Name Matriculation Number Grade Alice Example NOU12345678 A',now,now,'old-hash').run();
  await db.prepare(`INSERT INTO mirror_assets(id,document_id,source,source_url,object_key,file_name,content_type,byte_size,first_seen_at,last_seen_at) VALUES(?,?,?,?,?,?,?,?,?,?)`).bind('d'.repeat(32),'c'.repeat(32),'bbcnoun','https://bbcnoun.com.ng/records/semester-report-file.pdf',oldObjectKey,'old-result-file.pdf','application/pdf',3,now,now).run();
  const worker=await mf.getWorker();const result=await worker.scheduled({scheduledTime:new Date(),cron:'0 0 * * *'});assert.equal(result.outcome,'ok');
  const documents=(await db.prepare('SELECT id,canonical_url,title,content_text FROM mirror_documents').all()).results;
  const guide=documents.find(item=>item.title==='Course Guide');assert.ok(guide);assert.doesNotMatch(guide.content_text,/Navigation should not|Footer words|unsafe injected/i);
  const resultsNotice=documents.find(item=>item.title==='Results Release Notice');assert.ok(resultsNotice,'public results notices from configured sources are indexed');assert.match(resultsNotice.content_text,/2026 examination-results release schedule/);
  const resultNoticeAsset=await db.prepare("SELECT id,document_id,extracted_text FROM mirror_assets WHERE file_name='results-release-notice.pdf'").first();assert.ok(resultNoticeAsset,'text-readable public results PDFs can be screened and indexed');assert.match(resultNoticeAsset.extracted_text,/release schedule/);
  assert.equal(documents.some(item=>/private-results|semester-report/.test(item.canonical_url)),false);
  assert.equal(documents.some(item=>/Alice Example|NOU12345678/.test(item.content_text)),false);
  assert.equal(await bucket.get(oldObjectKey),null,'previous public files are removed when a page becomes sensitive');
  assert.equal(await db.prepare('SELECT id FROM mirror_assets WHERE id=?').bind('d'.repeat(32)).first(),null);
  const asset=(await db.prepare('SELECT id,object_key,source_url,document_id,byte_size,extracted_text FROM mirror_assets WHERE file_name=?').bind('past-question.pdf').first());assert.ok(asset);assert.match(asset.object_key,/^mirror\/bbcnoun\//);assert.ok(asset.document_id);assert.match(asset.extracted_text,/von Neumann architecture/);
  const indexedDocument=await db.prepare('SELECT title,description,content_text FROM mirror_search_fts WHERE record_id=?').bind('document:'+guide.id).first();assert.equal(indexedDocument.title,'Course Guide');assert.match(indexedDocument.content_text,/searchable paragraph/);
  const indexedAsset=await db.prepare('SELECT document_id,file_name,extracted_text FROM mirror_search_fts WHERE record_id=?').bind('asset:'+asset.id).first();assert.equal(indexedAsset.document_id,guide.id);assert.equal(indexedAsset.file_name,'past-question.pdf');assert.match(indexedAsset.extracted_text,/von Neumann architecture/);
  const privateFile=await db.prepare("SELECT state,last_error FROM mirror_crawl_queue WHERE source='bbcnoun' AND url='https://bbcnoun.com.ng/files/private-register.pdf' AND kind='asset'").first();assert.equal(privateFile.state,'done');assert.match(privateFile.last_error,/identifiable student results/);assert.equal(await db.prepare("SELECT id FROM mirror_assets WHERE source_url='https://bbcnoun.com.ng/files/private-register.pdf'").first(),null);
  const privateResultsFile=await db.prepare("SELECT state,last_error FROM mirror_crawl_queue WHERE source='bbcnoun' AND url='https://bbcnoun.com.ng/files/results.pdf' AND kind='asset'").first();assert.equal(privateResultsFile.state,'done');assert.match(privateResultsFile.last_error,/identifiable student results/);assert.equal(await db.prepare("SELECT id FROM mirror_assets WHERE source_url='https://bbcnoun.com.ng/files/results.pdf'").first(),null);
  const scannedResultsFile=await db.prepare("SELECT state,last_error FROM mirror_crawl_queue WHERE source='bbcnoun' AND url='https://bbcnoun.com.ng/results/scanned-notice.pdf' AND kind='asset'").first();assert.equal(scannedResultsFile.state,'done');assert.match(scannedResultsFile.last_error,/no readable text/);assert.equal(await db.prepare("SELECT id FROM mirror_assets WHERE source_url='https://bbcnoun.com.ng/results/scanned-notice.pdf'").first(),null);
  const oversized=await db.prepare("SELECT state,last_error FROM mirror_crawl_queue WHERE source='bbcnoun' AND url='https://bbcnoun.com.ng/files/unknown-length.pdf' AND kind='asset'").first();assert.equal(oversized.state,'error');assert.match(oversized.last_error,/without a Content-Length header are limited to 20 MB/);
  assert.equal(await db.prepare("SELECT id FROM mirror_assets WHERE source_url='https://bbcnoun.com.ng/files/unknown-length.pdf'").first(),null);
  const personalFile=await db.prepare("SELECT state,last_error FROM mirror_crawl_queue WHERE source='bbcnoun' AND url='https://bbcnoun.com.ng/download.php?id=graduation-list' AND kind='asset'").first();assert.equal(personalFile.state,'done');assert.match(personalFile.last_error,/personal student records/);assert.equal(await db.prepare("SELECT id FROM mirror_assets WHERE source_url='https://bbcnoun.com.ng/download.php?id=graduation-list'").first(),null);
  const object=await bucket.get(asset.object_key);assert.ok(object);assert.equal(object.size,asset.byte_size);assert.ok(object.size>8);assert.equal(pastQuestionDownloads,1);
  const courseDocument=documents.find(item=>item.title==='ABC101 Course Material');assert.ok(courseDocument,'the explicitly seeded courseware host is crawled');
  const courseAsset=await db.prepare("SELECT id,object_key FROM mirror_assets WHERE file_name='abc101-course-material.pdf'").first();assert.ok(courseAsset);
  assert.ok(await bucket.get(courseAsset.object_key));
  const fileSearch=await mf.dispatchFetch('https://nounarchive.test/api/content?q=course&category=Study+materials&files=1');assert.equal(fileSearch.status,200);
  const fileSearchPayload=await fileSearch.json();assert.equal(fileSearchPayload.filesOnly,true);assert.ok(fileSearchPayload.items.length>=2);
  assert.ok(fileSearchPayload.items.every(item=>item.assetCount>0));
  const filenameSearch=await mf.dispatchFetch('https://nounarchive.test/api/content?q=term+2023+paper&category=Study+materials&files=1');
  const filenameMatches=await filenameSearch.json();assert.ok(filenameMatches.items.some(item=>item.title==='term-2023-paper.pdf'),'search also finds standalone downloads by a human-readable filename');
  const evidenceSearch=await mf.dispatchFetch('https://nounarchive.test/api/content?q=Neumann+architecture');assert.equal(evidenceSearch.status,200);const evidence=await evidenceSearch.json();assert.ok(evidence.items.some(item=>item.id===guide.id));assert.match(evidence.items.find(item=>item.id===guide.id).excerpt,/von Neumann architecture/i);assert.match(evidence.answer.summary,/von Neumann architecture/i);assert.ok(evidence.answer.evidence[0].detailUrl.startsWith('/mirror.html?id='));assert.ok(!JSON.stringify(evidence).includes('https://bbcnoun.com.ng'));
  const textAssetDetail=await (await mf.dispatchFetch('https://nounarchive.test/api/content/'+guide.id)).json();assert.match(textAssetDetail.assets.find(item=>item.id===asset.id).textExcerpt,/von Neumann architecture/i);
  const search=await mf.dispatchFetch('https://nounarchive.test/api/content?q=syllabus');assert.equal(search.status,200);const response=await search.json();assert.ok(response.items.some(item=>item.id===guide.id));assert.ok(!JSON.stringify(response).includes('https://bbcnoun.com.ng'));assert.ok(!JSON.stringify(response).includes('source'));
  const resultsSearch=await (await mf.dispatchFetch('https://nounarchive.test/api/content?q=results+release&category=Academics')).json();assert.ok(resultsSearch.items.some(item=>item.id===resultsNotice.id),'public result notices are searchable from the configured-site mirror');assert.ok(!JSON.stringify(resultsSearch).includes('bbcnoun.com.ng'));
  const resultFileSearch=await (await mf.dispatchFetch('https://nounarchive.test/api/content?q=results+release')).json();assert.ok(resultFileSearch.items.some(item=>item.id===resultNoticeAsset.document_id),'text-readable result notice PDFs are searchable too');
  const folderResponse=await mf.dispatchFetch('https://nounarchive.test/api/content/folders');assert.equal(folderResponse.status,200);const folderListing=await folderResponse.json();assert.equal(folderListing.limited,false);assert.ok(folderListing.items.some(item=>item.path==='/study'&&item.documentCount>0));assert.ok(folderListing.items.some(item=>item.path==='/files'&&item.fileCount>0));assert.ok(!JSON.stringify(folderListing).includes('https://bbcnoun.com.ng'));
  const folderSearch=await (await mf.dispatchFetch('https://nounarchive.test/api/content?folder=%2Fstudy')).json();assert.ok(folderSearch.items.some(item=>item.id===guide.id));assert.ok(folderSearch.items.every(item=>item.metadata.folder==='/study'));
  const invalidFolder=await mf.dispatchFetch('https://nounarchive.test/api/content?folder=%2F..%2Fprivate');assert.equal(invalidFolder.status,400);
  const detail=await (await mf.dispatchFetch('https://nounarchive.test/api/content/'+guide.id)).json();assert.equal(detail.title,'Course Guide');assert.match(detail.content,/searchable paragraph/);assert.equal(detail.metadata.path,'/study/course-guide');assert.equal(detail.metadata.folder,'/study');assert.equal(detail.assets[0].path,'/files/past-question.pdf');assert.equal(detail.assets[0].folder,'/files');assert.equal(detail.assets[0].downloadUrl,'/api/content/assets/'+asset.id);assert.ok(!JSON.stringify(detail).includes('canonical_url'));assert.ok(!JSON.stringify(detail).includes('https://bbcnoun.com.ng'));
  const download=await mf.dispatchFetch('https://nounarchive.test'+detail.assets[0].downloadUrl);assert.equal(download.status,200);assert.equal(download.headers.get('content-type'),'application/octet-stream');assert.match(download.headers.get('content-disposition'),/attachment/);assert.equal((await download.arrayBuffer()).byteLength,asset.byte_size);
  includeDailyAddedPage=true;includeUpdatedGuide=true;
  pastQuestionText='COS101 update: Quantum computing architectures use qubits in modern systems.';
  await db.prepare("UPDATE mirror_crawl_state SET last_discovery_at='2000-01-01T00:00:00.000Z' WHERE source='bbcnoun'").run();
  await db.prepare("UPDATE mirror_crawl_queue SET updated_at='2000-01-01T00:00:00.000Z' WHERE source='bbcnoun' AND kind='sitemap' AND state='done'").run();
  await db.prepare("UPDATE mirror_crawl_queue SET updated_at='2000-01-01T00:00:00.000Z' WHERE source='bbcnoun' AND kind='page' AND state='done' AND url='https://bbcnoun.com.ng/study/course-guide'").run();
  await db.prepare("UPDATE mirror_crawl_queue SET updated_at='2000-01-01T00:00:00.000Z' WHERE source='bbcnoun' AND kind='asset' AND state='done' AND url='https://bbcnoun.com.ng/files/past-question.pdf'").run();
  const refreshed=await worker.scheduled({scheduledTime:new Date(),cron:'0 0 * * *'});assert.equal(refreshed.outcome,'ok');
  const added=await db.prepare("SELECT id,title FROM mirror_documents WHERE title='Daily Added Study Guide'").first();assert.ok(added,'a later scheduled crawl refreshes completed sitemaps');assert.equal(pastQuestionDownloads,2,'stale downloadable files are revisited in a daily rotation');
  const updatedDocument=await db.prepare('SELECT content_text FROM mirror_search_fts WHERE record_id=?').bind('document:'+guide.id).first();assert.match(updatedDocument.content_text,/sylvanite course guide revision/);
  const updatedAsset=await db.prepare('SELECT extracted_text FROM mirror_search_fts WHERE record_id=?').bind('asset:'+asset.id).first();assert.match(updatedAsset.extracted_text,/Quantum computing architectures/);assert.doesNotMatch(updatedAsset.extracted_text,/von Neumann architecture/);
  const updatedDocumentSearch=await (await mf.dispatchFetch('https://nounarchive.test/api/content?q=sylvanite')).json();assert.ok(updatedDocumentSearch.items.some(item=>item.id===guide.id),'updated page text is reindexed for FTS search');
  const updatedAssetSearch=await (await mf.dispatchFetch('https://nounarchive.test/api/content?q=qubits')).json();assert.ok(updatedAssetSearch.items.some(item=>item.id===guide.id),'updated extracted file text is reindexed for FTS search');
  const removedAssetSearch=await (await mf.dispatchFetch('https://nounarchive.test/api/content?q=Neumann')).json();assert.equal(removedAssetSearch.items.some(item=>item.id===guide.id),false,'replaced file text is removed from the FTS index');
  const nounUpdateCourse=await db.prepare("SELECT id,title FROM mirror_documents WHERE source='nounupdate' AND title='ABC101 Course Material'").first();assert.ok(nounUpdateCourse,'the public sitemap index discovers course pages');
  const nounUpdateAsset=await db.prepare("SELECT object_key FROM mirror_assets WHERE source='nounupdate' AND file_name='ABC101.pdf'").first();assert.ok(nounUpdateAsset&&await bucket.get(nounUpdateAsset.object_key),'a course page discovered through a nested sitemap yields a local file');
 }finally{await mf.dispose();}
});

test('student results import is authenticated, encrypted at rest, paginated and excluded from public APIs',async()=>{
 const password='local-only-test-password',salt=randomToken(),hash=`pbkdf2-sha256$100000$${salt}$${await passwordKey(password,salt)}`,key=randomBytes(32).toString('base64url');
 const mf=new Miniflare(convertV4MiniflareOptions({modules:true,scriptPath:'dist/worker/worker.js',compatibilityDate:'2026-10-30',compatibilityFlags:['nodejs_compat'],d1Databases:['DB'],bindings:{ADMIN_PASSWORD_HASH:hash,STUDENT_RESULTS_ENCRYPTION_KEY:key}}));
 try{
  const db=await mf.getD1Database('DB');await migrations(db);
  const request=(path,method='GET',body,token='')=>mf.dispatchFetch('https://nounarchive.test/api'+path,{method,headers:{'Content-Type':'application/json','CF-Connecting-IP':'192.0.2.17','X-Nounarchive-Admin':'1','X-CSRF-Token':token,Cookie:cookie},...(body===undefined?{}:{body:JSON.stringify(body)})});
  let cookie='';
  assert.equal((await request('/admin/student-results/batches')).status,401);
  const login=await request('/admin/login','POST',{username:'Administrator',password});assert.equal(login.status,200);cookie=login.headers.get('set-cookie').split(';')[0];const csrf=(await login.json()).csrf;
  const created=await request('/admin/student-results/batches','POST',{format:'json',totalRecords:2},csrf);assert.equal(created.status,201);const {batchId}=await created.json();
  const records=[{studentName:'Private Example',matricNumber:'NOU12345678',course:'ABC101',grade:'A'},{studentName:'Private Other',matricNumber:'NOU87654321',course:'XYZ202',grade:'B'}];
  const imported=await request(`/admin/student-results/batches/${batchId}/import`,'POST',{offset:0,records},csrf);assert.equal(imported.status,200);assert.deepEqual(await imported.json(),{batchId,importedRecords:2,totalRecords:2,complete:true});
  const stored=(await db.prepare('SELECT ciphertext,iv FROM private_student_results WHERE batch_id=? ORDER BY row_index').bind(batchId).all()).results;
  assert.equal(stored.length,2);assert.ok(stored.every(row=>!row.ciphertext.includes('Private Example')&&!row.ciphertext.includes('NOU12345678')));
  const list=await request('/admin/student-results/batches');assert.equal(list.status,200);assert.equal((await list.json()).batches[0].imported_records,2);
  const page=await request(`/admin/student-results/batches/${batchId}?limit=1&offset=0`);assert.equal(page.status,200);const first=await page.json();assert.equal(first.items.length,1);assert.deepEqual(first.items[0].data,records[0]);assert.equal(first.nextOffset,1);
  const second=await request(`/admin/student-results/batches/${batchId}?limit=1&offset=1`);assert.deepEqual((await second.json()).items[0].data,records[1]);
  const publicSearch=await mf.dispatchFetch('https://nounarchive.test/api/content?q=private+example');assert.equal(publicSearch.status,200);assert.equal((await publicSearch.json()).items.length,0);
  assert.equal((await mf.dispatchFetch('https://nounarchive.test/api/admin/student-results/batches')).status,401);
  assert.equal((await request('/admin/logout','POST',{},csrf)).status,200);
  const deleted=await request(`/admin/student-results/batches/${batchId}`,'DELETE',{},csrf);assert.equal(deleted.status,401);
 }finally{await mf.dispose();}
});
