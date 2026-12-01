import {newId} from './id';
import {supabase, explain} from './data';
export type Handover={id:string;account_id:string;type:string;menu_group?:string;password:string;password_locked:boolean;has_password?:boolean;hub:string;route:string;description:string;created_at:string;updated_at:string};
export type DocCategory={id:string;name:string;parent_id:string|null;updated_at:string};
export type HubDocumentFile={id:string;file_path:string;file_name:string;file_size:number;created_at:string;updated_at:string};
export type HubDocument={id:string;group_id:string;title:string;menu_group?:string;category_id:string;subcategory_id:string|null;hub:string;pic:string;document_date:string;reference:string;version:string;description:string;file_path:string;file_name:string;file_size:number;files:HubDocumentFile[];created_at:string;updated_at:string};
import {validateDocument} from './document-files';
const bucket=()=>supabase().storage.from('hub-portal-documents');
export async function listRows<T>(table:string):Promise<T[]>{
 const rows:T[]=[];let start=0;
 for(;;){const rpc:Record<string,string>={hub_portal_handovers:'hub_portal_handover_list',hub_portal_documents:'hub_portal_document_list',hub_portal_document_categories:'hub_portal_document_category_list'};const {data,error}=await supabase().rpc(rpc[table],{p_offset:start,p_limit:500});if(error)throw explain(error);rows.push(...data as T[]);if(data.length<500)return rows;start+=500;}
}
export async function saveRow<T extends {id:string;updated_at?:string;created_at?:string}>(table:string,row:T,isNew:boolean){
 const {updated_at}=row;
 const values:Record<string,unknown>={...row};delete values.updated_at;delete values.created_at;
 const query=isNew?supabase().from(table).insert(values):supabase().from(table).update(values).eq('id',row.id).eq('updated_at',updated_at!);
 const {data,error}=await query.select('*').single();if(error){if(error.code==='PGRST116')throw new Error('Data sudah berubah atau dihapus oleh admin lain. Muat ulang lalu coba lagi.');throw explain(error);}return data as T;
}
export async function deleteRow(table:string,row:{id:string;updated_at:string}){
 const {data,error}=await supabase().from(table).delete().eq('id',row.id).eq('updated_at',row.updated_at).select('id');if(error)throw explain(error);if(!data.length)throw new Error('Data sudah berubah. Muat ulang sebelum menghapus.');
}
export async function saveCategory(row:DocCategory,isNew:boolean){return saveRow('hub_portal_document_categories',row,isNew);}
export async function saveDocument(row:HubDocument,isNew:boolean,keepFiles:HubDocumentFile[],filesToAdd:File[]):Promise<string>{
 const keep=keepFiles||[];
 if(keep.length+filesToAdd.length<1)throw new Error('Tambahkan minimal satu file lampiran.');
 if(keep.length+filesToAdd.length>20)throw new Error('Maksimal 20 file untuk satu dokumen.');
 const uploaded:HubDocumentFile[]=[];
 let committed=false;
 try{
  for(const file of filesToAdd){
   const format=await validateDocument(file);
   const id=newId();
   const path=`${id}/${newId()}.${format.extension}`;
   const {error}=await bucket().upload(path,file,{contentType:format.mime,upsert:false,cacheControl:'0'});
   if(error)throw new Error('File '+file.name+' belum dapat diunggah. Periksa koneksi, ukuran file, dan ruang penyimpanan.');
   const fileName=file.name.length>255?file.name.slice(0,240)+'.'+format.extension:file.name;
   uploaded.push({id,file_path:path,file_name:fileName,file_size:file.size,created_at:'',updated_at:''});
  }
  const payload={
   group_id:row.group_id||row.id,
   title:row.title.trim(),
   menu_group:row.menu_group||'',
   category_id:row.category_id,
   subcategory_id:row.subcategory_id,
   hub:row.hub,
   pic:row.pic.trim(),
   document_date:row.document_date,
   reference:row.reference||'',
   version:row.version||'',
   description:row.description||'',
   files:[
    ...keep.map(file=>({...file,existing:true})),
    ...uploaded.map(file=>({...file,existing:false}))
   ]
  };
  const {data,error}=await supabase().rpc('hub_portal_document_group_save',{payload});
  if(error)throw explain(error);
  if(!data?.ok)throw new Error('Dokumen belum dapat disimpan. Muat ulang lalu coba lagi.');
  committed=true;
  const removed=Array.isArray(data.removed_files)?data.removed_files.filter((path:unknown)=>typeof path==='string'&&path):[];
  if(removed.length){
   const cleanup=await bucket().remove(removed);
   if(cleanup.error)return isNew?'Dokumen tersimpan, tetapi sebagian lampiran lama belum berhasil dibersihkan.':'Perubahan tersimpan, tetapi sebagian lampiran yang dihapus belum berhasil dibersihkan.';
  }
  return isNew?'Dokumen berhasil ditambahkan.':'Dokumen berhasil diperbarui.';
 }catch(error){
  if(!committed&&uploaded.length){
   const cleanup=await bucket().remove(uploaded.map(file=>file.file_path));
   if(cleanup.error)console.warn('Pembersihan lampiran yang gagal disimpan belum selesai.');
  }
  throw error;
 }
}
export async function deleteDocument(row:HubDocument):Promise<string>{
 const {data,error}=await supabase().from('hub_portal_documents').delete().eq('group_id',row.group_id||row.id).select('file_path');
 if(error)throw explain(error);
 if(!data?.length)throw new Error('Dokumen sudah berubah atau dihapus. Muat ulang sebelum mencoba lagi.');
 const {error:cleanupError}=await bucket().remove(data.map((file:{file_path:string})=>file.file_path));
 return cleanupError?'Dokumen dihapus dari daftar. Pembersihan beberapa file di penyimpanan belum selesai.':'Dokumen dan seluruh lampirannya berhasil dihapus.';
}

export async function documentUrl(file:HubDocumentFile,download=false){
 const {data,error}=await bucket().createSignedUrl(file.file_path,300,download?{download:file.file_name}:undefined);
 if(error)throw new Error('File belum dapat dibuka. Muat ulang atau hubungi admin.');return data.signedUrl;
}

export async function saveHandover(row:Handover,isNew:boolean,code:string){
 const {data,error}=await supabase().rpc('hub_portal_handover_save',{payload:{id:row.id,account_id:row.account_id,type:row.type,menu_group:row.menu_group,password:row.password,password_locked:row.password_locked,hub:row.hub,route:row.route,description:row.description,unlock_code:code},is_new:isNew,expected_updated_at:row.updated_at||null});
 if(error)throw explain(error);if(!data?.ok)throw new Error('Data belum tersimpan.');
}
export async function unlockHandover(row:Handover,code:string):Promise<string>{
 const {data,error}=await supabase().rpc('hub_portal_handover_unlock',{row_id:row.id,code});if(error)throw explain(error);if(!data?.ok)throw new Error(data?.message||'Kode belum sesuai.');return data.password;
}

export async function documentUrls(rows:HubDocument[]):Promise<Record<string,string>>{
 const files=rows.flatMap(row=>row.files||[]);
 if(!files.length)return {};
 const {data,error}=await bucket().createSignedUrls(files.map(file=>file.file_path),300);
 if(error)throw new Error('Tautan unduh belum tersedia. Muat ulang dokumen lalu coba lagi.');
 const urls:Record<string,string>={};for(const item of data)if(item.path&&item.signedUrl)urls[item.path]=item.signedUrl;
 return urls;
}
