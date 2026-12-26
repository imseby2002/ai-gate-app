-- =============================================
-- 總經理 Agent（第一階段）：董事會／董事長的空泛指示 → 總經理拆成多個子目標，
-- 依角色派成目標任務（agent_missions.directive_id），真人核准計畫後才建立子任務；
-- 由 /api/cron/agent-directives 產出子任務計畫書、依方案同時執行上限啟動、異常提醒與定期彙整報告。
-- =============================================

CREATE TABLE IF NOT EXISTS public.agent_directives (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id          UUID NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  owner_id         UUID NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,  -- 下指示時切換的公司 owner
  directive        TEXT NOT NULL,
  budget_amount    NUMERIC NOT NULL DEFAULT 0,
  budget_currency  TEXT NOT NULL DEFAULT 'TWD',
  deadline         DATE,
  status           TEXT NOT NULL DEFAULT 'planning'
                   CHECK (status IN ('planning', 'plan_ready', 'executing', 'paused', 'completed', 'cancelled', 'failed')),
  plan             JSONB NOT NULL DEFAULT '{}',
  plan_feedback    TEXT,
  reports          JSONB NOT NULL DEFAULT '[]',   -- [{ at, summary, missions: [...] }]
  alerts           JSONB NOT NULL DEFAULT '[]',   -- [{ at, mission_id, status, message }]：已提醒過的子任務異常
  next_report_at   TIMESTAMPTZ,
  approved_at      TIMESTAMPTZ,
  completed_at     TIMESTAMPTZ,
  last_error       TEXT,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS agent_directives_user_idx ON public.agent_directives (user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS agent_directives_status_idx ON public.agent_directives (status);

DROP TRIGGER IF EXISTS trg_agent_directives_updated_at ON public.agent_directives;
CREATE TRIGGER trg_agent_directives_updated_at
  BEFORE UPDATE ON public.agent_directives
  FOR EACH ROW EXECUTE FUNCTION public.update_agent_runs_updated_at();

ALTER TABLE public.agent_directives ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS agent_directives_own ON public.agent_directives;
CREATE POLICY agent_directives_own ON public.agent_directives
  FOR SELECT USING (user_id = auth.uid() OR public.is_admin());

DROP POLICY IF EXISTS agent_directives_admin ON public.agent_directives;
CREATE POLICY agent_directives_admin ON public.agent_directives
  FOR ALL USING (public.is_admin());

ALTER TABLE public.agent_missions
  ADD COLUMN IF NOT EXISTS directive_id UUID REFERENCES public.agent_directives(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS agent_missions_directive_idx ON public.agent_missions (directive_id) WHERE directive_id IS NOT NULL;
