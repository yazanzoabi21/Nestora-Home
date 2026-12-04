-- Public catalog reads and owner-scoped avatar writes keep their existing policies.
revoke insert, update, delete on public.product_videos from anon;

alter policy "Authenticated users can insert product videos" on public.product_videos
  to authenticated with check ((select public.current_user_is_admin()));

alter policy "Authenticated users can update product videos" on public.product_videos
  to authenticated using ((select public.current_user_is_admin()))
  with check ((select public.current_user_is_admin()));

alter policy "Authenticated users can delete product videos" on public.product_videos
  to authenticated using ((select public.current_user_is_admin()));

alter policy "Authenticated users can upload product images" on storage.objects
  to authenticated with check (bucket_id = 'product-images' and (select public.current_user_is_admin()));

alter policy "Authenticated users can update product images" on storage.objects
  to authenticated using (bucket_id = 'product-images' and (select public.current_user_is_admin()))
  with check (bucket_id = 'product-images' and (select public.current_user_is_admin()));

alter policy "Authenticated users can delete product images" on storage.objects
  to authenticated using (bucket_id = 'product-images' and (select public.current_user_is_admin()));

alter policy "Authenticated users can upload product videos" on storage.objects
  to authenticated with check (bucket_id = 'product-videos' and (select public.current_user_is_admin()));

alter policy "Authenticated users can delete product videos" on storage.objects
  to authenticated using (bucket_id = 'product-videos' and (select public.current_user_is_admin()));

alter policy "media_library_upload" on storage.objects
  to authenticated with check (bucket_id = 'media-library' and (select public.current_user_is_admin()));

alter policy "media_library_update" on storage.objects
  to authenticated using (bucket_id = 'media-library' and (select public.current_user_is_admin()))
  with check (bucket_id = 'media-library' and (select public.current_user_is_admin()));

alter policy "media_library_delete" on storage.objects
  to authenticated using (bucket_id = 'media-library' and (select public.current_user_is_admin()));
