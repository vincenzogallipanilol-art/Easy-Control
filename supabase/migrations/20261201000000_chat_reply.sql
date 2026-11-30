-- ================================================================
-- Chat: risposta a un messaggio (come WhatsApp)
--  - chat_messages.reply_to: messaggio a cui si risponde (NULL = messaggio normale)
-- ================================================================
ALTER TABLE public.chat_messages
  ADD COLUMN IF NOT EXISTS reply_to UUID REFERENCES public.chat_messages(id) ON DELETE SET NULL;
