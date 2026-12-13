import type { ReactNode } from 'react'
import { StyleSheet, View } from 'react-native'
import { ChevronRight } from 'lucide-react-native'
import { PressableScale } from '../motion/PressableScale'
import { useCeTheme } from '../theme/theme'
import { ceSpace } from '../theme/tokens'
import { CeText } from './CeText'

/** A full-width touch target with a quiet separator and a single directional cue. */
export function NavRow({
  icon,
  title,
  hint,
  onPress,
  disabled,
  testID
}: {
  icon: ReactNode
  title: string
  hint?: string
  onPress: () => void
  disabled?: boolean
  testID?: string
}) {
  const { c } = useCeTheme()
  return (
    <PressableScale
      testID={testID}
      accessibilityRole="button"
      accessibilityLabel={hint ? `${title}，${hint}` : title}
      disabled={disabled}
      onPress={onPress}
      style={{
        minHeight: 56,
        flexDirection: 'row',
        alignItems: 'center',
        gap: ceSpace.md,
        paddingHorizontal: ceSpace.sm,
        paddingVertical: ceSpace.sm,
        borderBottomWidth: StyleSheet.hairlineWidth,
        borderBottomColor: c.line,
        opacity: disabled ? 0.5 : 1
      }}
    >
      <View
        style={{
          width: 28,
          height: 28,
          alignItems: 'center',
          justifyContent: 'center'
        }}
      >
        {icon}
      </View>
      <View style={{ flex: 1 }}>
        <CeText variant="headline">{title}</CeText>
        {hint ? (
          <CeText variant="callout" color="muted" style={{ fontWeight: '400' }} numberOfLines={1}>
            {hint}
          </CeText>
        ) : null}
      </View>
      <ChevronRight size={20} color={c.muted} />
    </PressableScale>
  )
}
