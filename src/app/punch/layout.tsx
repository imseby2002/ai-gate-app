import type { ReactNode } from 'react'
import { BiLang } from '@/components/hr/BiLang'

export default function Layout({ children }: { children: ReactNode }) {
  return <BiLang>{children}</BiLang>
}
