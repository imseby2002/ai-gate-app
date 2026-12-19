-- Agent 行銷影片工具（fal.ai Kling，與行銷中心影片生成同一套）：送出生成＋查詢取得網址
INSERT INTO public.agent_tools (id, label, description, category, default_requires_approval, risk_level) VALUES
  ('generate_marketing_video', '產生行銷影片', '用 AI 生成 5／10 秒短影音（Shorts／Reels／TikTok），送出即扣點', 'marketing', false, 'low'),
  ('check_marketing_video',    '查詢影片進度', '查詢 AI 影片生成進度，完成時回傳影片網址（唯讀）',             'marketing', false, 'low')
ON CONFLICT (id) DO NOTHING;
