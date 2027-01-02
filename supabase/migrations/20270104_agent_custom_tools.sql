-- Agent 自建工具：Agent 缺工具時自己組一個，存進公司工具庫，之後所有 Agent 都能用
CREATE TABLE IF NOT EXISTS public.agent_custom_tools (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  created_by uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  created_by_run uuid,
  name text NOT NULL,
  description text NOT NULL DEFAULT '',
  kind text NOT NULL CHECK (kind IN ('prompt', 'http', 'workflow')),
  params jsonb NOT NULL DEFAULT '[]'::jsonb,
  config jsonb NOT NULL DEFAULT '{}'::jsonb,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled')),
  use_count integer NOT NULL DEFAULT 0,
  last_used_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (owner_id, name)
);
CREATE INDEX IF NOT EXISTS agent_custom_tools_owner_idx ON public.agent_custom_tools (owner_id, status);

ALTER TABLE public.agent_custom_tools ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS agent_custom_tools_owner_read ON public.agent_custom_tools;
CREATE POLICY agent_custom_tools_owner_read ON public.agent_custom_tools
  FOR SELECT USING (owner_id = auth.uid() OR created_by = auth.uid());
DROP POLICY IF EXISTS agent_custom_tools_owner_update ON public.agent_custom_tools;
CREATE POLICY agent_custom_tools_owner_update ON public.agent_custom_tools
  FOR UPDATE USING (owner_id = auth.uid() OR created_by = auth.uid());

INSERT INTO public.agent_tools (id, label, description, category, default_requires_approval, risk_level) VALUES
  ('list_custom_tools',  '列出自建工具', '列出公司工具庫中 Agent 自建的工具（唯讀）', 'core', false, 'low'),
  ('create_custom_tool', '建立自建工具', 'Agent 缺工具時自己組一個（提示詞、外部網址、平台功能組合）', 'core', false, 'medium'),
  ('run_custom_tool',    '執行自建工具', '執行自建工具；對外送出資料或高風險平台動作需核准', 'core', false, 'high')
ON CONFLICT (id) DO NOTHING;
