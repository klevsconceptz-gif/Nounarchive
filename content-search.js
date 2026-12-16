const STOP_WORDS = new Set([
  'a','an','and','are','as','at','be','been','by','can','could','do','does','for','from','get','give','how','i','in','is','it','me','my','of','on','or','please','provide','requested','search','show','tell','that','the','this','to','with','would'
]);
const ALIASES = new Map([
  ['courseware',['course','material']],
  ['materials',['material']],
  ['questions',['question']],
  ['papers',['paper','question']],
  ['examinations',['exam']],
  ['exams',['exam']],
  ['files',['file']],
  ['documents',['document']],
  ['summaries',['summary']],
  ['tmas',['tma']],
  ['mocks',['mock','practice']]
]);

export function contentSearchTerms(value='') {
  const normalized=String(value).normalize('NFKD').replace(/[\u0300-\u036f]/g,'').toLowerCase();
  const terms=new Set();
  const add=term=>{
    if(!term||term.length<2||STOP_WORDS.has(term))return;
    terms.add(term);
    for(const alias of ALIASES.get(term)||[])if(alias.length>1)terms.add(alias);
    if(term.length>4&&term.endsWith('ies'))terms.add(term.slice(0,-3)+'y');
    else if(term.length>4&&term.endsWith('s')&&!term.endsWith('ss'))terms.add(term.slice(0,-1));
  };
  for(const token of normalized.match(/[a-z0-9]+/g)||[])add(token);
  for(const match of normalized.matchAll(/\b([a-z]{2,8})[\s_-]*(\d{2,4}[a-z]?)\b/g))add(match[1]+match[2]);
  return [...terms].slice(0,12);
}

function fold(value) {
  return String(value??'').normalize('NFKD').replace(/[\u0300-\u036f]/g,'').toLowerCase();
}

function publicText(value,limit=1200) {
  return String(value??'').replace(/(?:https?:\/\/|www\.)[^\s<>\"'`]+/gi,'').replace(/\s+/g,' ').trim().slice(0,limit);
}

export function scoreContentItem(query,item={}) {
  const terms=contentSearchTerms(query);
  if(!terms.length)return 0;
  const fields=[
    [fold(item.title),32],
    [fold(item.fileName||item.fileNames),28],
    [fold(item.description),16],
    [fold(item.headings||item.metadata?.headings),12],
    [fold(item.tags||item.metadata?.tags),10],
    [fold(item.keywords||item.metadata?.keywords),10],
    [fold(item.path||item.metadata?.path),8],
    [fold(item.excerpt),7],
    [fold(item.content),4],
    [fold(item.metadata),2]
  ];
  let score=0,matched=0;
  for(const term of terms){
    let best=0;
    for(const [text,weight] of fields)if(text.includes(term))best=Math.max(best,weight);
    if(best){score+=best;matched++;}
  }
  const normalizedQuery=fold(query).replace(/[^a-z0-9]+/g,' ').trim();
  const title=fold(item.title).replace(/[^a-z0-9]+/g,' ').trim();
  if(normalizedQuery&&title.includes(normalizedQuery))score+=60;
  if(terms.length>1&&matched===terms.length)score+=24;
  else if(matched>1)score+=Math.round(12*matched/terms.length);
  return score;
}

function relevantExcerpt(query,item) {
  const text=String(item.excerpt||item.description||item.content||item.title||'').replace(/\s+/g,' ').trim();
  if(!text)return 'Open the indexed record to view its available details.';
  const terms=contentSearchTerms(query);
  const sentences=(text.match(/[^.!?]+[.!?]?/g)||[text]).map(value=>value.trim()).filter(Boolean);
  const ranked=sentences.map((sentence,index)=>({sentence,index,score:terms.reduce((sum,term)=>sum+(fold(sentence).includes(term)?1:0),0)}));
  ranked.sort((a,b)=>b.score-a.score||a.index-b.index);
  const chosen=ranked[0]?.sentence||text;
  return chosen.length>360?chosen.slice(0,357).trimEnd()+'…':chosen;
}

function resourceSuggestions(query,resources=[]) {
  const candidates=resources.filter(item=>item&&typeof item.id==='string'&&typeof item.title==='string')
    .map(item=>({item,score:scoreContentItem(query,item)}))
    .filter(entry=>entry.score>0)
    .sort((a,b)=>b.score-a.score||a.item.title.localeCompare(b.item.title))
    .slice(0,3)
    .map(({item})=>({title:publicText(item.title,160),description:publicText(item.description||'Open this local study workspace.',280),href:'/tool.html?id='+encodeURIComponent(item.id)}));
  if(candidates.length)return candidates;
  return [{title:'Student resource directory',description:'Browse the locally implemented study tools and resource workspaces.',href:'/resources.html'}];
}

export function buildGroundedAnswer(query,items=[],{filesOnly=false,resources=[]}={}) {
  const q=String(query||'').trim();
  if(!q)return null;
  const matches=items.slice(0,3).map(item=>{
    const id=/^[a-f0-9]{32}$/i.test(String(item.id||''))?item.id:'';
    return {
      id,
      title:publicText(item.title||'Indexed public document',500),
      excerpt:publicText(relevantExcerpt(q,item),600),
      detailUrl:id?'/mirror.html?id='+encodeURIComponent(id):'/mirror.html'
    };
  });
  if(matches.length){
    return {
      state:'matched',
      method:'extractive',
      summary:`Best indexed match: ${matches[0].title}. ${matches[0].excerpt}`,
      evidence:matches,
      suggestions:[]
    };
  }
  return {
    state:'no-match',
    method:'catalog-fallback',
    summary:filesOnly
      ? 'No matching downloaded public file is indexed yet. Try a course code or shorter phrase; this collection does not search private student-result databases.'
      : 'No indexed public document matched that exact request yet. Here are the closest local workspaces; try a course code, title, or shorter phrase for another search.',
    evidence:[],
    suggestions:resourceSuggestions(q,resources)
  };
}
