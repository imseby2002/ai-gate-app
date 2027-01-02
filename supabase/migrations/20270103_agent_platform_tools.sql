-- Agent 平台全功能工具：所有角色共用（核心工具）；高風險呼叫由工具本身動態要求核准
INSERT INTO public.agent_tools (id, label, description, category, default_requires_approval, risk_level) VALUES
  ('find_platform_features', '查詢平台功能', '查詢 im-tourist.com 各模組可用的 API 與欄位（唯讀）', 'core', false, 'low'),
  ('call_platform_api',      '呼叫平台功能', '以使用者身分呼叫平台 API；刪除、對外發送、金流等高風險動作需核准', 'core', false, 'high')
ON CONFLICT (id) DO NOTHING;
