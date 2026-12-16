import {test} from 'node:test';
import assert from 'node:assert/strict';
import {buildGroundedAnswer,contentSearchTerms,scoreContentItem} from '../content-search.js';

test('search terms normalise plurals, course codes and common archive vocabulary',()=>{
 const terms=contentSearchTerms('COS 101 course materials and past questions');
 assert.ok(terms.includes('cos101'));
 assert.ok(terms.includes('material'));
 assert.ok(terms.includes('question'));
 assert.ok(!terms.includes('and'));
});

test('content scoring ranks title and filename matches above body-only mentions',()=>{
 const titleMatch=scoreContentItem('COS101 past questions',{title:'COS101 Past Question Archive'});
 const filenameMatch=scoreContentItem('COS101 past questions',{title:'Public study material',fileName:'COS101-past-question.pdf'});
 const bodyMatch=scoreContentItem('COS101 past questions',{title:'Public study material',content:'This paragraph mentions COS101 and a past question.'});
 assert.ok(titleMatch>filenameMatch);
 assert.ok(filenameMatch>bodyMatch);
});

test('grounded answers quote local indexed evidence and never return source URLs',()=>{
 const id='a'.repeat(32),answer=buildGroundedAnswer('COS101 study guide',[{
  id,title:'COS101 Study Guide',excerpt:'COS101 introduces computing concepts and the course assessment format.',description:'Read the local outline at https://provider.example/courses/COS101.'
 }]);
 assert.equal(answer.state,'matched');assert.equal(answer.method,'extractive');
 assert.match(answer.summary,/COS101 introduces computing concepts/);
 assert.equal(answer.evidence[0].detailUrl,'/mirror.html?id='+id);
 assert.doesNotMatch(JSON.stringify(answer),/https?:\/\//);
});

test('unmatched searches return a cautious no-match response and internal suggestions only',()=>{
 const answer=buildGroundedAnswer('unlisted topic',[],{resources:[{id:'course-materials',title:'Unlisted topic workspace',description:'A local course shelf.',url:'https://nounupdate.example/courses'}]});
 assert.equal(answer.state,'no-match');assert.equal(answer.evidence.length,0);
 assert.match(answer.summary,/No indexed public document matched/);
 assert.equal(answer.suggestions[0].href,'/tool.html?id=course-materials');
 assert.ok(answer.suggestions.every(item=>item.href.startsWith('/')));
 assert.doesNotMatch(JSON.stringify(answer),/https?:\/\//);
});
