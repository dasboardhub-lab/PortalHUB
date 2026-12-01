import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import ts from 'typescript';

const urlOf=source=>'data:text/javascript;base64,'+Buffer.from(source).toString('base64');
const mockUrl=urlOf("let client;export const useClient=c=>client=c;export const supabase=()=>client;export const explain=e=>new Error(e.message||'Error');");
const mock=await import(mockUrl);
const source=(await readFile(new URL('../src/operations-data.ts',import.meta.url),'utf8'))
 .replace("'./data'",JSON.stringify(mockUrl))
 .replace("'./id'",JSON.stringify(urlOf('export const newId=()=>crypto.randomUUID();')))
 .replace("'./document-files'",JSON.stringify(new URL('../src/document-files.ts',import.meta.url).href));
const {saveDocument}=await import(urlOf(ts.transpileModule(source,{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.ES2022}}).outputText));
const id='11111111-1111-4111-8111-111111111111';
function client({uploadErrorAt=-1,saveError=false,removeError=false,removedFiles=[]}={}){
 const calls=[];let uploadCount=0;
 return {
  calls,
  storage:{from(bucket){return {
   async upload(path,file,options){calls.push({operation:'upload',bucket,path,file,options});const fail=uploadCount++===uploadErrorAt;return {error:fail?{message:'offline'}:null};},
   async remove(paths){calls.push({operation:'remove',paths});return {error:removeError?{message:'cleanup'}:null};}
  };}},
  async rpc(name,args){calls.push({operation:'rpc',name,args});return saveError?{error:{message:'stale data'}}:{data:{ok:true,removed_files:removedFiles},error:null};}
 };
}
const row={id,group_id:id,title:'SOP Outbound',menu_group:'Outbound',category_id:'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',subcategory_id:null,hub:'MKS',pic:'PIC',document_date:'2026-12-01',reference:'SOP-01',version:'1.0',description:'Petunjuk outbound',file_path:'',file_name:'',file_size:0,files:[],created_at:'',updated_at:''};
const existing={id:'22222222-2222-4222-8222-222222222222',file_path:'22222222-2222-4222-8222-222222222222/33333333-3333-4333-8333-333333333333.pdf',file_name:'lama.pdf',file_size:12,created_at:'2026-10-28T00:00:00Z',updated_at:'2026-10-28T00:00:00Z'};
test('one document saves multiple files in a single group while retaining chosen existing attachments',async()=>{
 const current=client({removedFiles:['old/removed.pdf']});mock.useClient(current);
 const files=[new File([new Uint8Array([255,216,255,224])],'foto.JPEG',{type:'image/jpeg'}),new File(['GIF89afixture'],'diagram.gif',{type:'image/gif'})];
 const result=await saveDocument({...row,files:[existing]},false,[existing],files);
 assert.match(result,/berhasil diperbarui/);
 const uploads=current.calls.filter(call=>call.operation==='upload');
 assert.equal(uploads.length,2);
 assert.ok(uploads[0].path.endsWith('.jpg'));
 assert.ok(uploads[1].path.endsWith('.gif'));
 assert.equal(uploads[0].options.contentType,'image/jpeg');
 assert.equal(uploads[1].options.contentType,'image/gif');
 assert.ok(uploads.every(call=>call.options.upsert===false));
 const rpc=current.calls.find(call=>call.operation==='rpc');
 assert.equal(rpc.name,'hub_portal_document_group_save');
 assert.equal(rpc.args.payload.group_id,id);
 assert.equal(rpc.args.payload.files.length,3);
 assert.equal(rpc.args.payload.files[0].existing,true);
 assert.equal(rpc.args.payload.files[1].existing,false);
 assert.equal(rpc.args.payload.files[2].existing,false);
 assert.deepEqual(current.calls.at(-1).paths,['old/removed.pdf']);
});
test('failed upload or metadata save cleans up only newly uploaded files',async()=>{
 const fileA=new File(['GIF89afixture'],'a.gif',{type:'image/gif'});
 const fileB=new File(['GIF89afixture'],'b.gif',{type:'image/gif'});
 const failedUpload=client({uploadErrorAt:1});mock.useClient(failedUpload);
 await assert.rejects(()=>saveDocument(row,true,[],[fileA,fileB]),/belum dapat diunggah/);
 assert.equal(failedUpload.calls.filter(c=>c.operation==='upload').length,2);
 assert.deepEqual(failedUpload.calls.at(-1).paths,[failedUpload.calls[0].path]);

 const failedSave=client({saveError:true});mock.useClient(failedSave);
 await assert.rejects(()=>saveDocument({...row,files:[existing]},false,[existing],[fileA]),/stale data/);
 const newlyUploaded=failedSave.calls.find(c=>c.operation==='upload').path;
 assert.deepEqual(failedSave.calls.at(-1).paths,[newlyUploaded]);
 assert.ok(!failedSave.calls.some(c=>c.operation==='remove'&&c.paths.includes(existing.file_path)));
});
test('bad formats are rejected before upload',async()=>{
 const current=client();mock.useClient(current);
 await assert.rejects(()=>saveDocument(row,true,[],[new File(['<html/>'],'bad.docx')]),/Isi file Word\/Excel tidak valid|tidak sesuai/);
 assert.equal(current.calls.length,0);
});
