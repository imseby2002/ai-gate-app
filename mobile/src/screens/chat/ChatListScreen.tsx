import React, { useEffect, useLayoutEffect, useState, useCallback } from 'react'
import {
  View,
  Text,
  FlatList,
  TouchableOpacity,
  StyleSheet,
  RefreshControl,
  ActivityIndicator,
  TextInput,
  StatusBar,
  Modal,
  Pressable,
} from 'react-native'
import { Ionicons } from '@expo/vector-icons'
import { useNavigation, useFocusEffect } from '@react-navigation/native'
import { apiFetch, supabase } from '../../lib/supabase'

interface Conversation {
  platform: string
  from_id: string
  name: string | null
  stage: string
  messageCount: number
  lastMessageAt: string
  takeover: boolean
  /** 最後一則訊息（比照 LINE 官方帳號名單） */
  preview?: string | null
  /** 搜尋命中的對話片段 */
  match?: string | null
  /** 需要真人處理的提醒 */
  alert?: { intents: string[]; ticketIds: string[]; notes?: string[] } | null
}

const MANUAL_FLAG_INTENT = '人工標記待處理'

// 沒有名字時：LINE 用戶不顯示 U 開頭長代號（同網頁版收件匣）
function displayNameOf(name: string | null, fromId: string): string {
  if (name && name.trim()) return name.trim()
  if (fromId.startsWith('U') && fromId.length === 33) return `LINE 用戶 ${fromId.slice(1, 6)}`
  return fromId
}

const PLATFORM_META: Record<string, { label: string; color: string; icon: keyof typeof Ionicons.glyphMap }> = {
  line: { label: 'LINE', color: '#06C755', icon: 'chatbubble' },
  'line-oa': { label: 'LINE', color: '#06C755', icon: 'chatbubble' },
  whatsapp: { label: 'WhatsApp', color: '#25D366', icon: 'logo-whatsapp' },
  'whatsapp-biz': { label: 'WhatsApp', color: '#25D366', icon: 'logo-whatsapp' },
  telegram: { label: 'Telegram', color: '#2AABEE', icon: 'paper-plane' },
  wechat: { label: 'WeChat', color: '#07C160', icon: 'chatbubbles' },
  booking_com: { label: 'Booking.com', color: '#003580', icon: 'bed' },
  agoda: { label: 'Agoda', color: '#E4002B', icon: 'bed' },
  trip_com: { label: 'Trip.com', color: '#287DFA', icon: 'airplane' },
  test: { label: '測試', color: '#8B5CF6', icon: 'flask' },
}

// 平台篩選（同網頁版收件匣平台晶片），在用戶端即時過濾
const PLATFORM_FILTERS = ['all', 'line', 'whatsapp', 'telegram', 'booking_com', 'agoda', 'trip_com', 'test'] as const
const PLATFORM_ALIASES: Record<string, string[]> = {
  line: ['line', 'line-oa'],
  whatsapp: ['whatsapp', 'whatsapp-biz'],
}
function matchPlatform(filter: string, platform: string): boolean {
  if (filter === 'all') return true
  return (PLATFORM_ALIASES[filter] ?? [filter]).includes(platform)
}
function filterLabel(filter: string): string {
  return filter === 'all' ? '全部平台' : PLATFORM_META[filter]?.label ?? filter
}

export default function ChatListScreen() {
  const navigation = useNavigation<any>()
  const [platformFilter, setPlatformFilter] = useState<string>('all')
  const [pickerOpen, setPickerOpen] = useState(false)

  // 標題「客服對話」旁放平台下拉
  useLayoutEffect(() => {
    navigation.setOptions({
      headerTitle: () => (
        <View style={styles.headerTitleRow}>
          <Text style={styles.headerTitleText}>客服對話</Text>
          <TouchableOpacity style={styles.platformPicker} onPress={() => setPickerOpen(true)} hitSlop={{ top: 8, bottom: 8, left: 4, right: 4 }}>
            <Text style={styles.platformPickerText} numberOfLines={1}>{filterLabel(platformFilter)}</Text>
            <Ionicons name="chevron-down" size={14} color="#2563EB" />
          </TouchableOpacity>
        </View>
      ),
    })
  }, [navigation, platformFilter])
  const [conversations, setConversations] = useState<Conversation[]>([])
  const [loading, setLoading] = useState(true)
  const [refreshing, setRefreshing] = useState(false)
  const [searchQuery, setSearchQuery] = useState('')
  // 搜尋送到後端（可搜姓名、ID 與過往對話內容），輸入停 400ms 才查
  const [searchQ, setSearchQ] = useState('')
  useEffect(() => {
    const id = setTimeout(() => setSearchQ(searchQuery.trim()), 400)
    return () => clearTimeout(id)
  }, [searchQuery])

  const fetchConversations = useCallback(async () => {
    try {
      const { data: { user } } = await supabase.auth.getUser()
      if (!user) {
        setLoading(false)
        setRefreshing(false)
        return
      }

      // 走後端 API：與網頁版、每日入住用同一套商戶判定（含公司成員身分、切換中的商戶）
      const res = await apiFetch(`/api/marketing/cs-thread?limit=200${searchQ ? `&q=${encodeURIComponent(searchQ)}` : ''}`)
      if (!res.ok) {
        console.log('載入對話清單失敗:', res.status)
        return
      }
      const json = await res.json()
      setConversations((json.conversations || json.convos || []) as Conversation[])
    } catch (err) {
      console.log('載入對話清單失敗:', err)
    } finally {
      setLoading(false)
      setRefreshing(false)
    }
  }, [searchQ])

  // 當畫面獲得焦點時立即刷新
  useFocusEffect(
    useCallback(() => {
      fetchConversations()
    }, [fetchConversations])
  )

  useEffect(() => {
    fetchConversations()
    // 設定每 15 秒自動輪詢（確保在無推播時也能及時看到）
    const timer = setInterval(fetchConversations, 15000)
    return () => clearInterval(timer)
  }, [fetchConversations])

  const onRefresh = () => {
    setRefreshing(true)
    fetchConversations()
  }

  const formatTime = (ts: string) => {
    if (!ts) return ''
    try {
      const d = new Date(ts)
      const now = new Date()
      const isToday = d.toDateString() === now.toDateString()
      if (isToday) {
        return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false })
      }
      return `${d.getMonth() + 1}/${d.getDate()}`
    } catch {
      return ''
    }
  }

  const filtered = conversations.filter(c => matchPlatform(platformFilter, c.platform))

  const renderItem = ({ item }: { item: Conversation }) => {
    const meta = PLATFORM_META[item.platform] || { label: item.platform, color: '#64748B', icon: 'chatbubble-ellipses' }
    const displayName = displayNameOf(item.name, item.from_id)
    const subLine = searchQ ? item.match : item.preview

    return (
      <TouchableOpacity
        style={[styles.card, item.alert && styles.cardAlert]}
        activeOpacity={0.7}
        onPress={() =>
          navigation.navigate('ChatDetail', {
            platform: item.platform,
            from_id: item.from_id,
            name: displayName,
            initialTakeover: item.takeover,
          })
        }
      >
        <View style={[styles.avatar, { backgroundColor: `${meta.color}20` }]}>
          <Ionicons name={meta.icon} size={22} color={meta.color} />
        </View>

        <View style={styles.cardContent}>
          <View style={styles.cardHeader}>
            <Text style={styles.name} numberOfLines={1}>
              {displayName}
            </Text>
            <Text style={styles.time}>{formatTime(item.lastMessageAt)}</Text>
          </View>

          {!!subLine && (
            <Text style={styles.preview} numberOfLines={1}>
              {subLine}
            </Text>
          )}

          <View style={styles.cardFooter}>
            <View style={styles.badgeRow}>
              <View style={[styles.platformBadge, { borderColor: meta.color }]}>
                <Text style={[styles.platformBadgeText, { color: meta.color }]}>{meta.label}</Text>
              </View>

              {item.alert && (
                <View style={styles.alertBadge}>
                  <Text style={styles.alertBadgeText} numberOfLines={1}>
                    需要真人{item.alert.intents[0] && item.alert.intents[0] !== MANUAL_FLAG_INTENT ? `：${item.alert.intents[0]}` : ''}
                  </Text>
                </View>
              )}
              {item.takeover ? (
                <View style={styles.takeoverBadge}>
                  <Text style={styles.takeoverText}>人工接管中</Text>
                </View>
              ) : (
                <View style={styles.aiBadge}>
                  <Text style={styles.aiText}>AI 託管</Text>
                </View>
              )}
            </View>

            {item.messageCount > 0 && (
              <View style={styles.msgCountBadge}>
                <Text style={styles.msgCountText}>{item.messageCount}</Text>
              </View>
            )}
          </View>
        </View>
      </TouchableOpacity>
    )
  }

  return (
    <View style={styles.container}>
      <StatusBar barStyle="dark-content" backgroundColor="#FFFFFF" />

      {/* 搜尋列 */}
      <View style={styles.searchBox}>
        <Ionicons name="search" size={18} color="#94A3B8" style={styles.searchIcon} />
        <TextInput
          style={styles.searchInput}
          placeholder="搜尋客人姓名或 ID..."
          placeholderTextColor="#94A3B8"
          value={searchQuery}
          onChangeText={setSearchQuery}
        />
        {searchQuery.length > 0 && (
          <TouchableOpacity onPress={() => setSearchQuery('')}>
            <Ionicons name="close-circle" size={18} color="#94A3B8" />
          </TouchableOpacity>
        )}
      </View>

      {/* 對話清單 */}
      {loading ? (
        <View style={styles.center}>
          <ActivityIndicator size="large" color="#2563EB" />
          <Text style={styles.loadingText}>載入客人對話中...</Text>
        </View>
      ) : (
        <FlatList
          data={filtered}
          keyExtractor={(item) => `${item.platform}:${item.from_id}`}
          renderItem={renderItem}
          contentContainerStyle={styles.listContainer}
          refreshControl={
            <RefreshControl refreshing={refreshing} onRefresh={onRefresh} colors={['#2563EB']} />
          }
          ListEmptyComponent={
            <View style={styles.emptyContainer}>
              <Ionicons name="chatbubbles-outline" size={56} color="#CBD5E1" />
              <Text style={styles.emptyTitle}>目前尚無客戶對話</Text>
              <Text style={styles.emptySub}>當客人在 LINE / 網站傳訊時，會即時顯示於此</Text>
            </View>
          }
        />
      )}
      {/* 平台下拉選單 */}
      <Modal visible={pickerOpen} transparent animationType="fade" onRequestClose={() => setPickerOpen(false)}>
        <Pressable style={styles.pickerBackdrop} onPress={() => setPickerOpen(false)}>
          <View style={styles.pickerSheet}>
            {PLATFORM_FILTERS.map(p => {
              const meta = PLATFORM_META[p]
              const active = platformFilter === p
              const count = conversations.filter(c => matchPlatform(p, c.platform)).length
              return (
                <TouchableOpacity
                  key={p}
                  style={[styles.pickerItem, active && styles.pickerItemActive]}
                  onPress={() => { setPlatformFilter(p); setPickerOpen(false) }}
                >
                  <Ionicons name={p === 'all' ? 'apps' : meta?.icon ?? 'chatbubble-ellipses'} size={18} color={p === 'all' ? '#334155' : meta?.color ?? '#64748B'} />
                  <Text style={[styles.pickerItemText, active && styles.pickerItemTextActive]}>{filterLabel(p)}</Text>
                  <Text style={styles.pickerCount}>{count}</Text>
                  {active && <Ionicons name="checkmark" size={18} color="#2563EB" />}
                </TouchableOpacity>
              )
            })}
          </View>
        </Pressable>
      </Modal>
    </View>
  )
}

const styles = StyleSheet.create({
  headerTitleRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  headerTitleText: { fontSize: 17, fontWeight: '700', color: '#0F172A' },
  platformPicker: {
    flexDirection: 'row', alignItems: 'center', gap: 2, maxWidth: 140,
    paddingHorizontal: 10, paddingVertical: 4, borderRadius: 14,
    backgroundColor: '#EFF6FF', borderWidth: 1, borderColor: '#BFDBFE',
  },
  platformPickerText: { fontSize: 13, fontWeight: '600', color: '#2563EB', flexShrink: 1 },
  pickerBackdrop: { flex: 1, backgroundColor: 'rgba(15,23,42,0.35)', justifyContent: 'flex-start', paddingTop: 100, paddingHorizontal: 24 },
  pickerSheet: { backgroundColor: '#FFFFFF', borderRadius: 14, paddingVertical: 6 },
  pickerItem: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingHorizontal: 16, paddingVertical: 12 },
  pickerItemActive: { backgroundColor: '#F1F5F9' },
  pickerItemText: { flex: 1, fontSize: 15, color: '#334155' },
  pickerItemTextActive: { color: '#2563EB', fontWeight: '700' },
  pickerCount: { fontSize: 13, color: '#94A3B8' },
  container: {
    flex: 1,
    backgroundColor: '#F8FAFC',
  },
  searchBox: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#FFFFFF',
    marginHorizontal: 16,
    marginVertical: 12,
    paddingHorizontal: 14,
    height: 44,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: '#E2E8F0',
  },
  searchIcon: {
    marginRight: 8,
  },
  searchInput: {
    flex: 1,
    fontSize: 14,
    color: '#0F172A',
  },
  listContainer: {
    paddingHorizontal: 16,
    paddingBottom: 24,
  },
  card: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#FFFFFF',
    padding: 14,
    borderRadius: 16,
    marginBottom: 10,
    borderWidth: 1,
    borderColor: '#E2E8F0',
    shadowColor: '#0F172A',
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.04,
    shadowRadius: 4,
    elevation: 2,
  },
  cardAlert: {
    borderColor: '#FDA4AF',
    borderLeftWidth: 4,
    borderLeftColor: '#F43F5E',
    backgroundColor: '#FFF1F2',
  },
  preview: {
    fontSize: 13,
    color: '#64748B',
    marginBottom: 6,
  },
  alertBadge: {
    backgroundColor: '#F43F5E',
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: 6,
    maxWidth: 160,
  },
  alertBadgeText: {
    fontSize: 11,
    color: '#FFFFFF',
    fontWeight: '600',
  },
  avatar: {
    width: 48,
    height: 48,
    borderRadius: 14,
    alignItems: 'center',
    justifyContent: 'center',
    marginRight: 12,
  },
  cardContent: {
    flex: 1,
  },
  cardHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: 6,
  },
  name: {
    fontSize: 16,
    fontWeight: '600',
    color: '#0F172A',
    flex: 1,
    marginRight: 8,
  },
  time: {
    fontSize: 12,
    color: '#94A3B8',
  },
  cardFooter: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
  },
  badgeRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    flexShrink: 1,
    flexWrap: 'wrap',
  },
  platformBadge: {
    borderWidth: 1,
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: 6,
  },
  platformBadgeText: {
    fontSize: 11,
    fontWeight: '600',
  },
  takeoverBadge: {
    backgroundColor: '#FEF3C7',
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: 6,
  },
  takeoverText: {
    fontSize: 11,
    color: '#D97706',
    fontWeight: '600',
  },
  aiBadge: {
    backgroundColor: '#F1F5F9',
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: 6,
  },
  aiText: {
    fontSize: 11,
    color: '#64748B',
    fontWeight: '500',
  },
  msgCountBadge: {
    backgroundColor: '#E2E8F0',
    borderRadius: 10,
    paddingHorizontal: 7,
    paddingVertical: 2,
  },
  msgCountText: {
    fontSize: 11,
    color: '#475569',
    fontWeight: '600',
  },
  center: {
    flex: 1,
    justifyContent: 'center',
    alignItems: 'center',
  },
  loadingText: {
    marginTop: 10,
    color: '#64748B',
    fontSize: 14,
  },
  emptyContainer: {
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 60,
  },
  emptyTitle: {
    fontSize: 16,
    fontWeight: '600',
    color: '#475569',
    marginTop: 12,
  },
  emptySub: {
    fontSize: 13,
    color: '#94A3B8',
    marginTop: 4,
    textAlign: 'center',
  },
})
