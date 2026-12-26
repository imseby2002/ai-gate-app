-- =============================================
-- 總經理 Agent 第二階段：依成效自動調整（預算重分配、子任務重新規劃／重試、取消、新增子目標）
-- 以及由現有工具組合出公司專屬的自訂角色。
-- =============================================

ALTER TABLE public.agent_directives
  ADD COLUMN IF NOT EXISTS autonomy TEXT NOT NULL DEFAULT 'auto' CHECK (autonomy IN ('auto', 'propose')),
  ADD COLUMN IF NOT EXISTS reviews JSONB NOT NULL DEFAULT '[]',        -- [{ at, assessment, actions, applied, results }]
  ADD COLUMN IF NOT EXISTS pending_review JSONB,                       -- autonomy=propose 時待董事長核准的調整
  ADD COLUMN IF NOT EXISTS retries JSONB NOT NULL DEFAULT '{}';        -- { mission_id: 已自動重試／重新規劃次數 }

-- 自訂角色：owner_id 為公司 owner（NULL＝系統內建角色），tool_ids 為從既有工具挑選的組合
ALTER TABLE public.agent_roles
  ADD COLUMN IF NOT EXISTS owner_id UUID REFERENCES public.profiles(id) ON DELETE CASCADE,
  ADD COLUMN IF NOT EXISTS tool_ids TEXT[] NOT NULL DEFAULT '{}',
  ADD COLUMN IF NOT EXISTS created_by_directive UUID REFERENCES public.agent_directives(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS agent_roles_owner_idx ON public.agent_roles (owner_id) WHERE owner_id IS NOT NULL;

-- 自訂角色只給該公司成員看（內建角色維持所有登入者可讀）
DROP POLICY IF EXISTS agent_roles_read_authenticated ON public.agent_roles;
CREATE POLICY agent_roles_read_authenticated ON public.agent_roles
  FOR SELECT USING (
    auth.role() = 'authenticated' AND (
      owner_id IS NULL
      OR owner_id = auth.uid()
      OR EXISTS (
        SELECT 1 FROM public.company_members o
        JOIN public.company_members m ON m.company_id = o.company_id
        WHERE o.member_id = agent_roles.owner_id AND o.role = 'owner' AND o.status = 'active'
          AND m.member_id = auth.uid() AND m.status = 'active'
      )
    )
  );
