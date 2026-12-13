import { Monitor, QrCode } from 'lucide-react-native'
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native'
import { colors, radii, spacing } from '../theme/mobile-theme'

export function MobileHomeEmptyState(props: {
  bottomInset: number
  contentMaxWidth: number
  isWideLayout: boolean
  onPairDesktop: () => void
}) {
  return (
    <ScrollView
      contentContainerStyle={[
        styles.container,
        { paddingBottom: props.bottomInset + spacing.xl },
        props.isWideLayout && { maxWidth: props.contentMaxWidth, alignSelf: 'center' }
      ]}
    >
      <View style={styles.hero}>
        <Monitor size={38} color={colors.textSecondary} />
        <Text accessibilityRole="header" style={styles.title}>连接电脑</Text>
        <Text style={styles.description}>扫描电脑上的配对二维码，在手机上继续工作。</Text>
        <Pressable
          accessibilityRole="button"
          style={({ pressed }) => [styles.action, pressed && styles.pressed]}
          onPress={props.onPairDesktop}
        >
          <QrCode size={18} color={colors.bgBase} />
          <Text style={styles.actionText}>扫描配对码</Text>
        </Pressable>
      </View>
    </ScrollView>
  )
}

const styles = StyleSheet.create({
  container: { flexGrow: 1, width: '100%', justifyContent: 'center', paddingHorizontal: spacing.xl },
  hero: { alignItems: 'center', paddingVertical: spacing.xl, gap: spacing.md },
  title: { color: colors.textPrimary, fontSize: 24, fontWeight: '700', textAlign: 'center' },
  description: { color: colors.textSecondary, fontSize: 15, lineHeight: 23, textAlign: 'center' },
  action: {
    minHeight: 48,
    marginTop: spacing.sm,
    paddingHorizontal: spacing.xl,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: spacing.sm,
    borderRadius: radii.card,
    backgroundColor: colors.textPrimary
  },
  pressed: { opacity: 0.82 },
  actionText: { color: colors.bgBase, fontSize: 15, fontWeight: '600' }
})
