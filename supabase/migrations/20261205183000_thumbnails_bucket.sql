-- Bucket público para thumbnails do Instagram (a URL original do CDN expira).
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('thumbnails', 'thumbnails', true, 5242880, array['image/jpeg','image/png','image/webp'])
on conflict (id) do nothing;
