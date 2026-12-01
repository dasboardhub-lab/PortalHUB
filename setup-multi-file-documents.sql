-- Dokumen & SOP: satu entri dokumen dapat memiliki beberapa lampiran.
-- Jalankan setelah setup-document-formats.sql dan setup-menu-submenus.sql.
-- Data lama dipertahankan: setiap file lama menjadi satu grup dengan group_id = id.
begin;

alter table public.hub_portal_documents
  add column if not exists group_id uuid;

-- Pengisian awal hanya menautkan setiap file lama ke grupnya sendiri.
-- Trigger aplikasi mewajibkan auth.uid() admin, sedangkan SQL Editor berjalan
-- sebagai role database. Nonaktifkan HANYA dua trigger dokumen selama backfill,
-- lalu aktifkan kembali sebelum perubahan skema lainnya.
alter table public.hub_portal_documents
  disable trigger hub_documents_audit;
alter table public.hub_portal_documents
  disable trigger hub_documents_validate;

update public.hub_portal_documents
set group_id = id
where group_id is null;

alter table public.hub_portal_documents
  enable trigger hub_documents_validate;
alter table public.hub_portal_documents
  enable trigger hub_documents_audit;

alter table public.hub_portal_documents
  alter column group_id drop default,
  alter column group_id set not null;

create index if not exists hub_portal_documents_group_idx
  on public.hub_portal_documents(group_id);

create or replace function hub_portal_private.assign_document_group_id()
returns trigger
language plpgsql
set search_path = ''
as $function$
begin
  if new.group_id is null then
    new.group_id := new.id;
  end if;
  return new;
end;
$function$;

revoke all on function hub_portal_private.assign_document_group_id() from public, anon, authenticated;
drop trigger if exists hub_documents_group_id on public.hub_portal_documents;
create trigger hub_documents_group_id
before insert on public.hub_portal_documents
for each row execute function hub_portal_private.assign_document_group_id();

-- Satu objek per dokumen dengan semua lampiran; pagination menghitung grup,
-- bukan jumlah file. Setiap lampiran tetap memiliki ID dan file_path sendiri.
create or replace function hub_portal_private.document_list(p_offset integer, p_limit integer)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $function$
begin
  if p_offset < 0 or p_limit < 1 or p_limit > 500 then
    raise exception 'Rentang data tidak valid.';
  end if;

  return coalesce((
    with selected_groups as (
      select d.group_id, max(d.updated_at) as group_updated
      from public.hub_portal_documents d
      group by d.group_id
      order by max(d.updated_at) desc, d.group_id
      offset p_offset limit p_limit
    ),
    grouped as (
      select
        d.group_id,
        (array_agg(d.title order by d.created_at, d.id))[1] as title,
        (array_agg(d.menu_group order by d.created_at, d.id))[1] as menu_group,
        (array_agg(d.category_id order by d.created_at, d.id))[1] as category_id,
        (array_agg(d.subcategory_id order by d.created_at, d.id))[1] as subcategory_id,
        (array_agg(d.hub order by d.created_at, d.id))[1] as hub,
        (array_agg(d.pic order by d.created_at, d.id))[1] as pic,
        (array_agg(d.document_date order by d.created_at, d.id))[1] as document_date,
        (array_agg(d.reference order by d.created_at, d.id))[1] as reference,
        (array_agg(d.version order by d.created_at, d.id))[1] as version,
        (array_agg(d.description order by d.created_at, d.id))[1] as description,
        (array_agg(d.file_path order by d.created_at, d.id))[1] as file_path,
        (array_agg(d.file_name order by d.created_at, d.id))[1] as file_name,
        sum(d.file_size)::bigint as file_size,
        min(d.created_at) as created_at,
        max(d.updated_at) as updated_at,
        jsonb_agg(
          jsonb_build_object(
            'id', d.id,
            'file_path', d.file_path,
            'file_name', d.file_name,
            'file_size', d.file_size,
            'created_at', d.created_at,
            'updated_at', d.updated_at
          )
          order by d.created_at, d.id
        ) as files
      from public.hub_portal_documents d
      join selected_groups g on g.group_id = d.group_id
      group by d.group_id
    )
    select jsonb_agg(
      jsonb_build_object(
        'id', group_id,
        'group_id', group_id,
        'title', title,
        'menu_group', menu_group,
        'category_id', category_id,
        'subcategory_id', subcategory_id,
        'hub', hub,
        'pic', pic,
        'document_date', document_date,
        'reference', reference,
        'version', version,
        'description', description,
        'file_path', file_path,
        'file_name', file_name,
        'file_size', file_size,
        'created_at', created_at,
        'updated_at', updated_at,
        'files', files
      )
      order by updated_at desc, group_id
    )
    from grouped
  ), '[]'::jsonb);
end;
$function$;

-- Simpan semua lampiran dalam satu transaksi. File baru sudah lebih dulu
-- diunggah ke Storage; trigger dokumen memeriksa MIME, path, dan ukuran file.
create or replace function hub_portal_private.document_group_save(payload jsonb)
returns jsonb
language plpgsql
security invoker
set search_path = ''
as $function$
declare
  v_group_id uuid;
  v_files jsonb;
  v_file jsonb;
  v_file_id uuid;
  v_existing boolean;
  v_saved_id uuid;
  v_kept_ids uuid[] := array[]::uuid[];
  v_removed_paths text[] := array[]::text[];
  v_title text;
  v_menu_group text;
  v_category_id uuid;
  v_subcategory_id uuid;
  v_hub text;
  v_pic text;
  v_document_date date;
  v_reference text;
  v_version text;
  v_description text;
  v_count integer;
  v_unique_count integer;
begin
  if auth.uid() is null or not hub_portal_private.is_admin() then
    raise exception 'Hanya admin portal yang dapat mengelola dokumen.'
      using errcode = '42501';
  end if;

  if payload is null or jsonb_typeof(payload) <> 'object' then
    raise exception 'Format data dokumen tidak valid.';
  end if;

  v_group_id := (payload->>'group_id')::uuid;
  v_files := payload->'files';
  v_title := btrim(coalesce(payload->>'title', ''));
  v_menu_group := btrim(coalesce(payload->>'menu_group', ''));
  v_category_id := (payload->>'category_id')::uuid;
  v_subcategory_id := nullif(payload->>'subcategory_id', '')::uuid;
  v_hub := coalesce(payload->>'hub', 'ALL');
  v_pic := btrim(coalesce(payload->>'pic', ''));
  v_document_date := (payload->>'document_date')::date;
  v_reference := coalesce(payload->>'reference', '');
  v_version := coalesce(payload->>'version', '');
  v_description := coalesce(payload->>'description', '');

  if v_group_id is null or char_length(v_title) not between 1 and 150
     or char_length(v_pic) not between 1 and 150
     or coalesce(jsonb_typeof(v_files), '') <> 'array' then
    raise exception 'Lengkapi nama dokumen, kategori, PIC, tanggal, dan lampiran.';
  end if;

  v_count := jsonb_array_length(v_files);
  if v_count < 1 or v_count > 20 then
    raise exception 'Satu dokumen harus memiliki 1 sampai 20 file.';
  end if;

  select count(distinct (item->>'id')::uuid)
    into v_unique_count
  from jsonb_array_elements(v_files) as items(item);
  if v_unique_count <> v_count then
    raise exception 'Ada lampiran yang terduplikasi.';
  end if;

  -- Kunci baris grup supaya dua admin tidak menimpa perubahan bersamaan.
  perform 1
  from public.hub_portal_documents d
  where d.group_id = v_group_id
  for update;

  for v_file in select value from jsonb_array_elements(v_files)
  loop
    v_file_id := (v_file->>'id')::uuid;
    v_existing := coalesce((v_file->>'existing')::boolean, false);

    if v_file_id is null
       or nullif(v_file->>'file_path', '') is null
       or nullif(v_file->>'file_name', '') is null
       or coalesce((v_file->>'file_size')::bigint, 0) < 1 then
      raise exception 'Data salah satu lampiran tidak lengkap.';
    end if;

    if v_existing then
      update public.hub_portal_documents
      set title = v_title,
          menu_group = v_menu_group,
          category_id = v_category_id,
          subcategory_id = v_subcategory_id,
          hub = v_hub,
          pic = v_pic,
          document_date = v_document_date,
          reference = v_reference,
          version = v_version,
          description = v_description,
          file_path = v_file->>'file_path',
          file_name = v_file->>'file_name',
          file_size = (v_file->>'file_size')::bigint
      where id = v_file_id
        and group_id = v_group_id
        and updated_at = (v_file->>'updated_at')::timestamptz
      returning id into v_saved_id;

      if v_saved_id is null then
        raise exception 'Data dokumen sudah berubah. Muat ulang lalu coba lagi.';
      end if;
    else
      if exists (
        select 1 from public.hub_portal_documents d
        where d.id = v_file_id
      ) then
        raise exception 'Identitas lampiran sudah digunakan.';
      end if;

      insert into public.hub_portal_documents(
        id, group_id, title, menu_group, category_id, subcategory_id,
        hub, pic, document_date, reference, version, description,
        file_path, file_name, file_size
      ) values (
        v_file_id, v_group_id, v_title, v_menu_group, v_category_id, v_subcategory_id,
        v_hub, v_pic, v_document_date, v_reference, v_version, v_description,
        v_file->>'file_path', v_file->>'file_name', (v_file->>'file_size')::bigint
      );
    end if;

    v_kept_ids := array_append(v_kept_ids, v_file_id);
  end loop;

  with removed as (
    delete from public.hub_portal_documents d
    where d.group_id = v_group_id
      and not (d.id = any(v_kept_ids))
    returning d.file_path
  )
  select coalesce(array_agg(file_path), array[]::text[])
    into v_removed_paths
  from removed;

  return jsonb_build_object(
    'ok', true,
    'removed_files', to_jsonb(coalesce(v_removed_paths, array[]::text[]))
  );
end;
$function$;

revoke all on function hub_portal_private.document_group_save(jsonb) from public, anon, authenticated;
grant execute on function hub_portal_private.document_group_save(jsonb) to authenticated;

create or replace function public.hub_portal_document_group_save(payload jsonb)
returns jsonb
language sql
security invoker
set search_path = ''
as $function$
  select hub_portal_private.document_group_save(payload);
$function$;

revoke all on function public.hub_portal_document_group_save(jsonb) from public, anon;
grant execute on function public.hub_portal_document_group_save(jsonb) to authenticated;

notify pgrst, 'reload schema';
commit;
