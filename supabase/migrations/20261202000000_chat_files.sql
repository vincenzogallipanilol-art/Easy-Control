-- ================================================================
-- Chat: allegati (file e screenshot) con archivio per conversazione
--  - chat_messages: file_path / file_name / file_type / file_size
--  - bucket privato "chat-files" (max 10 MB per file); percorso = cartella conversazione:
--      group/...                  -> chat di gruppo (visibile a tutti gli utenti approvati)
--      dm_<idA>_<idB>/...         -> chat privata (visibile solo ai due utenti)
-- ================================================================
ALTER TABLE public.chat_messages
  ADD COLUMN IF NOT EXISTS file_path TEXT,
  ADD COLUMN IF NOT EXISTS file_name TEXT,
  ADD COLUMN IF NOT EXISTS file_type TEXT,
  ADD COLUMN IF NOT EXISTS file_size INTEGER;
CREATE INDEX IF NOT EXISTS chat_messages_files_idx ON public.chat_messages (created_at DESC) WHERE file_path IS NOT NULL;

INSERT INTO storage.buckets (id, name, public, file_size_limit)
VALUES ('chat-files', 'chat-files', FALSE, 10485760)
ON CONFLICT (id) DO UPDATE SET public = FALSE, file_size_limit = 10485760;

DROP POLICY IF EXISTS "chat_files_read" ON storage.objects;
CREATE POLICY "chat_files_read" ON storage.objects FOR SELECT TO authenticated
  USING (bucket_id = 'chat-files' AND public.is_approved() AND (
    (storage.foldername(name))[1] = 'group'
    OR ((storage.foldername(name))[1] LIKE 'dm\_%' AND position((SELECT auth.uid())::text IN (storage.foldername(name))[1]) > 0)
  ));

DROP POLICY IF EXISTS "chat_files_insert" ON storage.objects;
CREATE POLICY "chat_files_insert" ON storage.objects FOR INSERT TO authenticated
  WITH CHECK (bucket_id = 'chat-files' AND public.is_approved() AND (
    (storage.foldername(name))[1] = 'group'
    OR ((storage.foldername(name))[1] LIKE 'dm\_%' AND position((SELECT auth.uid())::text IN (storage.foldername(name))[1]) > 0)
  ));
