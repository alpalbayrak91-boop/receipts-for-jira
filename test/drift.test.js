import {test} from 'node:test';
import assert from 'node:assert/strict';
import {audit} from '../src/engine/audit.js';
import {buildReceipt, gate, verifyReceipt} from '../src/engine/receipt.js';
const t=text=>({type:'text',text});
const p=s=>({type:'paragraph',content:[t(s)]});
const doc=(...content)=>({type:'doc',version:1,content});
const note=(id, text)=>({id:String(id),body:doc(p(text))});
const first='Export all rows as CSV', second='Keep non-Latin names';
const evidence=[note(1,'AC1 https://example.org/csv'),note(2,'AC2 https://example.org/encoding')];
const sample=(list=[first,second],comments=evidence)=>({key:'TEAM-1',description:doc({type:'heading',attrs:{level:2},content:[t('Acceptance criteria')]},{type:'bulletList',content:list.map(s=>({type:'listItem',content:[p(s)]}))}),comments});
const original=sample();
const previous=buildReceipt(audit(original),original);
const swap=sample([second,first]);
test('reordering cannot silently transfer the original approval',()=>{
 assert.equal(gate(previous,swap).status,'stale');
 assert.equal(audit(swap).verdict,'PASS');
 const result=audit(swap,previous);
 assert.equal(result.verdict,'HOLD');
 assert.equal(result.counts.proven,0);
 assert.equal(result.changes.length,2);
 assert.ok(result.criteria.every(c=>c.evidence[0].carried));
});
test('repeated audits cannot erase a HOLD',()=>{
 let rec=previous;
 for(let i=0;i<5;i++){
  const result=audit(swap,rec);
  rec=buildReceipt(result,swap,{prevHash:rec.receiptHash});
  assert.ok(verifyReceipt(rec));assert.equal(gate(rec,swap).allow,false);
  assert.equal(result.verdict,'HOLD');
 }
});
test('reconfirming a single changed item is enough, even with the same link',()=>{
 const edit=sample(['Export selected rows as CSV',second]);
 const result=audit(edit,previous);
 assert.equal(result.counts.proven,1);
 const pending=buildReceipt(result,edit);
 const confirmed=sample(['Export selected rows as CSV',second],[...evidence,note(3,'AC1 https://example.org/csv')]);
 const now=audit(confirmed,pending);
 assert.equal(now.verdict,'PASS');
 const accepted=buildReceipt(now,confirmed);
 assert.equal(gate(accepted,confirmed).allow,true);
 assert.equal(audit(edit,accepted).verdict,'HOLD');
});
test('only whitespace edits leave wording intact',()=>{
 assert.equal(audit(sample(['Export  all rows as CSV',second]),previous).verdict,'PASS');
 assert.equal(audit(sample(['Export all rows as csv',second]),previous).verdict,'HOLD');
});
test('links stay attached when a second criterion is appended',()=>{
 const x=sample([first,second,'Allow sorting'],[...evidence,note(3,'AC3 https://example.org/sort')]);
 assert.equal(audit(x,previous).verdict,'PASS');
 assert.deepEqual(audit(sample([first]),previous).changes,['AC2 removed']);
});
test('lost and replaced evidence is visible',()=>{
 const x=sample(undefined,[evidence[0],note(4,'AC2 https://example.org/new')]);
 const a=audit(x,previous);
 assert.equal(a.verdict,'PASS');
 assert.match(a.changes[0],/1 new .*1 evidence item.*removed/);
});
test('one shared source can back two explicit criteria until one changes',()=>{
 const cm=[note(5,'AC1 AC2 https://example.org/run')];
 const prev=sample(undefined,cm),receipt=buildReceipt(audit(prev),prev);
 const next=sample([first,'Keep kana names'],cm);
 const a=audit(next,receipt);
 assert.equal(a.verdict,'HOLD');assert.equal(a.criteria[0].status,'proven');assert.equal(a.criteria[1].status,'incomplete');
});
test('the panel never treats an app comment as reconfirmation',()=>{
 const changed=sample([second,first],[...evidence,{...note(7,'AC1 AC2 https://example.org/run'),fromApp:true}]);
 assert.equal(audit(changed,previous).counts.proven,0);
});
test('a removed and recreated criterion cannot inherit a pre-existing comment',()=>{
 const empty=sample([]);
 const gap=buildReceipt(audit(empty,previous),empty);
 const revived=sample(['Only export UTF-8 data']);
 assert.equal(audit(revived,gap).verdict,'HOLD');
});
test('a reference written before AC2 exists cannot pre-approve AC2',()=>{
 const notes=[note(1,'AC1 AC2 https://example.org/run')];
 const one=sample([first],notes);
 const receipt=buildReceipt(audit(one),one);
 assert.equal(audit(sample([first,second],notes),receipt).verdict,'HOLD');
});
test('an unrelated historic link cannot become evidence via wording edits alone',()=>{
 const notes=[note(1,second+' https://example.org/encoding')];
 const old=sample([first],notes), next=sample([second],notes);
 assert.equal(audit(next).verdict,'PASS');
 assert.equal(audit(next,buildReceipt(audit(old),old)).verdict,'HOLD');
});
test('a new attachment with the same filename has a distinct Jira identity',()=>{
 const x=sample([first],[]); x.attachments=[{id:'100',filename:'AC1.png'}];
 const old=buildReceipt(audit(x),x);
 const y=sample([second],[]); y.attachments=x.attachments;
 assert.equal(audit(y,old).verdict,'HOLD');
 y.attachments=[{id:'101',filename:'AC1.png'}];
 assert.equal(audit(y,old).verdict,'PASS');
});
test('removing the sole remote link summary invalidates an earlier pass',()=>{
 const x=sample([first],[]);x.remoteLinks=[{id:1,title:'Report',summary:'AC1',url:'https://example.org/run'}];
 const rc=buildReceipt(audit(x),x);
 assert.equal(gate(rc,x).allow,true);
 x.remoteLinks[0].summary='';
 assert.equal(audit(x).verdict,'HOLD');
 assert.equal(gate(rc,x).status,'stale');
});
test('a copied inline link cannot silently qualify a new criterion',()=>{
 const url='https://example.org/shared';
 const firstWithUrl=first+' '+url;
 const old=sample([firstWithUrl],[]);
 const next=sample([firstWithUrl,second+' '+url],[]);
 const rc=buildReceipt(audit(old),old);
 assert.equal(rc.verdict,'PASS');
 const result=audit(next,rc);
 assert.equal(result.verdict,'HOLD');
 assert.equal(result.criteria[0].status,'proven');
 assert.equal(result.criteria[1].status,'incomplete');
 assert.equal(audit(next,buildReceipt(result,next)).verdict,'HOLD');
 next.comments=[note(77,'AC2 '+url)];
 assert.equal(audit(next,rc).verdict,'PASS');
});
test('a Turkish criterion reference cannot leak into a neighboring text match',()=>{
 const x=sample(['Dosya indirilebilir','İşlem geçmişi değişmesin'],[note(1,'KRİTER 1 İşlem geçmişi değişmesin https://example.org/a')]);
 const a=audit(x);
 assert.deepEqual(a.criteria.map(c=>c.status),['proven','missing']);
});
test('Unicode words stay intact and embedded references are ignored',async()=>{
 const {tokens,acRefs}=await import('../src/engine/audit.js');
 assert.deepEqual(tokens('İşlem geçmişi değişmesin'),['işlem','geçmişi','değişmesin']);
 assert.deepEqual([...acRefs('çaAC2 AC1ş Kriter 3 AC4')],[3,4]);
});
