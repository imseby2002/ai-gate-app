import React, { Component, ErrorInfo, ReactNode, useEffect } from 'react'
import { View, Text, TouchableOpacity, StyleSheet, ScrollView, AppState } from 'react-native'
import * as Updates from 'expo-updates'
import { SafeAreaProvider } from 'react-native-safe-area-context'
import { StatusBar } from 'expo-status-bar'
import { AuthProvider } from './src/context/AuthContext'
import RootNavigator from './src/navigation/RootNavigator'

interface ErrorBoundaryProps {
  children: ReactNode
}
interface ErrorBoundaryState {
  hasError: boolean
  error: Error | null
}

class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  constructor(props: ErrorBoundaryProps) {
    super(props)
    this.state = { hasError: false, error: null }
  }

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { hasError: true, error }
  }

  componentDidCatch(error: Error, errorInfo: ErrorInfo) {
    console.log('App ErrorBoundary caught error:', error, errorInfo)
  }

  handleReset = () => {
    this.setState({ hasError: false, error: null })
  }

  render() {
    if (this.state.hasError) {
      return (
        <View style={styles.errorContainer}>
          <ScrollView contentContainerStyle={styles.errorContent}>
            <Text style={styles.errorTitle}>⚠️ 應用程式執行異常</Text>
            <Text style={styles.errorMessage}>
              {this.state.error?.message || '未知錯誤'}
            </Text>
            {this.state.error?.stack && (
              <Text style={styles.errorStack}>
                {this.state.error.stack}
              </Text>
            )}
            <TouchableOpacity style={styles.retryBtn} onPress={this.handleReset}>
              <Text style={styles.retryBtnText}>重新嘗試載入</Text>
            </TouchableOpacity>
          </ScrollView>
        </View>
      )
    }
    return this.props.children
  }
}

// 開啟 App 與回到前景時檢查線上更新，有新版就下載並立即套用（不必再關掉重開兩次）
let lastUpdateCheck = 0
async function applyUpdateIfAvailable() {
  if (__DEV__ || !Updates.isEnabled) return
  const now = Date.now()
  if (now - lastUpdateCheck < 60_000) return
  lastUpdateCheck = now
  try {
    const check = await Updates.checkForUpdateAsync()
    if (!check.isAvailable) return
    const fetched = await Updates.fetchUpdateAsync()
    if (fetched.isNew) await Updates.reloadAsync()
  } catch (err) {
    console.log('檢查線上更新失敗:', err)
  }
}

function useAutoUpdate() {
  useEffect(() => {
    applyUpdateIfAvailable()
    const sub = AppState.addEventListener('change', state => {
      if (state === 'active') applyUpdateIfAvailable()
    })
    return () => sub.remove()
  }, [])
}

export default function App() {
  useAutoUpdate()
  return (
    <ErrorBoundary>
      <SafeAreaProvider>
        <AuthProvider>
          <RootNavigator />
          <StatusBar style="auto" />
        </AuthProvider>
      </SafeAreaProvider>
    </ErrorBoundary>
  )
}

const styles = StyleSheet.create({
  errorContainer: {
    flex: 1,
    backgroundColor: '#0F172A',
    justifyContent: 'center',
    padding: 20,
  },
  errorContent: {
    flexGrow: 1,
    justifyContent: 'center',
  },
  errorTitle: {
    fontSize: 20,
    fontWeight: '700',
    color: '#EF4444',
    marginBottom: 12,
  },
  errorMessage: {
    fontSize: 15,
    color: '#F8FAFC',
    marginBottom: 16,
    lineHeight: 22,
  },
  errorStack: {
    fontSize: 12,
    color: '#94A3B8',
    backgroundColor: '#1E293B',
    padding: 12,
    borderRadius: 8,
    marginBottom: 20,
    fontFamily: 'monospace',
  },
  retryBtn: {
    backgroundColor: '#2563EB',
    paddingVertical: 14,
    borderRadius: 12,
    alignItems: 'center',
  },
  retryBtnText: {
    color: '#FFFFFF',
    fontSize: 16,
    fontWeight: '600',
  },
})
