-- Agent 名單開發工具：名單蒐集（付費，需核准）、查詢進度、列出名單、寄開發信（需核准）
INSERT INTO public.agent_tools (id, label, description, category, default_requires_approval, risk_level) VALUES
  ('collect_prospect_leads', '蒐集潛在客戶名單', '從 Google 地圖蒐集店家名單與官網 Email（付費，需核准）', 'sales', true, 'medium'),
  ('check_prospect_leads',   '查詢名單蒐集進度', '查詢名單蒐集結果並寫入名單主檔', 'sales', false, 'low'),
  ('list_prospect_leads',    '列出可聯絡名單', '列出有 Email、尚未聯絡的店家（唯讀）', 'sales', false, 'low'),
  ('send_prospect_emails',   '寄開發信', '寄個人化開發信給名單店家（每批需核准、每日上限）', 'sales', true, 'high')
ON CONFLICT (id) DO NOTHING;
